import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { applyFetchOutput, applySitemap, dueProducts } from "@/lib/catalog/products";
import { catalogGroups, metaTemplate, runCatalogRules } from "@/lib/catalog/catalog-rules";
import { setProductsEngine, type EngineProduct, type FetchOutput, type ProductsEngine } from "@/lib/catalog/engine";
import { DEFAULT_CATALOG_SETTINGS, mergeCatalogSettings, type CatalogSettingsPatch } from "@/lib/catalog/settings";
import { applyAuditResult, auditResultSchema } from "@/lib/services/audit-results";
import { deliverPending, notifyItemChanges, runDigests, setChannelSenders } from "@/lib/notifications";
import { clearTaskContextCache, setCapabilitiesSource, setTaskProviderFactory, syncTasks } from "@/lib/tasks/sync";
import { mergeDescription, uuidV5, type NewTask, type ProjectLayout, type RemoteTask, type TaskPatch, type TaskProvider, type TaskRef } from "@/lib/tasks/types";
import { createRechecker, monitorTick, runSequence } from "@/lib/monitor/runner";
import { sealIntegrations } from "@/lib/secrets";
import { resetDb } from "./helpers";

const SITE = "https://shop.example.com";
const P1 = `${SITE}/lumvera-temizleyici-473-ml`;
const P2 = `${SITE}/velnia-bariyer-kremi-40-ml`;

function product(url: string, over: Partial<EngineProduct> = {}): EngineProduct {
  return {
    url, finalUrl: url, statusCode: 200, error: null, fetchedAt: new Date().toISOString(), isProduct: true, kind: "cosmetic",
    name: "LumVera Köpüren Temizleyici 473 ml", brand: "LumVera", brandKey: "lumvera", gtin: "8690000001019", sku: "8690000001019",
    sizeValue: 473, sizeUnit: "ml", fields: { meta: { title: "Title " + url, description: null }, description: "" }, contentHash: "h-" + url, score: 80,
    findings: [], ...over,
  } as EngineProduct;
}
const finding = (ruleId: string, severity: "critical" | "major" | "minor" = "critical", evidence = ["AOUAMATER"]) => ({
  ruleId, severity, category: "product", title: `Finding ${ruleId}`, description: "d", fix: "fix it", evidence, review: false, data: null,
});
const output = (products: EngineProduct[], over: Partial<FetchOutput> = {}): FetchOutput => ({ rulesVersion: "t1", stats: { avgRps: 1.5 }, stoppedReason: null, remaining: [], products, ...over });

async function makeSite(patch: CatalogSettingsPatch = {}, integrations: Record<string, string> = {}) {
  const catalog = mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { enabled: true, ...patch });
  return prisma.site.create({ data: { url: SITE, title: "Shop", settings: { locale: "tr", catalog }, integrations: sealIntegrations(integrations) } });
}

beforeEach(async () => {
  await resetDb();
  setChannelSenders(null);
  setTaskProviderFactory(null);
  setCapabilitiesSource(null);
  clearTaskContextCache();
});
afterEach(() => setProductsEngine(undefined));
afterAll(() => prisma.$disconnect());

