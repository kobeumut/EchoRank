import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { apiToken, isAuthorized, isSameOrigin } from "@/lib/auth";
import { HttpError } from "@/lib/http";
import { ImportError, runImport, type Decisions, type ImportReport } from "./import";

/**
 * One import at a time, in this process: the uploaded file sits in a temporary directory while the user decides,
 * and the analysis and the import run in the background, because both can outlast what a reverse proxy allows
 * one request. The page polls the job. A server restart drops the job; uploading again starts over.
 */

/** A chunk must stay under the 10 MB that Next.js buffers of a request body when a proxy is in use. */
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 4 * 1024 ** 3;
/** An upload nobody came back to is removed after this long. */
const IDLE_MS = 6 * 60 * 60 * 1000;

export type JobState = "uploading" | "analyzing" | "ready" | "importing" | "done" | "failed";
type Job = {
  id: string;
  state: JobState;
  file: string;
  received: number;
  writing: boolean;
  touchedAt: number;
  processed: number;
  total: number;
  analysis: ImportReport | null;
  result: ImportReport | null;
  error: string | null;
  abort: AbortController;
};
export type JobView = Pick<Job, "id" | "state" | "received" | "processed" | "total" | "analysis" | "result" | "error">;

const policy = z.enum(["keep", "replace", "skip"]);
const choices = z.record(z.string().min(1).max(80), policy);
export const decisionsInput = z.object({ sites: choices.default({}), models: choices.default({}) });

const store = globalThis as unknown as { echorankImportJob?: Job | null };
const directory = () => path.join(process.env.ECHORANK_IMPORT_DIR || tmpdir(), "echorank-import");
const busy = (job: Job) => job.state === "analyzing" || job.state === "importing";
const view = ({ id, state, received, processed, total, analysis, result, error }: Job): JobView => ({ id, state, received, processed, total, analysis, result, error });

/**
 * Export and import read and replace everything, API tokens and device tokens included: dashboard session or
 * API_TOKEN only, never a personal `ert_` token. Without API_TOKEN only the dashboard itself.
 */
export async function requireDataAdmin(request: Request) {
  const token = apiToken();
  if (!token) {
    if (!isSameOrigin(request)) throw new HttpError(403, "Without API_TOKEN, this action is only accepted from the dashboard", { code: "same_origin_required" });
    return;
  }
  if (!(await isAuthorized(request, token))) throw new HttpError(403, "Personal API tokens cannot export or import data", { code: "data_transfer_forbidden" });
}

async function discard(job: Job) {
  job.abort.abort();
  if (store.echorankImportJob === job) store.echorankImportJob = null;
  await rm(job.file, { force: true });
}

export async function currentJob(): Promise<JobView | null> {
  const job = store.echorankImportJob;
  if (!job) return null;
  if (!busy(job) && Date.now() - job.touchedAt > IDLE_MS) {
    await discard(job);
    return null;
  }
  return view(job);
}

function requireJob(id: string, state: JobState): Job {
  const job = store.echorankImportJob;
  if (!job || job.id !== id) throw new HttpError(404, "Import not found");
  if (job.state !== state) throw new HttpError(409, `Import is ${job.state}`, { code: "import_wrong_state", state: job.state });
  job.touchedAt = Date.now();
  return job;
}

/** Starts an upload, replacing one that is not running. */
export async function createJob(): Promise<JobView> {
  const previous = store.echorankImportJob;
  if (previous && busy(previous)) throw new HttpError(409, "An import is already running", { code: "import_in_progress" });
  if (previous) await discard(previous);

  const dir = directory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Files left by an earlier process: nothing refers to them any more.
  for (const name of await readdir(dir)) if (/^[0-9a-f-]{36}\.ndjson\.gz$/.test(name)) await rm(path.join(dir, name), { force: true });

  const id = randomUUID();
  const job: Job = {
    id,
    state: "uploading",
    file: path.join(dir, `${id}.ndjson.gz`),
    received: 0,
    writing: false,
    touchedAt: Date.now(),
    processed: 0,
    total: 0,
    analysis: null,
    result: null,
    error: null,
    abort: new AbortController(),
  };
  await writeFile(job.file, "", { mode: 0o600 });
  store.echorankImportJob = job;
  return view(job);
}

/** Appends the bytes that start at `offset`. Sending the last chunk again is harmless; any other offset is refused. */
export async function appendChunk(id: string, offset: number, bytes: Buffer): Promise<JobView> {
  const job = requireJob(id, "uploading");
  if (!bytes.length || bytes.length > MAX_CHUNK_BYTES) throw new HttpError(413, "Chunk is empty or too large", { code: "chunk_size" });
  if (offset !== job.received) {
    if (offset + bytes.length === job.received) return view(job);
    throw new HttpError(409, "Chunk is out of order", { code: "chunk_offset", received: job.received });
  }
  if (job.received + bytes.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "File is too large", { code: "too_large" });
  if (job.writing) throw new HttpError(409, "A chunk is still being written", { code: "chunk_offset", received: job.received });
  job.writing = true;
  try {
    await appendFile(job.file, bytes);
    job.received += bytes.length;
  } finally {
    job.writing = false;
  }
  return view(job);
}

function start(job: Job, state: "analyzing" | "importing", decisions: Decisions | null) {
  job.state = state;
  job.processed = 0;
  job.total = 0;
  job.error = null;
  const dryRun = state === "analyzing";
  void runImport(job.file, {
    dryRun,
    decisions: decisions ?? undefined,
    signal: job.abort.signal,
    onProgress: (processed, total) => {
      job.processed = processed;
      job.total = total;
    },
  })
    .then(async (report) => {
      if (dryRun) {
        job.analysis = report;
        job.state = "ready";
      } else {
        job.result = report;
        job.state = "done";
        await rm(job.file, { force: true });
      }
    })
    .catch(async (err) => {
      if (!(err instanceof ImportError)) console.error("[data-transfer] import failed", err instanceof Error ? err.name : "error");
      job.error = err instanceof ImportError ? err.code : "internal";
      job.state = "failed";
      await rm(job.file, { force: true }).catch(() => {});
    })
    .finally(() => {
      job.touchedAt = Date.now();
    });
}

/** Reads the uploaded file against the database without writing; `size` is the file's size on the user's disk. */
export function startAnalysis(id: string, size: number): JobView {
  const job = requireJob(id, "uploading");
  if (job.writing || size !== job.received) throw new HttpError(409, "Upload is incomplete", { code: "chunk_offset", received: job.received });
  start(job, "analyzing", null);
  return view(job);
}

export function startImport(id: string, decisions: Decisions): JobView {
  const job = requireJob(id, "ready");
  start(job, "importing", decisions);
  return view(job);
}

/** Drops the job and its file. A running import stops after its current batch; what it wrote stays. */
export async function cancelJob(id: string): Promise<void> {
  const job = store.echorankImportJob;
  if (!job || job.id !== id) throw new HttpError(404, "Import not found");
  await discard(job);
}
