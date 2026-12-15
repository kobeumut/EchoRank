import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { exportFilename, exportLines, exportToFile } from "@/lib/data-transfer/export";
import { ImportError, runImport } from "@/lib/data-transfer/import";
import { cancelJob, currentJob } from "@/lib/data-transfer/jobs";
import { MODELS } from "@/lib/data-transfer/models";
import * as exportRoute from "@/app/api/settings/data/export/route";
import * as importRoute from "@/app/api/settings/data/import/route";
import * as chunkRoute from "@/app/api/settings/data/import/[id]/route";
import * as analyzeRoute from "@/app/api/settings/data/import/[id]/analyze/route";
import * as runRoute from "@/app/api/settings/data/import/[id]/run/route";
import { createApiToken } from "@/lib/api-tokens";
import { req, resetDb } from "./helpers";

let dir: string;
const file = (name = "export.ndjson.gz") => path.join(dir, name);

async function wipe() {
  await resetDb();
  await prisma.apiToken.deleteMany();
}

beforeEach(async () => {
  await wipe();
  dir = mkdtempSync(path.join(tmpdir(), "data-transfer-"));
  vi.stubEnv("ECHORANK_IMPORT_DIR", dir);
});
afterEach(async () => {
  const job = await currentJob();
  if (job) await cancelJob(job.id);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await wipe();
  await prisma.$disconnect();
});

/** A site with rows in every kind of relation the import has to follow. */
async function seedSite(url = "https://shop.example", title = "Shop") {
  const site = await prisma.site.create({ data: { url, title, settings: { depth: 3 }, integrations: { indexnow: "key-1" } } });
  const session = await prisma.crawlSession.create({ data: { siteId: site.id, status: "done", finishedAt: new Date("2026-03-01T10:00:00.000Z") } });
  await prisma.crawledPage.create({ data: { siteId: site.id, crawlSessionId: session.id, url: `${url}/a`, title: "A", wordCount: 120, data: { h2: ["x", "y"], nested: { ok: true } } } });
  await prisma.crawledPage.create({ data: { siteId: site.id, url: `${url}/b`, title: "B" } });
  const brand = await prisma.graphEntity.create({ data: { siteId: site.id, crawlSessionId: session.id, key: "brand:acme", entityType: "Brand", name: "Acme" } });
  const item = await prisma.graphEntity.create({ data: { siteId: site.id, key: "product:1", entityType: "Product", name: "Cream", properties: { price: 12.5 } } });
  await prisma.graphRelation.create({ data: { siteId: site.id, sourceId: item.id, targetId: brand.id, relationType: "brand", weight: 0.75 } });
  await prisma.entityEnrichment.create({ data: { siteId: site.id, entityId: brand.id, entityKey: "brand:acme", entityName: "Acme", entityType: "Brand", isVerified: true, matchConfidence: 0.9 } });
  const audit = await prisma.geoAudit.create({ data: { siteId: site.id, crawlSessionId: session.id } });
  const action = await prisma.actionItem.create({ data: { siteId: site.id, auditId: audit.id, title: "Add schema", category: "schema", impact: "high", priority: 8.5 } });
  const product = await prisma.product.create({ data: { siteId: site.id, url: `${url}/p/1`, name: "Cream", score: 71, compareOptOut: true, fields: { inci: ["aqua"] } } });
  await prisma.productDiscrepancy.create({ data: { productId: product.id, field: "size", severity: "serious", fingerprint: "size:1", siteValue: "50 ml", sourceValue: "75 ml" } });
  await prisma.catalogState.create({ data: { siteId: site.id, lastRps: 1.5 } });
  return { site, session, brand, item, audit, action, product };
}

/** Every exported row, by model, sorted by id: what "the same data" means in these tests. */
async function snapshot() {
  const out: Record<string, unknown[]> = {};
  for (const spec of MODELS) {
    const table = (prisma as unknown as Record<string, { findMany(args: unknown): Promise<unknown[]> }>)[spec.delegate];
    out[spec.name] = JSON.parse(JSON.stringify(await table.findMany({ orderBy: { [spec.idField]: "asc" } })));
  }
  return out;
}

