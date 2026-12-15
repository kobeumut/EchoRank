import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { prisma } from "@/lib/db";
import { APP_VERSION } from "@/lib/version";
import { FORMAT, FORMAT_VERSION, MODELS, type ModelSpec } from "./models";

/**
 * Export file: gzip-compressed text, one JSON value per line.
 *   line 1      { format, version, app, exportedAt, models: { <Model>: <row count> } }
 *   then        { m: "<Model>", r: { ...row } }      parents before children
 *   last line   { end: true, rows: <rows written> }   a file without it was cut short
 * Rows are read page by page, so the whole database is never held in memory. The file is not a snapshot: a row
 * written while the export runs may be missing, or arrive without its parent (the import then reports it).
 */

const PAGE = 200;

type Delegate = {
  count(): Promise<number>;
  findMany(args: unknown): Promise<Record<string, unknown>[]>;
};
const delegate = (spec: ModelSpec) => (prisma as unknown as Record<string, Delegate>)[spec.delegate];

export async function* exportLines(): AsyncGenerator<string> {
  const models: Record<string, number> = {};
  for (const spec of MODELS) models[spec.name] = await delegate(spec).count();
  yield `${JSON.stringify({ format: FORMAT, version: FORMAT_VERSION, app: APP_VERSION, exportedAt: new Date().toISOString(), models })}\n`;

  let rows = 0;
  for (const spec of MODELS) {
    let cursor: unknown;
    for (;;) {
      const page = await delegate(spec).findMany({
        orderBy: { [spec.idField]: "asc" },
        take: PAGE,
        ...(cursor === undefined ? {} : { cursor: { [spec.idField]: cursor }, skip: 1 }),
      });
      for (const row of page) yield `${JSON.stringify({ m: spec.name, r: row })}\n`;
      rows += page.length;
      if (page.length < PAGE) break;
      cursor = page[page.length - 1][spec.idField];
    }
  }
  yield `${JSON.stringify({ end: true, rows })}\n`;
}

/** The export as a gzip byte stream. A failure while reading the database destroys the stream. */
export function exportStream(): Readable {
  const gzip = createGzip();
  pipeline(Readable.from(exportLines()), gzip).catch((err) => gzip.destroy(err instanceof Error ? err : new Error(String(err))));
  return gzip;
}

export async function exportToFile(file: string): Promise<void> {
  await pipeline(Readable.from(exportLines()), createGzip(), createWriteStream(file, { mode: 0o600 }));
}

/** `echorank-export-20261215-1830.ndjson.gz` (UTC). */
export function exportFilename(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  return `echorank-export-${stamp}.ndjson.gz`;
}
