import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { FORMAT, FORMAT_VERSION, MODEL_BY_NAME, MODELS, reviveRow, RowError, SITE_MODEL, type ModelSpec } from "./models";

/**
 * Reads an export file into the database, row by row in the file's order (parents before children).
 *
 * A row is "the same record" as one already here when it has the same id, or the same unique key under another
 * id (the same site URL added on both servers). In the second case the row's id is mapped to the one here, and
 * every later row that points at it follows.
 *
 * What happens to a record that is already here is decided per site, and per model for server-wide data:
 *   keep     leave what is here, add what is missing
 *   replace  overwrite what is here with the file, add what is missing (nothing is deleted)
 *   skip     take nothing of that site / model
 *
 * `dryRun` does all the reading and none of the writing; its report is what the user decides from.
 * Rows are written in batches, not in one transaction: an import that fails half-way leaves what it wrote, and
 * running it again is safe.
 */

export type Policy = "keep" | "replace" | "skip";
export type Decisions = { sites: Record<string, Policy>; models: Record<string, Policy> };

export type Counts = { created: number; updated: number; kept: number; skipped: number; failed: number };
export type SiteReport = {
  /** The site's id in the file: the key for `Decisions.sites`. */
  id: string;
  url: string;
  title: string;
  /** How it was found here: not at all, by id, or by URL under another id. */
  match: "new" | "id" | "url";
  existing: { id: string; url: string; title: string } | null;
  counts: Counts;
};
export type ImportReport = {
  app: string | null;
  exportedAt: string | null;
  rows: number;
  sites: SiteReport[];
  /** Server-wide models (settings, API tokens, devices): the keys for `Decisions.models`. */
  models: { model: string; counts: Counts }[];
  totals: Counts;
  /** Lines for a model this server does not have (a file from a newer version). */
  ignored: number;
  /** A few reasons for failed rows: model and error code or field name, never row contents. */
  errors: string[];
};

export type ImportErrorCode = "invalid_file" | "incomplete_file" | "unsupported_version" | "too_large" | "cancelled";
export class ImportError extends Error {
  constructor(public code: ImportErrorCode) {
    super(code);
  }
}

const BATCH_ROWS = 200;
const BATCH_BYTES = 8 * 1024 * 1024;
/** Limits on what one file may expand to, so a crafted file cannot fill memory. */
const MAX_UNPACKED_BYTES = 16 * 1024 ** 3;
const MAX_LINE_CHARS = 128 * 1024 * 1024;
const MAX_ERRORS = 20;

const zero = (): Counts => ({ created: 0, updated: 0, kept: 0, skipped: 0, failed: 0 });

type Delegate = {
  findMany(args: unknown): Promise<Record<string, unknown>[]>;
  createMany(args: unknown): Promise<unknown>;
  create(args: unknown): Promise<unknown>;
  update(args: unknown): Prisma.PrismaPromise<unknown>;
};
const delegate = (spec: ModelSpec) => (prisma as unknown as Record<string, Delegate>)[spec.delegate];

/** The file's lines, unpacked as they are read. */
async function* readLines(file: string): AsyncGenerator<string> {
  const source = createReadStream(file);
  const gunzip = createGunzip();
  // A read or unpack error destroys `gunzip`, and the loop below throws it.
  pipeline(source, gunzip, () => {});
  const decoder = new StringDecoder("utf8");
  let tail = "";
  let unpacked = 0;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      unpacked += chunk.length;
      if (unpacked > MAX_UNPACKED_BYTES) throw new ImportError("too_large");
      const parts = (tail + decoder.write(chunk)).split("\n");
      tail = parts.pop()!;
      if (tail.length > MAX_LINE_CHARS) throw new ImportError("too_large");
      for (const part of parts) if (part) yield part;
    }
    tail += decoder.end();
    if (tail.trim()) yield tail;
  } catch (err) {
    if (err instanceof ImportError) throw err;
    // zlib reports a file that stops early as Z_BUF_ERROR ("unexpected end of file").
    throw new ImportError((err as { code?: string }).code === "Z_BUF_ERROR" ? "incomplete_file" : "invalid_file");
  } finally {
    source.destroy();
    gunzip.destroy();
  }
}

type Item = { data: Record<string, unknown>; importedId: string; siteId: string | null; policy: Policy };

