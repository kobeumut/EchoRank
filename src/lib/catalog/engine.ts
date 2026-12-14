// Bridge to the Python `geo-products` CLI (services/crawler): sitemap discovery and product fetch + per-page rules.
// The site is read like a search bot (robots.txt, adaptive rate, netguard), never through a shop API.
// Tests and alternative deployments can swap the engine with `setProductsEngine`.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runEngine } from "../services/audit-runner";
import { SEVERITIES } from "../constants";

const nullableStr = z.string().nullable().optional().transform((v) => v ?? null);
const nullableNum = z.number().nullable().optional().transform((v) => v ?? null);

export const engineFindingSchema = z.object({
  ruleId: z.string().min(1).max(100),
  severity: z.enum(SEVERITIES),
  category: z.string().max(40).default("product"),
  title: z.string().max(500),
  description: z.string().max(4000).nullable().optional(),
  fix: z.string().max(4000).nullable().optional(),
  evidence: z.array(z.string().max(2000)).max(50).default([]),
  review: z.boolean().default(false),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();
export type EngineFinding = z.infer<typeof engineFindingSchema>;

export const engineProductSchema = z.object({
  url: z.string(),
  finalUrl: nullableStr,
  statusCode: z.number().int().nullable().optional().transform((v) => v ?? null),
  error: nullableStr,
  fetchedAt: nullableStr,
  isProduct: z.boolean().default(false),
  kind: z.string().default("other"),
  name: nullableStr,
  brand: nullableStr,
  brandKey: nullableStr,
  gtin: nullableStr,
  sku: nullableStr,
  sizeValue: nullableNum,
  sizeUnit: nullableStr,
  fields: z.record(z.string(), z.unknown()).nullable().optional(),
  contentHash: nullableStr,
  score: z.number().nullable().optional(),
  findings: z.array(engineFindingSchema).default([]),
}).passthrough();
export type EngineProduct = z.infer<typeof engineProductSchema>;

export const fetchOutputSchema = z.object({
  version: z.number().optional(),
  rulesVersion: z.string().nullable().optional(),
  stats: z.record(z.string(), z.unknown()).default({}),
  stoppedReason: z.string().nullable().optional(),
  remaining: z.array(z.string()).default([]),
  products: z.array(engineProductSchema).default([]),
}).passthrough();
export type FetchOutput = z.infer<typeof fetchOutputSchema>;

export const sitemapOutputSchema = z.object({
  notModified: z.boolean().default(false),
  etag: z.string().nullable().optional(),
  lastModified: z.string().nullable().optional(),
  urls: z.array(z.object({ loc: z.string(), lastmod: z.string().nullable().optional() }).passthrough()).default([]),
}).passthrough();
export type SitemapOutput = z.infer<typeof sitemapOutputSchema>;

export type FetchOptions = {
  profile: string;
  lang: string;
  rate: "auto" | number;
  maxRps: number;
  startRps?: number | null;
  deadline?: Date | null;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
};

export interface ProductsEngine {
  sitemap(url: string, validators: { etag?: string | null; lastModified?: string | null }, signal?: AbortSignal): Promise<SitemapOutput>;
  fetch(urls: string[], opts: FetchOptions): Promise<FetchOutput>;
}

/** GEO_PRODUCTS_BIN, else `geo-products` next to GEO_AUDIT_BIN (same virtualenv), else null. */
export function productsBin(): string | null {
  const explicit = process.env.GEO_PRODUCTS_BIN?.trim();
  if (explicit) return explicit;
  const audit = process.env.GEO_AUDIT_BIN?.trim();
  return audit ? path.join(path.dirname(audit), "geo-products") : null;
}

const userAgentArgs = () => (process.env.CRAWLER_USER_AGENT?.trim() ? ["--user-agent", process.env.CRAWLER_USER_AGENT.trim()] : []);

export function createCliProductsEngine(bin: string): ProductsEngine {
  async function withDir<T>(fn: (dir: string) => Promise<T>) {
    const dir = await mkdtemp(path.join(tmpdir(), "geo-products-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return {
    sitemap: (url, validators, signal) => withDir(async (dir) => {
      const out = path.join(dir, "sitemap.json");
      const args = ["sitemap", "--url", url, "--out", out, ...userAgentArgs()];
      if (validators.etag) args.push("--etag", validators.etag);
      if (validators.lastModified) args.push("--last-modified", validators.lastModified);
      const { code, stderr } = await runEngine(bin, args, { timeoutMs: 5 * 60_000, signal, onProgress: () => undefined });
      if (code !== 0) throw new Error(`geo-products sitemap exited with code ${code}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`);
      return sitemapOutputSchema.parse(JSON.parse(await readFile(out, "utf8")));
    }),
    fetch: (urls, opts) => withDir(async (dir) => {
      const list = path.join(dir, "urls.txt");
      const out = path.join(dir, "products.json");
      await writeFile(list, urls.join("\n"));
      const args = [
        "fetch", "--urls-file", list, "--out", out, "--profile", opts.profile, "--lang", opts.lang,
        "--rate", opts.rate === "auto" ? "auto" : String(opts.rate), "--max-rps", String(opts.maxRps), "--progress", ...userAgentArgs(),
      ];
      if (opts.rate === "auto" && opts.startRps) args.push("--start-rps", String(opts.startRps));
      if (opts.deadline) args.push("--deadline", opts.deadline.toISOString());
      // The engine stops itself at the deadline; the timeout is only a safety net.
      const timeoutMs = opts.deadline ? Math.max(60_000, opts.deadline.getTime() - Date.now() + 5 * 60_000) : 60 * 60_000;
      const { code, stderr } = await runEngine(bin, args, {
        timeoutMs, signal: opts.signal,
        onProgress: (e) => {
          const ev = e as { done?: number; total?: number };
          if (typeof ev?.done === "number") opts.onProgress?.(ev.done, ev.total ?? urls.length);
        },
      });
      if (code !== 0) throw new Error(`geo-products fetch exited with code ${code}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`);
      return fetchOutputSchema.parse(JSON.parse(await readFile(out, "utf8")));
    }),
  };
}

let override: ProductsEngine | null | undefined;

/** Test hook / custom deployments. `undefined` restores the CLI default. */
export function setProductsEngine(engine: ProductsEngine | null | undefined) {
  override = engine;
}

export function getProductsEngine(): ProductsEngine | null {
  if (override !== undefined) return override;
  const bin = productsBin();
  return bin ? createCliProductsEngine(bin) : null;
}

// ---- manufacturer sites (geo-products brand-discover / brand-index) ----

export const brandCandidateSchema = z.object({
  domain: z.string(),
  source: z.string().default("heuristic"),
  finalUrl: z.string().nullable().optional(),
  reachable: z.boolean().default(false),
  score: z.number().default(0),
  signals: z.record(z.string(), z.unknown()).default({}),
}).passthrough();
export type BrandCandidate = z.infer<typeof brandCandidateSchema>;

export const brandDiscoverSchema = z.object({
  brand: z.string(),
  candidates: z.array(brandCandidateSchema).default([]),
  best: brandCandidateSchema.nullable().optional(),
}).passthrough();
export type BrandDiscoverOutput = z.infer<typeof brandDiscoverSchema>;

export const brandRecordSchema = z.object({
  url: z.string(),
  name: z.string().nullable().optional(),
  brand: z.string().nullable().optional(),
  gtins: z.array(z.string()).default([]),
  sizes: z.array(z.tuple([z.number(), z.string()])).default([]),
  inci: z.array(z.string()).default([]),
  inciRaw: z.string().nullable().optional(),
  usage: z.string().nullable().optional(),
  warnings: z.string().nullable().optional(),
  benefits: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  spf: z.number().nullable().optional(),
  contentHash: z.string().nullable().optional(),
}).passthrough();
export type BrandRecord = z.infer<typeof brandRecordSchema>;

export const brandIndexSchema = z.object({
  stats: z.record(z.string(), z.unknown()).default({}),
  stoppedReason: z.string().nullable().optional(),
  products: z.array(brandRecordSchema).default([]),
}).passthrough();
export type BrandIndexOutput = z.infer<typeof brandIndexSchema>;

export interface BrandEngine {
  discover(brand: string, opts: { gtins: string[]; candidates: string[]; exclude: string[]; deadline?: Date | null; signal?: AbortSignal }): Promise<BrandDiscoverOutput>;
  index(siteUrl: string, opts: { brand: string; maxPages: number; rate: number; deadline?: Date | null; signal?: AbortSignal }): Promise<BrandIndexOutput>;
}

export function createCliBrandEngine(bin: string): BrandEngine {
  async function run<T>(schema: z.ZodType<T>, args: string[], files: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), "geo-brand-"));
    try {
      const out = path.join(dir, "out.json");
      for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
      const resolved = args.map((a) => (a.startsWith("@") ? path.join(dir, a.slice(1)) : a));
      const { code, stderr } = await runEngine(bin, [...resolved, "--out", out, ...userAgentArgs()], { timeoutMs, signal, onProgress: () => undefined });
      if (code !== 0) throw new Error(`geo-products ${args[0]} exited with code ${code}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`);
      return schema.parse(JSON.parse(await readFile(out, "utf8")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const timeout = (deadline?: Date | null, fallback = 15 * 60_000) => (deadline ? Math.max(60_000, deadline.getTime() - Date.now() + 2 * 60_000) : fallback);
  return {
    discover: (brand, o) => run(brandDiscoverSchema, [
      "brand-discover", "--brand", brand, "--gtins-file", "@gtins.txt",
      ...(o.candidates.length ? ["--candidates", o.candidates.join(",")] : []),
      ...(o.exclude.length ? ["--exclude", o.exclude.join(",")] : []),
      ...(o.deadline ? ["--deadline", o.deadline.toISOString()] : []),
    ], { "gtins.txt": o.gtins.join("\n") }, timeout(o.deadline, 10 * 60_000), o.signal),
    index: (siteUrl, o) => run(brandIndexSchema, [
      "brand-index", "--url", siteUrl, "--brand", o.brand, "--max-pages", String(o.maxPages), "--rate", String(o.rate),
      ...(o.deadline ? ["--deadline", o.deadline.toISOString()] : []),
    ], {}, timeout(o.deadline, 60 * 60_000), o.signal),
  };
}

let brandOverride: BrandEngine | null | undefined;
export function setBrandEngine(engine: BrandEngine | null | undefined) {
  brandOverride = engine;
}
export function getBrandEngine(): BrandEngine | null {
  if (brandOverride !== undefined) return brandOverride;
  const bin = productsBin();
  return bin ? createCliBrandEngine(bin) : null;
}
