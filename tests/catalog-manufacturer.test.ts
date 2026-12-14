import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { applyFetchOutput } from "@/lib/catalog/products";
import { DEFAULT_CATALOG_SETTINGS, mergeCatalogSettings, type CatalogSettingsPatch } from "@/lib/catalog/settings";
import type { BrandEngine, EngineProduct } from "@/lib/catalog/engine";
import { bestMatch, checkTextDiscrepancies, compareInci, nameSimilarity, spfOf } from "@/lib/manufacturer/compare";
import { listBrands, syncBrands, updateBrand, updateMatch } from "@/lib/manufacturer/brands";
import { runManufacturer } from "@/lib/manufacturer/run";
import { resetDb } from "./helpers";

const SITE = "https://shop.example.com";
const P = `${SITE}/lumvera-kopuren-temizleyici-473-ml`;
const SITE_INCI = ["AOUAMATER", "COCAMIDOPROPYL HYDROXYSULTAINE", "GLYCERIN", "SODIUM LAUROYL SARCOSINATE", "NIACINAMIDE", "PARFUM"];
const BRAND_INCI = ["AQUA / WATER", "COCAMIDOPROPYL HYDROXYSULTAINE", "GLYCERIN", "SODIUM LAUROYL SARCOSINATE", "NIACINAMIDE", "CERAMIDE NP"];

function product(over: Partial<EngineProduct> = {}): EngineProduct {
  return {
    url: P, finalUrl: P, statusCode: 200, error: null, fetchedAt: null, isProduct: true, kind: "cosmetic",
    name: "LumVera Normal ve Yağlı Ciltler İçin Köpüren Temizleyici 473 ml", brand: "Lumvera", brandKey: "lumvera", gtin: "8690000001019", sku: null,
    sizeValue: 473, sizeUnit: "ml", contentHash: "h1", score: 90, findings: [],
    fields: { inci: SITE_INCI, usage: "Islak cilde uygulayın, köpürtün ve durulayın. Akneyi tamamen tedavi eder.", benefits: "Cildi temizler.", description: "x", meta: {} },
    ...over,
  } as EngineProduct;
}

async function makeSite(patch: CatalogSettingsPatch = {}) {
  const catalog = mergeCatalogSettings(DEFAULT_CATALOG_SETTINGS, { enabled: true, manufacturerCompare: { enabled: true, sources: ["brand_site"] }, ...patch });
  return prisma.site.create({ data: { url: SITE, title: "Example Shop", settings: { locale: "tr", catalog } } });
}

function fakeEngine(over: Partial<{ score: number; gtins: string[]; sizes: [number, string][] }> = {}) {
  const calls = { discover: 0, index: 0 };
  const engine: BrandEngine = {
    discover: async () => {
      calls.discover++;
      const best = { domain: "https://www.lumvera.example/", source: "heuristic", finalUrl: "https://www.lumvera.example/", reachable: true, score: over.score ?? 0.85, signals: { gs1PrefixOverlap: true } };
      return { brand: "LumVera", candidates: [best], best };
    },
    index: async () => {
      calls.index++;
      return { stats: {}, stoppedReason: null, products: [{
        url: "https://www.lumvera.example/cilt-bakimi/kopuren-temizleyici", name: "Köpüren Temizleyici", brand: "LumVera", gtins: over.gtins ?? ["8690000001019"],
        sizes: over.sizes ?? [[236, "ml"], [473, "ml"]], inci: BRAND_INCI, inciRaw: null, usage: "Islak cilde uygulayın, köpürtün ve durulayın.", warnings: "Göz ile temasından kaçının.",
        benefits: "Cildi temizler.", description: "Normal ve yağlı ciltler için temizleyici.", spf: null, contentHash: "b1",
      }] };
    },
  };
  return { engine, calls };
}

const judgeFinding = async () => JSON.stringify({ discrepancies: [
  { field: "claim", severity: "major", explanation: "Üretici tedavi iddiasında bulunmuyor.", siteQuote: "Akneyi tamamen tedavi eder.", sourceQuote: "" },
  { field: "warnings", severity: "critical", explanation: "Uydurma.", siteQuote: "bu cümle sayfada yok", sourceQuote: "" },
] });

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