describe("product catalog", () => {
  it("syncs the sitemap: queues new URLs, ignores other hosts, marks missing ones removed", async () => {
    const site = await makeSite();
    const r1 = await applySitemap(site.id, [{ loc: P1 }, { loc: P2, lastmod: "2026-11-01" }, { loc: "https://evil.example.net/x" }]);
    expect(r1).toEqual({ total: 2, added: 2, removed: 0 });
    expect((await dueProducts(site.id, 10)).map((p) => p.url).sort()).toEqual([P1, P2].sort());
    const r2 = await applySitemap(site.id, [{ loc: P1 }]);
    expect(r2.removed).toBe(1);
    expect((await prisma.product.findFirstOrThrow({ where: { url: P2 } })).status).toBe("removed");
    // An empty sitemap never wipes the catalog.
    expect((await applySitemap(site.id, [])).removed).toBe(0);
  });

  it("turns findings into action items, resolves fixed ones, keeps dismissed ones dismissed", async () => {
    const site = await makeSite();
    const first = await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.inci_spelling"), finding("compliance.medical_claim", "major")] })]), { rotationDays: 7 });
    expect(first.stats).toMatchObject({ checked: 1, created: 2 });
    const items = await prisma.actionItem.findMany({ where: { siteId: site.id }, orderBy: { ruleId: "asc" } });
    expect(items.map((i) => [i.ruleId, i.category, i.impact, i.status])).toEqual([
      ["compliance.medical_claim", "compliance", "medium", "open"],
      ["product.inci_spelling", "product", "high", "open"],
    ]);
    expect(items[1].details).toMatchObject({ source: "catalog", severity: "critical", evidence: ["AOUAMATER"], fix: "fix it", affected_urls: [P1] });

    await prisma.actionItem.update({ where: { id: items[0].id }, data: { status: "dismissed" } });
    const second = await applyFetchOutput(site.id, output([product(P1, { contentHash: "h2", findings: [finding("compliance.medical_claim", "major")] })]), { rotationDays: 7 });
    expect(second.stats).toMatchObject({ resolved: 1, created: 0, changed: 1 });
    expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: items[1].id } })).status).toBe("resolved");
    expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: items[0].id } })).status).toBe("dismissed");

    const third = await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.inci_spelling")] })]), { rotationDays: 7 });
    expect(third.changes.map((c) => c.change)).toEqual(["reopened"]);
  });

  it("keeps previous findings on network errors and resolves items of non-product pages", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.inci_spelling")] })]), { rotationDays: 7 });
    await applyFetchOutput(site.id, output([product(P1, { statusCode: null, error: "timeout", findings: [] })]), { rotationDays: 7 });
    const p = await prisma.product.findFirstOrThrow({ where: { url: P1 } });
    expect(p.status).toBe("unreachable");
    expect(await prisma.actionItem.count({ where: { status: "open" } })).toBe(1);
    await applyFetchOutput(site.id, output([product(P1, { isProduct: false })]), { rotationDays: 7 });
    expect(await prisma.actionItem.count({ where: { status: "open" } })).toBe(0);
  });

  it("GEO audits never resolve catalog items", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.inci_spelling")] })]), { rotationDays: 7 });
    const audit = await prisma.geoAudit.create({ data: { siteId: site.id, status: "running" } });
    await applyAuditResult(site.id, audit.id, auditResultSchema.parse({ audit: { geoScore: 50, seoScore: 50, eeatScore: 50, metrics: {} }, actionItems: [{ title: "Robots", category: "crawler", impact: "high", ruleId: "robots.x" }] }));
    expect((await prisma.actionItem.findFirstOrThrow({ where: { ruleId: "product.inci_spelling" } })).status).toBe("open");
  });
});

describe("catalog-wide rules", () => {
  const row = (i: number, over: Record<string, unknown> = {}) => ({
    url: `${SITE}/p${i}`, name: `Ürün ${i} 50 ml`, brand: "LumVera", brandKey: "lumvera", metaTitle: `Ürün ${i}`, descriptionHash: null,
    metaDescription: `Ürün ${i} 50 ml ve tüm LumVera çeşitleri ve tüm seçkin dermokozmetik markalar uygun fiyatlarla burada.`, ...over,
  });

  it("detects templated meta descriptions, duplicate titles, brand spellings and copied descriptions", () => {
    expect(metaTemplate("Ürün 1 50 ml ve tüm LumVera çeşitleri", "Ürün 1 50 ml", "LumVera")).toBe(metaTemplate("Ürün 2 75 ml ve tüm Aquelle çeşitleri", "Ürün 2 75 ml", "Aquelle"));
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => row(i)),
      row(10, { metaTitle: "Ürün 1", brand: "Lumvera", descriptionHash: "abc" }),
      row(11, { descriptionHash: "abc", metaDescription: "Kendine özgü, uzun ve ürüne özel yazılmış bir açıklama metni burada yer alıyor." }),
    ];
    const groups = catalogGroups(rows);
    const byRule = (id: string) => groups.filter((g) => g.ruleId === id);
    expect(byRule("catalog.meta_template")[0].urls).toHaveLength(7);
    expect(byRule("catalog.title_duplicate")[0].urls).toEqual([`${SITE}/p1`, `${SITE}/p10`]);
    expect(byRule("catalog.brand_inconsistent")[0]).toMatchObject({ groupKey: "lumvera", params: { suggested: "LumVera", count: 2 } });
    expect(byRule("catalog.duplicate_description")[0].urls).toHaveLength(2);
  });

  it("syncs group items and resolves groups that disappeared", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, output([product(P1, { brand: "Lumvera" }), product(P2, { brand: "LumVera" })]), { rotationDays: 7 });
    const first = await runCatalogRules(site.id, "tr");
    expect(first.changes).toHaveLength(1);
    expect(first.changes[0].item.title).toContain("farklı şekilde yazılmış");
    await applyFetchOutput(site.id, output([product(P1, { brand: "LumVera", contentHash: "x" })]), { rotationDays: 7 });
    expect((await runCatalogRules(site.id, "tr")).resolved).toBe(1);
  });
});