/** Writes an export-shaped file from lines, for the cases a real export cannot produce. */
function writeLines(lines: unknown[], name = "crafted.ndjson.gz") {
  writeFileSync(file(name), gzipSync(lines.map((line) => JSON.stringify(line)).join("\n") + "\n"));
  return file(name);
}
const header = { format: "echorank-export", version: 1, app: "0.0.0", exportedAt: "2026-01-01T00:00:00.000Z", models: {} };

describe("export file", () => {
  it("orders models parents first and leaves out the short-lived ones", () => {
    const names = MODELS.map((spec) => spec.name);
    for (const spec of MODELS) for (const fk of spec.foreignKeys) expect(names.indexOf(fk.target), `${spec.name} -> ${fk.target}`).toBeLessThan(names.indexOf(spec.name));
    expect(names[0]).toBe("Site");
    expect(names).not.toContain("LoginThrottle");
    expect(names).not.toContain("AgentJob");
    // Every other model of the schema is carried: a new model is exported without touching the module.
    expect(names.length).toBe(Prisma.dmmf.datamodel.models.length - 2);
    expect(MODELS.filter((spec) => spec.global).map((spec) => spec.name).sort()).toEqual(["AgentDevice", "ApiToken", "AppSetting"]);
  });

  it("starts with a header, ends with the row count, and holds every row", async () => {
    await seedSite();
    await prisma.appSetting.create({ data: { key: "llm", value: { transport: "cli" } } });
    const lines: Record<string, unknown>[] = [];
    for await (const line of exportLines()) lines.push(JSON.parse(line));
    expect(lines[0]).toMatchObject({ format: "echorank-export", version: 1, models: { Site: 1, CrawledPage: 2, AppSetting: 1 } });
    expect(lines.at(-1)).toEqual({ end: true, rows: lines.length - 2 });
    expect(lines.filter((line) => line.m === "CrawledPage")).toHaveLength(2);
    expect(exportFilename(new Date("2026-12-15T18:30:45.000Z"))).toBe("echorank-export-20261215-1830.ndjson.gz");
  });

  it("pages through tables larger than one page", async () => {
    const site = await prisma.site.create({ data: { url: "https://big.example", title: "Big" } });
    await prisma.crawledPage.createMany({ data: Array.from({ length: 450 }, (_, i) => ({ siteId: site.id, url: `https://big.example/${i}` })) });
    await exportToFile(file());
    const urls = gunzipSync(readFileSync(file())).toString().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.m === "CrawledPage").map((line) => line.r.url);
    expect(new Set(urls).size).toBe(450);
  });
});