describe("comparison logic", () => {
  it("matches by GTIN first, then by family + size, and rejects other sizes", () => {
    const cands = [
      { id: "a", url: "u1", name: "Köpüren Temizleyici", gtins: ["111"], sizes: [[236, "ml"], [473, "ml"]] as [number, string][] },
      { id: "b", url: "u2", name: "Nemlendirici Losyon", gtins: [], sizes: [] as [number, string][] },
    ];
    expect(bestMatch({ name: "x", brand: "LumVera", gtin: "111", size: null }, cands)).toMatchObject({ method: "gtin", confidence: 0.98 });
    const fam = bestMatch({ name: "LumVera Köpüren Temizleyici 473 ml", brand: "LumVera", gtin: "999", size: [473, "ml"] }, cands);
    expect(fam).toMatchObject({ method: "family_size", candidate: { id: "a" } });
    expect(fam!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(bestMatch({ name: "LumVera Köpüren Temizleyici 88 ml", brand: "LumVera", gtin: null, size: [88, "ml"] }, cands)).toBeNull();
    expect(nameSimilarity("LumVera Nemlendirici Losyon 236 ml", "Köpüren Temizleyici", "LumVera")).toBeLessThan(0.5);
  });

  it("separates spelling differences from missing / extra ingredients", () => {
    const d = compareInci(SITE_INCI, BRAND_INCI)!;
    expect(d.missing).toEqual(["CERAMIDE NP"]);
    expect(d.extra).toEqual(["PARFUM"]);
    expect(d.spelling).toEqual([["AOUAMATER", "AQUA/WATER"]]);
    expect(compareInci(["AQUA", "GLYCERIN"], ["AQUA/WATER", "GLYCERIN"])).toMatchObject({ missing: [], extra: [] });
    expect(compareInci([], BRAND_INCI)).toBeNull();
    expect(spfOf("Anthelios SPF 50+ Güneş Kremi")).toBe(50);
  });

  it("keeps only LLM discrepancies whose quotes really occur in the texts", () => {
    const { kept, dropped } = checkTextDiscrepancies({ discrepancies: [
      { field: "claim", severity: "major", explanation: "e", siteQuote: "akneyi tamamen TEDAVI eder", sourceQuote: "" },
      { field: "usage", severity: "minor", explanation: "e", siteQuote: "olmayan metin", sourceQuote: "" },
      { field: "warnings", severity: "critical", explanation: "e", siteQuote: "Akneyi", sourceQuote: "üreticide de olmayan" },
    ] }, "Akneyi tamamen tedavi eder.", "Göz ile temasından kaçının.");
    expect(kept.map((k) => k.field)).toEqual(["claim"]);
    expect(dropped).toBe(2);
    expect(checkTextDiscrepancies("garbage", "a", "b")).toEqual({ kept: [], dropped: 0 });
  });
});

describe("manufacturer flow", () => {
  it("lists brands from products (spellings merged) and only compares selected brands", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, { rulesVersion: "t", stats: {}, stoppedReason: null, remaining: [], products: [product(), product({ url: `${SITE}/b`, brand: "LumVera", gtin: "8690000001026" })] }, { rotationDays: 7 });
    expect(await syncBrands(site.id)).toMatchObject({ brands: 1, created: 1 });
    const { items } = await listBrands(site.id, { limit: 50 });
    expect(items[0]).toMatchObject({ brandKey: "lumvera", productCount: 2, selected: false, discoveryStatus: "pending" });
    expect(items[0].aliases).toEqual(expect.arrayContaining(["Lumvera", "LumVera"]));
    const { engine, calls } = fakeEngine();
    const r = await runManufacturer(site, { deadline: new Date(Date.now() + 3_600_000), engine, judge: judgeFinding, llmDomains: null });
    expect(calls.discover).toBe(0);
    expect(r.perBrand).toEqual([]);
  });

  it("discovers the site, indexes it, matches by GTIN and raises accuracy findings with verified quotes", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, { rulesVersion: "t", stats: {}, stoppedReason: null, remaining: [], products: [product()] }, { rotationDays: 7 });
    await syncBrands(site.id);
    await updateBrand(site.id, "lumvera", { selected: true, compareEvery: "weekly" });
    const { engine, calls } = fakeEngine();
    const r = await runManufacturer(site, { deadline: new Date(Date.now() + 3_600_000), engine, judge: judgeFinding, llmDomains: async () => ["lumvera.example"] });
    expect(calls).toEqual({ discover: 1, index: 1 });
    expect(r.perBrand[0]).toMatchObject({ brand: "lumvera", discovery: "found", compare: { matched: 1, confident: 1, droppedQuotes: 1 } });
    const brand = await prisma.brandSource.findFirstOrThrow();
    expect(brand).toMatchObject({ officialDomain: "https://www.lumvera.example/", discoveryStatus: "found" });
    expect(brand.nextCompareAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    const items = await prisma.actionItem.findMany({ where: { ruleId: { startsWith: "accuracy." } }, orderBy: { ruleId: "asc" } });
    expect(items.map((i) => i.ruleId)).toEqual(["accuracy.claim", "accuracy.inci"]);
    expect(items[1]).toMatchObject({ category: "accuracy", impact: "high", status: "open" });
    expect(JSON.stringify(items[1].details)).toContain("CERAMIDE NP");
    expect(items[1].details).toMatchObject({ source: "catalog", brandKey: "lumvera", sourceUrl: "https://www.lumvera.example/cilt-bakimi/kopuren-temizleyici", matchMethod: "gtin" });
    expect(r.changes).toHaveLength(2);
    expect(await prisma.productDiscrepancy.count()).toBe(2);

    // Rejecting the match dismisses its items; the match is not used again.
    const match = await prisma.manufacturerMatch.findFirstOrThrow();
    await updateMatch(site.id, match.productId, match.id, { status: "rejected" });
    expect(await prisma.actionItem.count({ where: { ruleId: { startsWith: "accuracy." }, status: "dismissed" } })).toBe(2);
  });

  it("asks for review instead of using an uncertain domain, and never notifies weak matches", async () => {
    const site = await makeSite();
    await applyFetchOutput(site.id, { rulesVersion: "t", stats: {}, stoppedReason: null, remaining: [], products: [product({ gtin: "8690000009990" })] }, { rotationDays: 7 });
    await syncBrands(site.id);
    await updateBrand(site.id, "lumvera", { selected: true });
    const weak = fakeEngine({ score: 0.5 });
    await runManufacturer(site, { deadline: new Date(Date.now() + 3_600_000), engine: weak.engine, judge: null, llmDomains: null });
    expect((await prisma.brandSource.findFirstOrThrow()).discoveryStatus).toBe("needs_review");
    expect(weak.calls.index).toBe(0);

    // The user sets the site; the product matches only by family name without size info -> suggestion, no items.
    await updateBrand(site.id, "lumvera", { officialDomain: "www.lumvera.example" });
    const nosize = fakeEngine({ gtins: [], sizes: [] });
    await runManufacturer(site, { deadline: new Date(Date.now() + 3_600_000), engine: nosize.engine, judge: null, llmDomains: null });
    expect(nosize.calls.discover).toBe(0);
    const match = await prisma.manufacturerMatch.findFirstOrThrow();
    expect(match).toMatchObject({ method: "family_size", status: "suggested" });
    expect(match.confidence).toBeLessThan(0.85);
    expect(await prisma.productDiscrepancy.count()).toBeGreaterThan(0);
    expect(await prisma.actionItem.count({ where: { ruleId: { startsWith: "accuracy." } } })).toBe(0);

    // Confirming the match turns the stored differences into action items on the next comparison.
    await updateMatch(site.id, match.productId, match.id, { status: "confirmed" });
    await runManufacturer(site, { deadline: new Date(Date.now() + 3_600_000), engine: nosize.engine, judge: null, llmDomains: null });
    expect(await prisma.actionItem.count({ where: { ruleId: "accuracy.inci" } })).toBe(1);
  });
});