describe("notifications", () => {
  it("instant critical findings are held during quiet hours, merged and sent once", async () => {
    const site = await makeSite();
    const sent: { title: string; body: string }[] = [];
    setChannelSenders({ nextcloud_talk: async (_s, _c, m) => { sent.push(m); return { channel: "nextcloud_talk", status: "sent", detail: "ok", at: "" }; } });
    const night = new Date("2026-11-26T23:10:00Z"); // 02:10 Istanbul
    const products = [1, 2, 3, 4, 5].map((i) => product(`${SITE}/p${i}`, { findings: [finding("product.gtin_checksum")] }));
    const { changes } = await applyFetchOutput(site.id, output(products), { rotationDays: 7, now: night });
    expect(await notifyItemChanges(site, changes, night)).toBe(5);
    // Muted: the same findings again do not notify.
    expect(await notifyItemChanges(site, changes, night)).toBe(0);
    expect((await deliverPending(site, night)).delivered).toBe(0);
    const morning = new Date("2026-11-27T05:31:00Z"); // 08:31
    expect((await deliverPending(site, morning)).delivered).toBe(5);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toContain("5 yeni sorun");
    expect((await deliverPending(site, morning)).delivered).toBe(0);
  });

  it("daily digest lists new major items once a day", async () => {
    const site = await makeSite({ notify: { channels: ["in_app"] } });
    const t0 = new Date("2026-11-26T05:00:00Z");
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.thin_content", "major")] })]), { rotationDays: 7, now: t0 });
    await prisma.actionItem.updateMany({ data: { createdAt: t0 } });
    const at = new Date("2026-11-26T06:05:00Z"); // 09:05
    expect(await runDigests(site, at)).toHaveLength(1);
    expect(await runDigests(site, new Date("2026-11-26T07:00:00Z"))).toHaveLength(0);
    const n = await prisma.notification.findFirstOrThrow({ where: { kind: "digest" } });
    expect(n.body).toContain(P1);
  });
});

class FakeProvider implements TaskProvider {
  readonly id = "workhub" as const;
  tasks = new Map<number, RemoteTask & { description: string; priority?: string }>();
  comments: { id: number; message: string }[] = [];
  creates: NewTask[] = [];
  next = 100;
  layout: ProjectLayout = { projectId: 7, stacks: { todo: 1, doing: 2, verifying: 3, done: 4 }, url: "http://nc/project/7" };
  async ensureProject() { return this.layout; }
  async createTask(_l: ProjectLayout, t: NewTask) {
    this.creates.push(t);
    const task = { id: this.next++, stackId: 1, title: t.title, done: false, archived: false, lastModified: null, url: `http://nc/t/${this.next}`, dueDate: t.dueDate, description: t.description, priority: t.priority };
    this.tasks.set(task.id, task);
    return task;
  }
  async getDescription(_l: ProjectLayout, r: TaskRef) { return this.tasks.get(r.id)!.description; }
  async updateTask(_l: ProjectLayout, r: TaskRef, p: TaskPatch) { Object.assign(this.tasks.get(r.id)!, p); }
  async moveTask(_l: ProjectLayout, r: TaskRef, stackId: number) { this.tasks.get(r.id)!.stackId = stackId; }
  async comment(r: TaskRef, message: string) { this.comments.push({ id: r.id, message }); }
  async listTasks() { return [...this.tasks.values()]; }
}

const caps = { version: "35.0.2", workhub: { version: "0.6.4", apiVersion: "1", taskBackend: "deck", deckSupported: true, modules: { projects: true } }, deck: { version: "1.19.2", apiVersions: ["1.1"] }, talk: null, adminNotifications: true };

