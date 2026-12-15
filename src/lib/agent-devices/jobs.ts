// The job queue between the process that asks a device (the web server or a worker in scripts/) and the daemon
// on that device. The AgentJob row is the only hand-over point: the asker inserts it and polls it, the daemon
// claims it and writes the result through /api/daemon. Nothing is signalled in memory, so it works across
// processes. Rows hold prompts and answers and are deleted as soon as the asker has read them.

import { prisma } from "../db";
import type { SearchAnswer } from "../visibility-analysis";
import { parseCliRun, type CliConfig, type CliName, type CliTarget } from "../visibility-cli";
import { ProviderError } from "../visibility-errors";
import { isOnline } from "./devices";
import { CLAIM_WAIT_MS, jobResult, type DaemonJob, type JobResult, type JobVia } from "./protocol";

/**
 * A job has two clocks. Queued, it may wait for a free slot on the device for as long as it may then run
 * (`timeoutMs`); claimed, it gets the whole `timeoutMs` again, so a busy device does not eat the run budget.
 * `expiresAt` is the current clock's end plus this grace: room for the final poll, and for a crashed asker's leftovers.
 */
const EXPIRY_GRACE_MS = 15_000;
const ASK_POLL_MS = 500;
const CLAIM_POLL_MS = 1_000;
/** Bounds of `daemonJob.timeoutMs`: a job with less time left than the minimum is not worth starting. */
const MIN_JOB_MS = 1_000;
const MAX_JOB_MS = 900_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Removes jobs whose asker gave up long enough ago (crashed askers leave rows behind). Called opportunistically. */
export async function sweepExpiredJobs(now = Date.now()): Promise<number> {
  const { count } = await prisma.agentJob.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
  return count;
}

/**
 * Queues `prompt` for the device in `config.device` and waits for the daemon's result. Throws ProviderError:
 * `not_configured` when the device is gone, offline or no longer offers the CLI (nothing is queued), `timeout`
 * when the job was not claimed within `timeoutMs` or no result arrived within `timeoutMs` of the claim,
 * otherwise whatever the run reported.
 */
export async function askDevice(prompt: string, config: CliConfig & { device: CliTarget }, timeoutMs: number, { pollMs = ASK_POLL_MS }: { pollMs?: number } = {}): Promise<SearchAnswer> {
  const { device: target, cli } = config;
  if (!target.available || (target.via === "multica" && !target.multicaAgentId)) throw new ProviderError("not_configured");
  const device = await prisma.agentDevice.findUnique({ where: { id: target.deviceId }, select: { lastSeenAt: true } });
  if (!device || !isOnline(device.lastSeenAt)) throw new ProviderError("not_configured");
  await sweepExpiredJobs().catch(() => undefined);

  const job = await prisma.agentJob.create({
    data: {
      deviceId: target.deviceId,
      cli,
      via: target.via,
      model: config.model ?? null,
      multicaAgentId: target.via === "multica" ? target.multicaAgentId : null,
      prompt,
      timeoutMs,
      expiresAt: new Date(Date.now() + timeoutMs + EXPIRY_GRACE_MS),
    },
    select: { id: true },
  });
  try {
    for (;;) {
      const row = await prisma.agentJob.findUnique({ where: { id: job.id }, select: { status: true, result: true, expiresAt: true } });
      // The device was removed while we waited (jobs cascade).
      if (!row) throw new ProviderError("not_configured");
      if (row.status === "completed" || row.status === "failed") return toAnswer(cli, row.result);
      // Read from the row each time: the claim moves it (see claimJob).
      const left = row.expiresAt.getTime() - EXPIRY_GRACE_MS - Date.now();
      if (left <= 0) throw new ProviderError("timeout");
      await sleep(Math.min(pollMs, left));
    }
  } finally {
    // Also on timeout: a late result then finds no running job and is dropped (completeJob -> false).
    await prisma.agentJob.deleteMany({ where: { id: job.id } }).catch(() => undefined);
  }
}

function toAnswer(cli: CliName, stored: unknown): SearchAnswer {
  const parsed = jobResult.safeParse(stored);
  if (!parsed.success) throw new ProviderError("invalid_response");
  const result = parsed.data;
  if (result.kind === "error") throw new ProviderError(result.code);
  if (result.kind === "text") return { text: result.text, citations: [] };
  return parseCliRun(result.cli ?? cli, result);
}

/**
 * Long poll for the daemon: the oldest queued job of the device, flipped to `running`, or null when none showed
 * up within `waitMs`. `signal` (the request's) stops the wait when the daemon hangs up, so a job is not handed
 * to a connection that is no longer there.
 */
export async function claimJob(deviceId: string, { waitMs = CLAIM_WAIT_MS, pollMs = CLAIM_POLL_MS, signal }: { waitMs?: number; pollMs?: number; signal?: AbortSignal } = {}): Promise<DaemonJob | null> {
  const until = Date.now() + waitMs;
  await sweepExpiredJobs().catch(() => undefined);
  for (;;) {
    if (signal?.aborted) return null;
    const now = Date.now();
    // `expiresAt - grace` is when the asker stops waiting for a claim; jobs it has (almost) given up on are left to the sweep.
    const next = await prisma.agentJob.findFirst({
      where: { deviceId, status: "queued", expiresAt: { gt: new Date(now + EXPIRY_GRACE_MS + MIN_JOB_MS) } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (next) {
      // Conditional on the status, so of two concurrent claims exactly one sees count 1.
      const budget = Math.max(MIN_JOB_MS, Math.min(MAX_JOB_MS, next.timeoutMs));
      const { count } = await prisma.agentJob.updateMany({
        where: { id: next.id, status: "queued" },
        data: { status: "running", claimedAt: new Date(now), expiresAt: new Date(now + budget + EXPIRY_GRACE_MS) },
      });
      if (!count) continue; // lost the race (or the asker left): look for the next one
      if (signal?.aborted) {
        // The daemon hung up while we were claiming: hand the job back instead of leaving it to time out.
        await prisma.agentJob.updateMany({ where: { id: next.id, status: "running" }, data: { status: "queued", claimedAt: null, expiresAt: next.expiresAt } }).catch(() => undefined);
        return null;
      }
      return {
        id: next.id,
        cli: next.cli as CliName,
        via: next.via as JobVia,
        ...(next.model && { model: next.model }),
        ...(next.multicaAgentId && { multicaAgentId: next.multicaAgentId }),
        prompt: next.prompt,
        timeoutMs: budget,
      };
    }
    const left = until - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(pollMs, left));
  }
}

/** Stores the daemon's result for the asker to pick up. Only a `running` job of that same device; false otherwise. */
export async function completeJob(deviceId: string, jobId: string, result: JobResult): Promise<boolean> {
  const { count } = await prisma.agentJob.updateMany({
    where: { id: jobId, deviceId, status: "running" },
    data: { status: result.kind === "error" ? "failed" : "completed", result, finishedAt: new Date() },
  });
  return count > 0;
}