export async function runImport(
  file: string,
  opts: { decisions?: Decisions; dryRun?: boolean; signal?: AbortSignal; onProgress?: (processed: number, total: number) => void } = {},
): Promise<ImportReport> {
  const decisions = opts.decisions ?? { sites: {}, models: {} };
  const dryRun = opts.dryRun ?? false;

  const report: ImportReport = { app: null, exportedAt: null, rows: 0, sites: [], models: [], totals: zero(), ignored: 0, errors: [] };
  const modelReports = new Map<string, { model: string; counts: Counts }>();
  /** Site reports by the site's id on this server (the file's id for a new site). */
  const siteReports = new Map<string, SiteReport>();
  const sitePolicy = new Map<string, Policy>();
  /** File id -> id here, for records found under another id. */
  const idMap = new Map<string, Map<string, string>>();
  /** File ids that did not make it (skipped, failed or orphaned): their children are skipped too. */
  const absent = new Map<string, Set<string>>();
  /** Record id here -> its site, for the models through which other models find their site. */
  const owner = new Map<string, Map<string, string | null>>();
  for (const spec of MODELS) {
    if (spec.referenced) {
      idMap.set(spec.name, new Map());
      absent.set(spec.name, new Set());
    }
    if (spec.ownerVia) owner.set(spec.ownerVia.target, owner.get(spec.ownerVia.target) ?? new Map());
    if (spec.global) {
      const entry = { model: spec.name, counts: zero() };
      modelReports.set(spec.name, entry);
    }
  }

  function count(spec: ModelSpec, item: Pick<Item, "siteId"> | null, kind: keyof Counts, siteKey?: string) {
    report.totals[kind]++;
    if (spec.global) modelReports.get(spec.name)!.counts[kind]++;
    const site = siteKey ?? item?.siteId;
    const siteReport = site ? siteReports.get(site) : undefined;
    if (siteReport) siteReport.counts[kind]++;
  }
  function fail(spec: ModelSpec, reason: string) {
    if (report.errors.length < MAX_ERRORS) report.errors.push(`${spec.name}: ${reason}`);
  }
  const reasonOf = (err: unknown) =>
    err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err instanceof Prisma.PrismaClientValidationError ? "validation" : "error";

  async function flush(spec: ModelSpec, batch: unknown[]) {
    const table = delegate(spec);
    const isSite = spec.name === SITE_MODEL;
    const items: Item[] = [];

    for (const raw of batch) {
      let data: Record<string, unknown>;
      try {
        data = reviveRow(spec, raw);
      } catch (err) {
        count(spec, null, "failed");
        fail(spec, err instanceof RowError ? err.message : "invalid row");
        continue;
      }
      const importedId = data[spec.idField] as string;

      let orphan = false;
      for (const fk of spec.foreignKeys) {
        const value = data[fk.field];
        if (typeof value !== "string") continue;
        if (absent.get(fk.target)!.has(value)) {
          if (fk.required) {
            orphan = true;
            break;
          }
          data[fk.field] = null;
          continue;
        }
        const mapped = idMap.get(fk.target)!.get(value);
        if (mapped) data[fk.field] = mapped;
      }
      if (orphan) {
        count(spec, null, "skipped");
        absent.get(spec.name)?.add(importedId);
        continue;
      }

      const siteId = isSite || spec.global ? null : spec.siteField ? (data[spec.siteField] as string) : (owner.get(spec.ownerVia!.target)!.get(data[spec.ownerVia!.field] as string) ?? null);
      const policy = isSite ? (decisions.sites[importedId] ?? "keep") : spec.global ? (decisions.models[spec.name] ?? "keep") : ((siteId && sitePolicy.get(siteId)) || "keep");
      items.push({ data, importedId, siteId, policy });
    }
    if (!items.length) return;

    // Which of these are already here: by id, then by each unique key.
    const idOf = (item: Item) => item.data[spec.idField] as string;
    const sameId = new Set((await table.findMany({ where: { [spec.idField]: { in: items.map(idOf) } }, select: { [spec.idField]: true } })).map((row) => row[spec.idField] as string));
    const otherId = new Map<Item, string>();
    for (const key of spec.uniques) {
      const keyOf = (row: Record<string, unknown>) => key.map((field) => String(row[field])).join("\u0000");
      const candidates = items.filter((item) => !sameId.has(idOf(item)) && !otherId.has(item) && key.every((field) => ["string", "number", "boolean"].includes(typeof item.data[field])));
      if (!candidates.length) continue;
      const rows = await table.findMany({
        where: { OR: candidates.map((item) => Object.fromEntries(key.map((field) => [field, item.data[field]]))) },
        select: { [spec.idField]: true, ...Object.fromEntries(key.map((field) => [field, true])) },
      });
      const here = new Map(rows.map((row) => [keyOf(row), row[spec.idField] as string]));
      for (const item of candidates) {
        const id = here.get(keyOf(item.data));
        if (id !== undefined) otherId.set(item, id);
      }
    }

    if (isSite) {
      const existingIds = items.flatMap((item) => (sameId.has(idOf(item)) ? [idOf(item)] : otherId.has(item) ? [otherId.get(item)!] : []));
      const existing = existingIds.length ? await prisma.site.findMany({ where: { id: { in: existingIds } }, select: { id: true, url: true, title: true } }) : [];
      for (const item of items) {
        const hereId = sameId.has(idOf(item)) ? idOf(item) : otherId.get(item);
        const finalId = hereId ?? item.importedId;
        siteReports.set(finalId, {
          id: item.importedId,
          url: String(item.data.url),
          title: String(item.data.title),
          match: hereId === undefined ? "new" : sameId.has(idOf(item)) ? "id" : "url",
          existing: existing.find((site) => site.id === hereId) ?? null,
          counts: zero(),
        });
        sitePolicy.set(finalId, item.policy);
      }
    }

    /** The record is (or would be) here under `finalId`: later rows can point at it. */
    const settle = (item: Item, finalId: string) => {
      if (finalId !== item.importedId) idMap.get(spec.name)?.set(item.importedId, finalId);
      owner.get(spec.name)?.set(finalId, item.siteId);
    };
    const siteKey = (item: Item, finalId: string) => (isSite ? finalId : undefined);

    const creates: Item[] = [];
    const updates: { item: Item; id: string }[] = [];
    for (const item of items) {
      const hereId = sameId.has(idOf(item)) ? idOf(item) : otherId.get(item);
      if (item.policy === "skip") {
        count(spec, item, "skipped", siteKey(item, hereId ?? item.importedId));
        absent.get(spec.name)?.add(item.importedId);
      } else if (hereId === undefined) {
        creates.push(item);
      } else {
        settle(item, hereId);
        if (item.policy === "replace") updates.push({ item, id: hereId });
        else count(spec, item, "kept", siteKey(item, hereId));
      }
    }

    const created = (item: Item) => {
      settle(item, idOf(item));
      count(spec, item, "created", siteKey(item, idOf(item)));
    };
    const notCreated = (item: Item, err: unknown) => {
      count(spec, item, "failed", siteKey(item, idOf(item)));
      fail(spec, reasonOf(err));
      absent.get(spec.name)?.add(item.importedId);
    };
    if (creates.length) {
      if (dryRun) creates.forEach(created);
      else {
        try {
          await table.createMany({ data: creates.map((item) => item.data) });
          creates.forEach(created);
        } catch {
          // One bad row fails the whole batch: retry them one by one so the good rows still arrive.
          for (const item of creates) {
            try {
              await table.create({ data: item.data });
              created(item);
            } catch (err) {
              notCreated(item, err);
            }
          }
        }
      }
    }

    if (updates.length) {
      // The record keeps the id it has here; everything else comes from the file.
      const change = ({ item, id }: { item: Item; id: string }) => {
        const data = { ...item.data };
        delete data[spec.idField];
        return table.update({ where: { [spec.idField]: id }, data });
      };
      const updated = ({ item, id }: { item: Item; id: string }) => count(spec, item, "updated", siteKey(item, id));
      if (dryRun) updates.forEach(updated);
      else {
        try {
          await prisma.$transaction(updates.map(change));
          updates.forEach(updated);
        } catch {
          for (const update of updates) {
            try {
              await change(update);
              updated(update);
            } catch (err) {
              count(spec, update.item, "failed", siteKey(update.item, update.id));
              fail(spec, reasonOf(err));
            }
          }
        }
      }
    }
  }

  let total = 0;
  let processed = 0;
  let sawHeader = false;
  let sawEnd = false;
  let current: ModelSpec | null = null;
  let position = -1;
  let batch: unknown[] = [];
  let batchBytes = 0;

  async function flushBatch() {
    if (!current || !batch.length) return;
    if (opts.signal?.aborted) throw new ImportError("cancelled");
    const rows = batch;
    batch = [];
    batchBytes = 0;
    await flush(current, rows);
    processed += rows.length;
    opts.onProgress?.(processed, Math.max(total, processed));
  }

  for await (const text of readLines(file)) {
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      throw new ImportError("invalid_file");
    }
    if (!line || typeof line !== "object" || Array.isArray(line)) throw new ImportError("invalid_file");
    const entry = line as Record<string, unknown>;

    if (!sawHeader) {
      if (entry.format !== FORMAT || typeof entry.version !== "number") throw new ImportError("invalid_file");
      if (entry.version > FORMAT_VERSION) throw new ImportError("unsupported_version");
      report.app = typeof entry.app === "string" ? entry.app.slice(0, 40) : null;
      report.exportedAt = typeof entry.exportedAt === "string" && !Number.isNaN(Date.parse(entry.exportedAt)) ? new Date(entry.exportedAt).toISOString() : null;
      if (entry.models && typeof entry.models === "object") {
        for (const value of Object.values(entry.models)) if (typeof value === "number" && value > 0) total += value;
      }
      sawHeader = true;
      continue;
    }
    if (sawEnd) throw new ImportError("invalid_file");
    if (entry.end === true) {
      sawEnd = true;
      continue;
    }
    if (typeof entry.m !== "string") throw new ImportError("invalid_file");
    report.rows++;

    const spec = MODEL_BY_NAME.get(entry.m);
    if (!spec) {
      report.ignored++;
      continue;
    }
    if (spec !== current) {
      await flushBatch();
      // Children before their parents cannot be imported: the file was not written by an export.
      const next = MODELS.indexOf(spec);
      if (next < position) throw new ImportError("invalid_file");
      position = next;
      current = spec;
    }
    batch.push(entry.r);
    batchBytes += text.length;
    if (batch.length >= BATCH_ROWS || batchBytes >= BATCH_BYTES) await flushBatch();
  }
  await flushBatch();
  if (!sawHeader) throw new ImportError("invalid_file");
  if (!sawEnd) throw new ImportError("incomplete_file");

  report.sites = [...siteReports.values()];
  report.models = [...modelReports.values()].filter((entry) => Object.values(entry.counts).some(Boolean));
  return report;
}