describe("Nextcloud task loop", () => {
  async function setup() {
    const site = await makeSite({ tasks: { enabled: true }, nextcloud: { url: "http://localhost:18081", user: "admin" } }, { nextcloudAppPassword: "app-password-123" });
    const fake = new FakeProvider();
    setTaskProviderFactory(() => fake);
    setCapabilitiesSource(async () => caps);
    return { site, fake };
  }

  it("creates unassigned tasks for major+ items with priority and due date, idempotently", async () => {
    const { site, fake } = await setup();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.gtin_checksum", "critical"), finding("product.image_alt", "minor")] })]), { rotationDays: 7 });
    const now = new Date("2026-11-26T10:00:00Z");
    const r = await syncTasks(site, async () => ({ ok: true, stillPresent: true }), now);
    expect(r?.pushed.created).toBe(1);
    expect(fake.creates[0]).toMatchObject({ priority: "urgent", dueDate: "2026-11-28" });
    expect(fake.creates[0].description).toContain("<!-- echorank:start -->");
    expect(fake.creates[0].description).toContain("AOUAMATER");
    expect(fake.creates[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).settings).toMatchObject({ catalog: { tasks: { projectId: 7 } } });
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }), now);
    expect(fake.creates).toHaveLength(1);
  });

  it("done -> verifying -> fixed closes the task; not fixed reopens it with a comment and a notification", async () => {
    const { site, fake } = await setup();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.gtin_checksum")] }), product(P2, { findings: [finding("product.gtin_checksum")] })]), { rotationDays: 7 });
    const t0 = new Date("2026-11-26T10:00:00Z");
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }), t0);
    const [a, b] = [...fake.tasks.values()];
    a.done = true;
    b.stackId = fake.layout.stacks.doing;
    clearTaskContextCache();
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }), new Date(t0.getTime() + 60_000));
    const links = await prisma.taskLink.findMany({ include: { actionItem: true } });
    const la = links.find((l) => l.taskId === a.id)!;
    const lb = links.find((l) => l.taskId === b.id)!;
    expect(la.actionItem.status).toBe("verifying");
    expect(a.stackId).toBe(fake.layout.stacks.verifying);
    expect(lb.actionItem.status).toBe("in_progress");

    // Verification after the delay: still present -> reopened.
    await syncTasks(site, async () => ({ ok: true, stillPresent: true, evidence: ["still AOUAMATER"] }), new Date(t0.getTime() + 4 * 60_000));
    expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: la.actionItemId } })).status).toBe("open");
    expect(a.stackId).toBe(fake.layout.stacks.todo);
    expect(fake.comments.at(-1)?.message).toContain("hâlâ geçerli");
    expect(await prisma.notification.count({ where: { kind: "verification_failed" } })).toBe(1);

    // Marked done again, now fixed -> resolved + done + ✅.
    a.done = true;
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }), new Date(t0.getTime() + 10 * 60_000));
    await syncTasks(site, async () => ({ ok: true, stillPresent: false }), new Date(t0.getTime() + 15 * 60_000));
    expect((await prisma.actionItem.findUniqueOrThrow({ where: { id: la.actionItemId } })).status).toBe("resolved");
    expect(a).toMatchObject({ done: true, stackId: fake.layout.stacks.done });
    expect(fake.comments.at(-1)?.message).toContain("✅");
  });

  it("closes tasks of items resolved by a regular check and archives dismissed ones", async () => {
    const { site, fake } = await setup();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.gtin_checksum")] }), product(P2, { findings: [finding("product.gtin_checksum")] })]), { rotationDays: 7 });
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }));
    await applyFetchOutput(site.id, output([product(P1, { contentHash: "fixed", findings: [] })]), { rotationDays: 7 });
    await prisma.actionItem.updateMany({ where: { targetUrl: P2 }, data: { status: "dismissed" } });
    await syncTasks(site, async () => ({ ok: true, stillPresent: true }));
    const tasks = [...fake.tasks.values()];
    expect(tasks.find((t) => t.title && t.done)).toBeTruthy();
    expect(tasks.find((t) => t.archived)).toBeTruthy();
  });

  it("is off without credentials or when disabled", async () => {
    const site = await makeSite({ tasks: { enabled: true } });
    expect(await syncTasks(site, async () => ({ ok: true, stillPresent: true }))).toBeNull();
  });
});