describe("import", () => {
  it("restores an export into an empty database exactly", async () => {
    await seedSite();
    await seedSite("https://other.example", "Other");
    await prisma.appSetting.create({ data: { key: "llm", value: { transport: "cli" } } });
    await prisma.apiToken.create({ data: { name: "ci", prefix: "ert_abc…", hash: "hash-1" } });
    await prisma.agentDevice.create({ data: { name: "Mac", prefix: "erd_abc…", hash: "device-hash-1", capabilities: { clis: [] }, lastSeenAt: new Date("2026-05-05T05:05:05.000Z") } });
    const before = await snapshot();
    await exportToFile(file());

    await wipe();
    expect((await snapshot()).Site).toEqual([]);
    const progress: number[] = [];
    const report = await runImport(file(), { onProgress: (done) => progress.push(done) });

    expect(await snapshot()).toEqual(before);
    const rows = Object.values(before).reduce((sum, list) => sum + list.length, 0);
    expect(report.totals).toEqual({ created: rows, updated: 0, kept: 0, skipped: 0, failed: 0 });
    expect(report.rows).toBe(rows);
    expect(report.sites.map((site) => site.match)).toEqual(["new", "new"]);
    expect(report.models.map((entry) => entry.model).sort()).toEqual(["AgentDevice", "ApiToken", "AppSetting"]);
    expect(progress.at(-1)).toBe(rows);
  });

  it("is a no-op the second time: everything is already here", async () => {
    await seedSite();
    const before = await snapshot();
    await exportToFile(file());
    const report = await runImport(file());
    expect(await snapshot()).toEqual(before);
    expect(report.totals.created + report.totals.updated + report.totals.failed).toBe(0);
    expect(report.totals.kept).toBe(report.rows);
    expect(report.sites[0]).toMatchObject({ match: "id", existing: { url: "https://shop.example", title: "Shop" } });
  });

  it("a dry run reports what would happen and writes nothing", async () => {
    const { site } = await seedSite();
    await exportToFile(file());
    await prisma.crawledPage.deleteMany({ where: { url: "https://shop.example/b" } });
    const before = await snapshot();
    const report = await runImport(file(), { dryRun: true });
    expect(await snapshot()).toEqual(before);
    expect(report.sites[0]).toMatchObject({ id: site.id, match: "id", counts: { created: 1, kept: report.rows - 1 } });
  });

  describe("when a record is already here", () => {
    /** The file holds the original; the database has since changed a page and an action, and lost a page. */
    async function diverge() {
      const seeded = await seedSite();
      await exportToFile(file());
      await prisma.site.update({ where: { id: seeded.site.id }, data: { title: "Edited here" } });
      await prisma.crawledPage.updateMany({ where: { url: "https://shop.example/a" }, data: { title: "A edited here" } });
      await prisma.actionItem.update({ where: { id: seeded.action.id }, data: { status: "resolved" } });
      await prisma.crawledPage.deleteMany({ where: { url: "https://shop.example/b" } });
      const extra = await prisma.crawledPage.create({ data: { siteId: seeded.site.id, url: "https://shop.example/only-here", title: "Only here" } });
      return { ...seeded, extra };
    }

    it("keep: leaves what is here and adds what is missing", async () => {
      const { site, action } = await diverge();
      const report = await runImport(file(), { decisions: { sites: { [site.id]: "keep" }, models: {} } });
      expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).title).toBe("Edited here");
      expect((await prisma.crawledPage.findFirstOrThrow({ where: { url: "https://shop.example/a" } })).title).toBe("A edited here");
      expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: action.id } })).status).toBe("resolved");
      expect(await prisma.crawledPage.count({ where: { url: "https://shop.example/b" } })).toBe(1);
      expect(await prisma.crawledPage.count({ where: { url: "https://shop.example/only-here" } })).toBe(1);
      expect(report.totals).toMatchObject({ created: 1, updated: 0, failed: 0 });
    });

    it("replace: the file wins, and what only exists here stays", async () => {
      const { site, action } = await diverge();
      const report = await runImport(file(), { decisions: { sites: { [site.id]: "replace" }, models: {} } });
      expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).title).toBe("Shop");
      expect((await prisma.crawledPage.findFirstOrThrow({ where: { url: "https://shop.example/a" } })).title).toBe("A");
      expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: action.id } })).status).toBe("open");
      expect(await prisma.crawledPage.count({ where: { url: "https://shop.example/b" } })).toBe(1);
      expect(await prisma.crawledPage.count({ where: { url: "https://shop.example/only-here" } })).toBe(1);
      expect(report.totals).toMatchObject({ created: 1, kept: 0, failed: 0 });
      expect(report.totals.updated).toBe(report.rows - 1);
    });

    it("skip: takes nothing of that site, and still imports the others", async () => {
      const { site } = await diverge();
      const other = await prisma.site.create({ data: { url: "https://second.example", title: "Second" } });
      await prisma.crawledPage.create({ data: { siteId: other.id, url: "https://second.example/x" } });
      await exportToFile(file("both.ndjson.gz"));
      await prisma.site.delete({ where: { id: other.id } });
      await prisma.crawledPage.deleteMany({ where: { url: "https://shop.example/only-here" } });
      const before = await prisma.crawledPage.count({ where: { siteId: site.id } });

      const report = await runImport(file("both.ndjson.gz"), { decisions: { sites: { [site.id]: "skip" }, models: {} } });
      expect(await prisma.crawledPage.count({ where: { siteId: site.id } })).toBe(before);
      expect(await prisma.crawledPage.count({ where: { siteId: other.id } })).toBe(1);
      expect(report.sites.find((entry) => entry.id === site.id)!.counts).toMatchObject({ skipped: 1, created: 0, updated: 0 });
      expect(report.totals).toMatchObject({ created: 2, updated: 0, kept: 0, failed: 0 });
      expect(report.totals.skipped).toBe(report.rows - 2);
    });

    it("decides server-wide models on their own", async () => {
      await prisma.appSetting.create({ data: { key: "llm", value: { transport: "api" } } });
      await prisma.apiToken.create({ data: { name: "from file", prefix: "ert_abc…", hash: "hash-1" } });
      await exportToFile(file());
      await prisma.appSetting.update({ where: { key: "llm" }, data: { value: { transport: "cli" } } });
      await prisma.apiToken.deleteMany();

      const report = await runImport(file(), { decisions: { sites: {}, models: { AppSetting: "replace", ApiToken: "skip" } } });
      expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: "llm" } })).value).toEqual({ transport: "api" });
      expect(await prisma.apiToken.count()).toBe(0);
      expect(report.models).toEqual([
        { model: "AppSetting", counts: { created: 0, updated: 1, kept: 0, skipped: 0, failed: 0 } },
        { model: "ApiToken", counts: { created: 0, updated: 0, kept: 0, skipped: 1, failed: 0 } },
      ]);
    });
  });

  describe("when the same site was added on both servers (same URL, other ids)", () => {
    /** Exports a site, then replaces it here with a look-alike that got its own ids. */
    async function twin() {
      const original = await seedSite();
      await exportToFile(file());
      await wipe();
      const site = await prisma.site.create({ data: { url: "https://shop.example", title: "Twin" } });
      const brand = await prisma.graphEntity.create({ data: { siteId: site.id, key: "brand:acme", entityType: "Brand", name: "Acme here" } });
      const product = await prisma.product.create({ data: { siteId: site.id, url: "https://shop.example/p/1", name: "Cream here" } });
      return { original, site, brand, product };
    }

    it("is reported as a URL match", async () => {
      const { original, site } = await twin();
      const report = await runImport(file(), { dryRun: true });
      expect(report.sites).toHaveLength(1);
      expect(report.sites[0]).toMatchObject({ id: original.site.id, match: "url", existing: { id: site.id, title: "Twin" } });
      // The site, the brand entity and the product are here already; everything else would be new.
      expect(report.sites[0].counts).toMatchObject({ kept: 3, created: report.rows - 3, failed: 0 });
    });

    it("keep: merges into the site that is here, following the ids it has", async () => {
      const { original, site, brand, product } = await twin();
      const report = await runImport(file());
      expect(report.totals.failed).toBe(0);
      expect(await prisma.site.count()).toBe(1);
      expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).title).toBe("Twin");
      expect(await prisma.crawledPage.count({ where: { siteId: site.id } })).toBe(2);
      // The relation pointed at the file's brand entity; it now points at the one that was here.
      const relation = await prisma.graphRelation.findFirstOrThrow({ where: { siteId: site.id } });
      expect(relation.targetId).toBe(brand.id);
      expect(relation.sourceId).toBe(original.item.id);
      expect((await prisma.graphEntity.findUniqueOrThrow({ where: { id: brand.id } })).name).toBe("Acme here");
      expect((await prisma.entityEnrichment.findFirstOrThrow({ where: { siteId: site.id } })).entityId).toBe(brand.id);
      // A model that reaches its site through a parent (discrepancy -> product) lands under the product here.
      expect((await prisma.productDiscrepancy.findFirstOrThrow()).productId).toBe(product.id);
      expect((await prisma.catalogState.findUniqueOrThrow({ where: { siteId: site.id } })).lastRps).toBe(1.5);
    });

    it("replace: overwrites the records that are here and keeps their ids", async () => {
      const { original, site, brand, product } = await twin();
      const report = await runImport(file(), { decisions: { sites: { [original.site.id]: "replace" }, models: {} } });
      expect(report.totals).toMatchObject({ updated: 3, failed: 0 });
      expect(await prisma.site.findMany({ select: { id: true, title: true } })).toEqual([{ id: site.id, title: "Shop" }]);
      expect((await prisma.graphEntity.findUniqueOrThrow({ where: { id: brand.id } })).name).toBe("Acme");
      expect(await prisma.product.findMany({ select: { id: true, name: true, score: true } })).toEqual([{ id: product.id, name: "Cream", score: 71 }]);
    });

    it("skip: leaves the site here untouched", async () => {
      const { original, site } = await twin();
      const before = await snapshot();
      const report = await runImport(file(), { decisions: { sites: { [original.site.id]: "skip" }, models: {} } });
      expect(await snapshot()).toEqual(before);
      expect(report.totals).toMatchObject({ created: 0, updated: 0, kept: 0, failed: 0 });
      expect(report.sites[0]).toMatchObject({ match: "url", existing: { id: site.id } });
    });
  });

  describe("files that are not a good export", () => {
    it("refuses a file that is not gzip, not an export, or from a newer format", async () => {
      writeFileSync(file("plain.txt"), "hello");
      await expect(runImport(file("plain.txt"))).rejects.toMatchObject({ code: "invalid_file" });
      await expect(runImport(writeLines([{ some: "json" }]))).rejects.toMatchObject({ code: "invalid_file" });
      await expect(runImport(writeLines([{ ...header, version: 2 }, { end: true, rows: 0 }]))).rejects.toMatchObject({ code: "unsupported_version" });
      await expect(runImport(writeLines([]))).rejects.toMatchObject({ code: "invalid_file" });
    });

    it("refuses a file that was cut short", async () => {
      await seedSite();
      await exportToFile(file());
      const bytes = readFileSync(file());
      writeFileSync(file("cut.gz"), bytes.subarray(0, bytes.length - 40));
      await expect(runImport(file("cut.gz"), { dryRun: true })).rejects.toMatchObject({ code: "incomplete_file" });
      // Whole gzip, but the closing line is missing.
      await expect(runImport(writeLines([header, { m: "Site", r: { id: "s1", url: "https://x.example", title: "X" } }]), { dryRun: true })).rejects.toBeInstanceOf(ImportError);
    });

    it("refuses children that come before their parents", async () => {
      const lines = [header, { m: "CrawledPage", r: { id: "p1", siteId: "s1", url: "https://x.example/a" } }, { m: "Site", r: { id: "s1", url: "https://x.example", title: "X" } }, { end: true, rows: 2 }];
      await expect(runImport(writeLines(lines))).rejects.toMatchObject({ code: "invalid_file" });
    });

    it("skips bad rows and their children, and imports the rest", async () => {
      const now = "2026-01-01T00:00:00.000Z";
      const report = await runImport(writeLines([
        header,
        { m: "Site", r: { id: "s1", url: "https://good.example", title: "Good", createdAt: now, updatedAt: now, unknownColumn: "ignored" } },
        { m: "Site", r: { id: "s2", url: "https://bad.example", title: 42 } },
        { m: "Site", r: { url: "https://noid.example", title: "No id" } },
        { m: "CrawledPage", r: { id: "p1", siteId: "s1", url: "https://good.example/a", wordCount: 5, data: null } },
        { m: "CrawledPage", r: { id: "p2", siteId: "s2", url: "https://bad.example/a" } },
        { m: "CrawledPage", r: { id: "p3", siteId: "missing", url: "https://nowhere.example/a" } },
        { m: "CrawledPage", r: { id: "p4", siteId: "s1", url: "https://good.example/b", crawledAt: "not a date" } },
        { m: "FutureModel", r: { id: "f1" } },
        { end: true, rows: 8 },
      ]));
      expect(await prisma.site.findMany({ select: { id: true, url: true } })).toEqual([{ id: "s1", url: "https://good.example" }]);
      expect(await prisma.crawledPage.findMany({ select: { id: true, data: true } })).toEqual([{ id: "p1", data: null }]);
      // s2 and the id-less site are invalid; p2 has no importable site; p3's site does not exist; p4 has a bad date.
      expect(report.totals).toEqual({ created: 2, updated: 0, kept: 0, skipped: 0, failed: 5 });
      expect(report.ignored).toBe(1);
      expect(report.errors.join("\n")).toContain("Site: title is not a String");
      expect(report.errors.join("\n")).not.toContain("https://");
    });

    it("stops between batches when cancelled", async () => {
      await seedSite();
      await exportToFile(file());
      const abort = new AbortController();
      abort.abort();
      await expect(runImport(file(), { dryRun: true, signal: abort.signal })).rejects.toMatchObject({ code: "cancelled" });
    });
  });
});