describe("task helpers", () => {
  it("keeps user notes outside the marked block and builds stable UUIDv5 keys", () => {
    const first = mergeDescription("", "A");
    const edited = `${first}\n\nmy note`;
    expect(mergeDescription(edited, "B")).toBe(`<!-- echorank:start -->\nB\n<!-- echorank:end -->\n\nmy note`);
    expect(uuidV5("x")).toBe(uuidV5("x"));
    expect(uuidV5("x")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("monitor runner", () => {
  function fakeEngine(findings: Record<string, ReturnType<typeof finding>[]> = {}, over: Partial<FetchOutput> = {}) {
    const calls: string[][] = [];
    const engine: ProductsEngine = {
      sitemap: async () => ({ notModified: false, etag: "e1", lastModified: null, urls: [{ loc: P1 }, { loc: P2 }] }),
      fetch: async (urls) => {
        calls.push(urls);
        return output(urls.map((u) => product(u, { findings: findings[u] ?? [] })), over);
      },
    };
    return { engine, calls };
  }

  it("runs discovery + product checks + catalog rules once per window occurrence", async () => {
    const site = await makeSite({ notify: { channels: ["in_app"] } });
    const { engine, calls } = fakeEngine({ [P1]: [finding("product.gtin_checksum")] });
    const inWindow = new Date("2026-11-26T23:05:00Z"); // 02:05 Istanbul
    const r1 = await monitorTick({ now: inWindow, engine, wait: true });
    expect(r1[0].started).toMatch(/^nightly@/);
    expect(calls).toHaveLength(1);
    expect(await prisma.product.count({ where: { lastFetchedAt: { not: null } } })).toBe(2);
    expect(await prisma.notification.count({ where: { kind: "finding" } })).toBe(1);
    expect((await prisma.catalogState.findUniqueOrThrow({ where: { siteId: site.id } })).lastRps).toBe(1.5);
    // Same window again: nothing new starts. Outside the window: nothing heavy.
    expect((await monitorTick({ now: new Date("2026-11-26T23:20:00Z"), engine, wait: true }))[0].started).toBeUndefined();
    expect((await monitorTick({ now: new Date("2026-11-26T12:00:00Z"), engine, wait: true }))[0].started).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("stops at the deadline and leaves the rest for the next window", async () => {
    const site = await makeSite();
    const { engine } = fakeEngine({}, { stoppedReason: "deadline" });
    const r = await runSequence(site, { deadline: new Date(Date.now() + 3_600_000), engine });
    expect(r?.status).toBe("window_closed");
  });

  it("the re-checker reports whether the item's rule still fires", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, output([product(P1, { findings: [finding("product.gtin_checksum")] })]), { rotationDays: 7 });
    const item = await prisma.actionItem.findFirstOrThrow();
    const still = createRechecker(fakeEngine({ [P1]: [finding("product.gtin_checksum", "critical", ["new"])] }).engine);
    expect(await still(site, item)).toEqual({ ok: true, stillPresent: true, evidence: ["new"] });
    const fixed = createRechecker(fakeEngine({}).engine);
    expect(await fixed(site, item)).toEqual({ ok: true, stillPresent: false, evidence: undefined });
    expect(await createRechecker(null)(site, item)).toEqual({ ok: false, reason: "engine_not_configured" });
  });
});

describe("template-level rules", () => {
  it("roll up into one catalog item instead of one item per product", async () => {
    const site = await makeSite();
    const products = [1, 2, 3].map((i) => product(`${SITE}/t${i}`, { findings: [finding("product.og_image_small", "minor", ["300x300"]), ...(i === 1 ? [finding("product.gtin_checksum")] : [])] }));
    await applyFetchOutput(site.id, output(products), { rotationDays: 7 });
    expect(await prisma.actionItem.count({ where: { ruleId: "product.og_image_small" } })).toBe(0);
    expect(await prisma.actionItem.count({ where: { ruleId: "product.gtin_checksum" } })).toBe(1);
    expect((await prisma.product.findFirstOrThrow({ where: { url: `${SITE}/t1` } })).ruleIds).toBe("|product.og_image_small|product.gtin_checksum|");
    await runCatalogRules(site.id, "tr");
    const item = await prisma.actionItem.findFirstOrThrow({ where: { ruleId: "catalog.template" } });
    expect(item.title).toContain("3 ürün sayfasında tema sorunu");
    expect(item.details).toMatchObject({ groupKey: "product.og_image_small", affected_count: 3, fix: "fix it" });
  });
});