describe("routes", () => {
  const auth = { token: "test-token" };
  const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
  beforeEach(() => vi.stubEnv("API_TOKEN", "test-token"));

  async function upload(bytes: Buffer, chunk = 1000) {
    const created = await importRoute.POST(req("/api/settings/data/import", { method: "POST", ...auth }), undefined as never);
    expect(created.status).toBe(201);
    const { job } = await created.json();
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      const part = bytes.subarray(offset, offset + chunk);
      const res = await chunkRoute.PUT(new Request(`http://localhost/api/settings/data/import/${job.id}?offset=${offset}&length=${part.length}`, { method: "PUT", headers: { authorization: "Bearer test-token" }, body: new Uint8Array(part) }), idCtx(job.id));
      expect(res.status).toBe(200);
    }
    return job.id as string;
  }
  async function waitFor(states: string[]) {
    for (let i = 0; i < 400; i++) {
      const { job } = await (await importRoute.GET(req("/api/settings/data/import", auth), undefined as never)).json();
      if (job && states.includes(job.state)) return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`import did not reach ${states.join("/")}`);
  }

  it("only the API token or the dashboard may export or import", async () => {
    const { secret } = await createApiToken("personal");
    for (const token of [secret, "wrong"]) {
      expect((await exportRoute.GET(req("/api/settings/data/export", { token }), undefined as never)).status).toBe(403);
      expect((await importRoute.POST(req("/api/settings/data/import", { method: "POST", token }), undefined as never)).status).toBe(403);
      expect((await importRoute.GET(req("/api/settings/data/import", { token }), undefined as never)).status).toBe(403);
    }
    expect((await exportRoute.GET(req("/api/settings/data/export"), undefined as never)).status).toBe(403);
    expect(await currentJob()).toBeNull();

    // Without API_TOKEN the server is an open local install: only the dashboard itself may ask.
    vi.stubEnv("API_TOKEN", "");
    expect((await exportRoute.GET(req("/api/settings/data/export"), undefined as never)).status).toBe(403);
    const sameOrigin = new Request("http://localhost/api/settings/data/export", { headers: { referer: "http://localhost/settings" } });
    expect((await exportRoute.GET(sameOrigin, undefined as never)).status).toBe(200);
  });

  it("downloads an export that the import accepts", async () => {
    await seedSite();
    const before = await snapshot();
    const res = await exportRoute.GET(req("/api/settings/data/export", auth), undefined as never);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="echorank-export-\d{8}-\d{4}\.ndjson\.gz"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await res.arrayBuffer());
    await wipe();

    const id = await upload(bytes);
    expect((await analyzeRoute.POST(req(`/api/settings/data/import/${id}/analyze`, { method: "POST", body: { size: bytes.length }, ...auth }), idCtx(id))).status).toBe(202);
    const ready = await waitFor(["ready", "failed"]);
    expect(ready).toMatchObject({ state: "ready", analysis: { sites: [{ match: "new", url: "https://shop.example" }] } });
    expect((await snapshot()).Site).toEqual([]);

    expect((await runRoute.POST(req(`/api/settings/data/import/${id}/run`, { method: "POST", body: {}, ...auth }), idCtx(id))).status).toBe(202);
    const done = await waitFor(["done", "failed"]);
    expect(done).toMatchObject({ state: "done", result: { totals: { failed: 0 } } });
    expect(await snapshot()).toEqual(before);
    // The uploaded file does not outlive the import.
    expect(readFileSync.bind(null, path.join(dir, "echorank-import", `${id}.ndjson.gz`))).toThrow();
  });

  it("applies the decisions sent with the run", async () => {
    const { site } = await seedSite();
    await exportToFile(file());
    await prisma.site.update({ where: { id: site.id }, data: { title: "Edited here" } });
    const bytes = readFileSync(file());
    const id = await upload(bytes, 300);
    await analyzeRoute.POST(req(`/api/settings/data/import/${id}/analyze`, { method: "POST", body: { size: bytes.length }, ...auth }), idCtx(id));
    await waitFor(["ready"]);
    const bad = await runRoute.POST(req(`/api/settings/data/import/${id}/run`, { method: "POST", body: { sites: { [site.id]: "delete" } }, ...auth }), idCtx(id));
    expect(bad.status).toBe(400);
    await runRoute.POST(req(`/api/settings/data/import/${id}/run`, { method: "POST", body: { sites: { [site.id]: "replace" } }, ...auth }), idCtx(id));
    await waitFor(["done"]);
    expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).title).toBe("Shop");
  });

  it("checks chunk order and size, and reports a bad file as failed", async () => {
    const id = await upload(Buffer.from("not a gzip file at all"), 10);
    const put = (offset: number, body: string, length = body.length) =>
      chunkRoute.PUT(new Request(`http://localhost/api/settings/data/import/${id}?offset=${offset}&length=${length}`, { method: "PUT", headers: { authorization: "Bearer test-token" }, body }), idCtx(id));
    // 22 bytes are in. The last chunk again is fine; a gap, an overlap or a short body is not.
    expect((await put(20, "ll")).status).toBe(200);
    expect((await put(30, "xx")).status).toBe(409);
    expect((await put(5, "xx")).status).toBe(409);
    expect((await put(22, "xx", 5)).status).toBe(400);
    expect((await put(22, "")).status).toBe(400);
    expect((await chunkRoute.PUT(new Request("http://localhost/api/settings/data/import/nope?offset=0&length=2", { method: "PUT", headers: { authorization: "Bearer test-token" }, body: "xx" }), idCtx("nope"))).status).toBe(404);

    const analyze = (size: number) => analyzeRoute.POST(req(`/api/settings/data/import/${id}/analyze`, { method: "POST", body: { size }, ...auth }), idCtx(id));
    expect((await analyze(99)).status).toBe(409);
    expect((await runRoute.POST(req(`/api/settings/data/import/${id}/run`, { method: "POST", body: {}, ...auth }), idCtx(id))).status).toBe(409);
    expect((await analyze(22)).status).toBe(202);
    expect(await waitFor(["ready", "failed"])).toMatchObject({ state: "failed", error: "invalid_file" });

    // A new upload replaces the failed one; cancelling removes it.
    const next = await upload(gzipSync("x"));
    expect(next).not.toBe(id);
    expect((await chunkRoute.DELETE(req(`/api/settings/data/import/${next}`, { method: "DELETE", ...auth }), idCtx(next))).status).toBe(204);
    expect(await currentJob()).toBeNull();
    expect((await chunkRoute.DELETE(req(`/api/settings/data/import/${next}`, { method: "DELETE", ...auth }), idCtx(next))).status).toBe(404);
  });
});

// Kept last: streams a file larger than one batch through the real pipeline.
describe("large files", () => {
  it("imports thousands of rows in batches", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const rows = 2500;
    async function* lines() {
      yield `${JSON.stringify({ ...header, models: { Site: 1, CrawledPage: rows } })}\n`;
      yield `${JSON.stringify({ m: "Site", r: { id: "big", url: "https://big.example", title: "Big", createdAt: now, updatedAt: now } })}\n`;
      for (let i = 0; i < rows; i++) yield `${JSON.stringify({ m: "CrawledPage", r: { id: `page-${i}`, siteId: "big", url: `https://big.example/${i}`, data: { i } } })}\n`;
      yield `${JSON.stringify({ end: true, rows: rows + 1 })}\n`;
    }
    await pipeline(Readable.from(lines()), createGzip(), createWriteStream(file()));
    const report = await runImport(file());
    expect(report.totals).toEqual({ created: rows + 1, updated: 0, kept: 0, skipped: 0, failed: 0 });
    expect(await prisma.crawledPage.count({ where: { siteId: "big" } })).toBe(rows);
    expect((await runImport(file(), { decisions: { sites: { big: "replace" }, models: {} } })).totals).toMatchObject({ updated: rows + 1, failed: 0 });
  });
});
