// Manufacturer comparison orchestration (optional feature): for each selected brand whose comparison is due
//   discover the official site (if unknown) -> index its product pages -> match our products -> compare -> findings.
// Findings are ProductDiscrepancy rows plus `accuracy.<field>` action items; only confident matches (>= 0.85 or
// confirmed by the user) raise action items and notifications.
import { createHash } from "node:crypto";
import type { BrandSource, Prisma, Product, Site } from "@prisma/client";
import { prisma } from "../db";
import type { Severity } from "../constants";
import { getBrandEngine, type BrandEngine, type EngineFinding } from "../catalog/engine";
import { syncPageFindings, type ItemChange } from "../catalog/products";
import { readCatalogSettings } from "../catalog/settings";
import { serverT } from "../i18n/request";
import { siteLocale } from "../services/sites";
import { askModel } from "../visibility-providers";
import { getCliModels } from "../services/app-settings";
import { extractJson } from "../compliance/judge";
import { COMPARE_INTERVAL_MS, syncBrands } from "./brands";
import { bestMatch, checkTextDiscrepancies, compareInci, comparePrompt, sameSize, spfOf, type Candidate, type Size, type TextDiscrepancy } from "./compare";
import { lookupOpenFacts, type OpenFactsSource } from "./openfacts";

const CONFIDENT = 0.85;
const REDISCOVER_MS = 30 * 86_400_000;
const isAccuracy = (ruleId: string | null) => !!ruleId && ruleId.startsWith("accuracy.");

export type Judge = (prompt: string) => Promise<string>;
export type LlmDomains = (brand: string, kind: string) => Promise<string[]>;

export function defaultCompareJudge(site: Site): Judge {
  const llm = readCatalogSettings(site.settings).manufacturerCompare.llm;
  return async (prompt) => (await askModel(llm.provider, prompt, llm.transport, { timeoutMs: 90_000, cliModels: await getCliModels() })).text;
}

/** Asks the configured model (with web search) for official site candidates; failures just mean no LLM candidates. */
export function defaultLlmDomains(site: Site): LlmDomains {
  const judge = defaultCompareJudge(site);
  return async (brand, kind) => {
    const answer = await judge(`What is the official website of the ${kind === "supplement" ? "food supplement" : "cosmetics"} brand "${brand}"? Prefer the brand's own Turkish site (.com.tr) if it exists, otherwise the global site. Never a shop, marketplace or pharmacy. Answer with JSON only: {"domains":["www.example.com.tr"]}`).catch(() => "");
    const parsed = extractJson(answer) as { domains?: unknown } | null;
    return Array.isArray(parsed?.domains) ? parsed!.domains.filter((d): d is string => typeof d === "string" && d.length < 200).slice(0, 3) : [];
  };
}

// ---- discovery & index ----

export async function discoverBrand(site: Site, brand: BrandSource, engine: BrandEngine, opts: { deadline?: Date | null; llmDomains?: LlmDomains | null; now?: Date } = {}) {
  const settings = readCatalogSettings(site.settings);
  const now = opts.now ?? new Date();
  await prisma.brandSource.update({ where: { id: brand.id }, data: { discoveryStatus: "searching" } });
  const gtins = (await prisma.product.findMany({ where: { siteId: site.id, brandKey: brand.brandKey, gtin: { not: null } }, select: { gtin: true }, take: 50 })).map((p) => p.gtin!);
  const kind = Object.entries((brand.kinds ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "cosmetic";
  const candidates = opts.llmDomains ? await opts.llmDomains(brand.brandName, kind).catch(() => []) : [];
  const out = await engine.discover(brand.brandName, { gtins, candidates, exclude: [new URL(site.url).hostname.replace(/^www\./, "")], deadline: opts.deadline });
  const best = out.best ?? null;
  const status = best && best.score >= settings.manufacturerCompare.autoAcceptDomainScore ? "found" : best && best.score >= 0.3 ? "needs_review" : "not_found";
  return prisma.brandSource.update({
    where: { id: brand.id },
    data: {
      discoveryStatus: status,
      officialDomain: status === "found" ? (best!.finalUrl ?? best!.domain) : null,
      domainConfidence: best?.score ?? null,
      candidates: out.candidates.slice(0, 8) as unknown as Prisma.InputJsonValue,
      lastDiscoveredAt: now,
    },
  });
}

export async function indexBrand(brand: BrandSource, engine: BrandEngine, opts: { deadline?: Date | null; maxPages?: number; now?: Date } = {}) {
  if (!brand.officialDomain) return { products: 0 };
  const out = await engine.index(brand.officialDomain, { brand: brand.brandName, maxPages: opts.maxPages ?? 300, rate: 0.5, deadline: opts.deadline });
  const seen = new Set<string>();
  for (const r of out.products) {
    seen.add(r.url);
    const data = { name: r.name ?? null, gtins: r.gtins as Prisma.InputJsonValue, sizes: r.sizes as Prisma.InputJsonValue, contentHash: r.contentHash ?? null, fetchedAt: opts.now ?? new Date(),
      data: { inci: r.inci, inciRaw: r.inciRaw ?? null, usage: r.usage ?? null, warnings: r.warnings ?? null, benefits: r.benefits ?? null, description: r.description ?? null, spf: r.spf ?? null } as Prisma.InputJsonValue };
    await prisma.brandProduct.upsert({ where: { brandSourceId_url: { brandSourceId: brand.id, url: r.url } }, create: { brandSourceId: brand.id, url: r.url, ...data }, update: data });
  }
  // A complete index replaces the old one; a partial one (deadline) only adds.
  if (!out.stoppedReason && out.products.length) await prisma.brandProduct.deleteMany({ where: { brandSourceId: brand.id, url: { notIn: [...seen] } } });
  await prisma.brandSource.update({ where: { id: brand.id }, data: { lastIndexedAt: opts.now ?? new Date() } });
  return { products: out.products.length, stoppedReason: out.stoppedReason ?? null };
}

// ---- matching & comparison ----

type SourceData = { url: string; sourceType: "brand_site" | OpenFactsSource; name: string | null; sizes: Size[]; inci: string[]; usage: string | null; warnings: string | null; benefits: string | null; description: string | null; spf: number | null };

function str(v: unknown) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function productFields(p: Product) {
  const f = (p.fields ?? {}) as Record<string, unknown>;
  return {
    inci: Array.isArray(f.inci) ? (f.inci as string[]) : [],
    usage: str(f.usage), warnings: str(f.warnings), benefits: str(f.benefits), skinType: str(f.skinType), dosage: str(f.dosage),
    summary: str(f.summary), description: str(f.description),
  };
}

async function sourceFor(site: Site, product: Product, candidates: Candidate[], byId: Map<string, SourceData>, allowOpenFacts: boolean) {
  const size: Size | null = product.sizeValue && product.sizeUnit ? [product.sizeValue, product.sizeUnit] : null;
  const match = bestMatch({ name: product.name, brand: product.brand, gtin: product.gtin, size }, candidates);
  if (match) return { source: byId.get(match.candidate.id)!, method: match.method, confidence: match.confidence };
  if (allowOpenFacts && product.gtin) {
    const kind: OpenFactsSource = product.kind === "supplement" ? "open_food_facts" : "open_beauty_facts";
    const of = await lookupOpenFacts(kind, product.gtin);
    if (of) {
      const sizes = (of.quantity ? [...of.quantity.matchAll(/(\d+(?:[.,]\d+)?)\s*(ml|g)\b/gi)].map((m) => [Number(m[1].replace(",", ".")), m[2].toLowerCase()] as Size) : []);
      return {
        source: { url: of.url, sourceType: kind, name: of.name, sizes, inci: of.ingredientsText ? of.ingredientsText.split(/\s*,\s*/) : [], usage: null, warnings: null, benefits: null, description: null, spf: spfOf(of.name) },
        method: "gtin" as const, confidence: 0.9,
      };
    }
  }
  return null;
}

export type CompareOptions = { judge?: Judge | null; budget: { left: number }; now?: Date };

/** Compares one product with its matched source; returns the findings in action-item form. */
export async function compareProduct(site: Site, product: Product, source: SourceData, opts: CompareOptions): Promise<{ findings: EngineFinding[]; dropped: number }> {
  const t = serverT(siteLocale(site));
  const findings: EngineFinding[] = [];
  const pf = productFields(product);
  const add = (field: string, severity: Severity, title: string, evidence: string[], data: Record<string, unknown> = {}) =>
    findings.push({ ruleId: `accuracy.${field}`, severity, category: "accuracy", title, description: null, fix: t("guard.accuracy.fix"), evidence, review: false, data: { field, sourceUrl: source.url, ...data } });

  if (product.sizeValue && product.sizeUnit && source.sizes.length && !source.sizes.some((s) => sameSize(s, [product.sizeValue!, product.sizeUnit!]))) {
    const src = source.sizes.map(([v, u]) => `${v} ${u}`).join(", ");
    add("size", "critical", t("guard.accuracy.size.title", { site: `${product.sizeValue} ${product.sizeUnit}`, source: src }), [`${product.sizeValue} ${product.sizeUnit} ≠ ${src}`]);
  }
  const diff = compareInci(pf.inci, source.inci);
  if (diff && (diff.missing.length || diff.extra.length)) {
    const ev = [
      diff.missing.length ? t("guard.accuracy.inci.missing", { list: diff.missing.slice(0, 12).join(", ") }) : "",
      diff.extra.length ? t("guard.accuracy.inci.extra", { list: diff.extra.slice(0, 12).join(", ") }) : "",
      diff.spelling.length ? t("guard.accuracy.inci.spelling", { list: diff.spelling.slice(0, 8).map(([a, b]) => `${a} → ${b}`).join(", ") }) : "",
    ].filter(Boolean);
    add("inci", "critical", t("guard.accuracy.inci.title", { count: diff.missing.length + diff.extra.length }), ev, { missing: diff.missing, extra: diff.extra, spelling: diff.spelling });
  } else if (diff?.orderDiffers) {
    add("inci_order", "minor", t("guard.accuracy.inci.title", { count: 0 }), [t("guard.accuracy.inci.order")]);
  }
  const siteSpf = spfOf(`${product.name} ${pf.description ?? ""}`);
  const srcSpf = source.spf ?? spfOf(`${source.name ?? ""} ${source.description ?? ""}`);
  if (siteSpf && srcSpf && siteSpf !== srcSpf) add("spf", "critical", t("guard.accuracy.spf.title", { site: siteSpf, source: srcSpf }), [`SPF ${siteSpf} ≠ SPF ${srcSpf}`]);

  let dropped = 0;
  const siteText: Record<string, string> = Object.fromEntries(Object.entries({ usage: pf.usage, warnings: pf.warnings, benefits: pf.benefits, skin_type: pf.skinType, dosage: pf.dosage, summary: pf.summary }).filter(([, v]) => v)) as Record<string, string>;
  const sourceText: Record<string, string> = Object.fromEntries(Object.entries({ usage: source.usage, warnings: source.warnings, benefits: source.benefits, description: source.description }).filter(([, v]) => v)) as Record<string, string>;
  if (opts.judge && opts.budget.left > 0 && Object.keys(siteText).length && Object.keys(sourceText).length) {
    opts.budget.left--;
    const answer = await opts.judge(comparePrompt(siteText, sourceText, product.kind)).catch(() => null);
    if (answer) {
      const checked = checkTextDiscrepancies(extractJson(answer), Object.values(siteText).join("\n"), Object.values(sourceText).join("\n"));
      dropped = checked.dropped;
      const byField = new Map<string, TextDiscrepancy>();
      for (const d of checked.kept) if (!byField.has(d.field)) byField.set(d.field, d);
      for (const d of byField.values()) {
        add(d.field, d.severity, t("guard.accuracy.text.title", { field: t(`guard.accuracy.field.${d.field}` as never) }),
          [t("guard.accuracy.quote.site", { text: d.siteQuote }), ...(d.sourceQuote ? [t("guard.accuracy.quote.source", { text: d.sourceQuote })] : []), d.explanation].filter(Boolean),
          { explanation: d.explanation });
      }
    }
  }
  return { findings, dropped };
}

const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** Stores discrepancies for a product (one per field and source) and syncs accuracy.* items when the match is confident. */
export async function storeComparison(site: Site, product: Product, match: { id: string; status: string; confidence: number; method: string; sourceUrl: string }, findings: EngineFinding[], brandKey: string, now = new Date()) {
  const t = serverT(siteLocale(site));
  const confident = match.status === "confirmed" || (match.status !== "rejected" && match.confidence >= CONFIDENT);
  const seen = new Set<string>();
  for (const f of findings) {
    const field = String((f.data as { field?: string } | null)?.field ?? f.ruleId.slice("accuracy.".length));
    const fingerprint = fp(`${match.sourceUrl}|${field}`);
    seen.add(fingerprint);
    const data = { matchId: match.id, field, siteValue: f.evidence[0]?.slice(0, 1000) ?? null, sourceValue: f.evidence[1]?.slice(0, 1000) ?? null, severity: f.severity, evidence: { evidence: f.evidence, data: f.data } as Prisma.InputJsonValue };
    const prev = await prisma.productDiscrepancy.findUnique({ where: { productId_fingerprint: { productId: product.id, fingerprint } } });
    if (!prev) await prisma.productDiscrepancy.create({ data: { productId: product.id, fingerprint, ...data } });
    else await prisma.productDiscrepancy.update({ where: { id: prev.id }, data: { ...data, status: prev.status === "resolved" ? "open" : prev.status } });
  }
  await prisma.productDiscrepancy.updateMany({ where: { productId: product.id, matchId: match.id, status: "open", fingerprint: { notIn: [...seen] } }, data: { status: "resolved" } });
  const description = t("guard.accuracy.description", { url: match.sourceUrl, method: match.method, confidence: Math.round(match.confidence * 100) });
  const items = confident ? findings.map((f) => ({ ...f, description })) : [];
  return syncPageFindings(site.id, product.url, product.id, product.name, items, now, isAccuracy, { brandKey, sourceUrl: match.sourceUrl, matchMethod: match.method, confidence: match.confidence });
}

/** Match + compare every product of one brand (bounded by the LLM budget). */
export async function compareBrand(site: Site, brand: BrandSource, opts: CompareOptions & { allowOpenFacts: boolean; productId?: string }) {
  const now = opts.now ?? new Date();
  const brandProducts = await prisma.brandProduct.findMany({ where: { brandSourceId: brand.id } });
  const byId = new Map<string, SourceData>();
  const candidates: Candidate[] = brandProducts.map((b) => {
    const d = (b.data ?? {}) as Record<string, unknown>;
    byId.set(b.id, {
      url: b.url, sourceType: "brand_site", name: b.name, sizes: (b.sizes ?? []) as Size[], inci: Array.isArray(d.inci) ? (d.inci as string[]) : [],
      usage: str(d.usage), warnings: str(d.warnings), benefits: str(d.benefits), description: str(d.description), spf: typeof d.spf === "number" ? d.spf : null,
    });
    return { id: b.id, url: b.url, name: b.name, gtins: (b.gtins ?? []) as string[], sizes: (b.sizes ?? []) as Size[] };
  });
  const products = await prisma.product.findMany({ where: { siteId: site.id, brandKey: brand.brandKey, status: "active", compareOptOut: false, lastFetchedAt: { not: null }, ...(opts.productId ? { id: opts.productId } : {}) } });
  const stats = { products: products.length, matched: 0, confident: 0, findings: 0, droppedQuotes: 0 };
  const changes: ItemChange[] = [];
  for (const product of products) {
    const existing = await prisma.manufacturerMatch.findMany({ where: { productId: product.id } });
    const manual = existing.find((m) => m.status === "confirmed" && m.method === "manual");
    let found = manual
      ? { source: byId.get(candidates.find((c) => c.url === manual.sourceUrl)?.id ?? "") ?? null, method: "manual" as const, confidence: 1 }
      : await sourceFor(site, product, candidates, byId, opts.allowOpenFacts);
    if (found && !found.source) found = null;
    if (!found) continue;
    const src = found.source!;
    const prev = existing.find((m) => m.sourceUrl === src.url);
    if (prev?.status === "rejected") continue;
    const sourceHash = fp(JSON.stringify(src));
    const match = prev
      ? await prisma.manufacturerMatch.update({ where: { id: prev.id }, data: { method: found.method, confidence: prev.status === "confirmed" ? prev.confidence : found.confidence, sourceType: src.sourceType, fetchedAt: now } })
      : await prisma.manufacturerMatch.create({ data: { productId: product.id, sourceType: src.sourceType, sourceUrl: src.url, method: found.method, confidence: found.confidence, status: found.confidence >= 0.98 ? "confirmed" : "suggested", fetchedAt: now } });
    stats.matched++;
    if (match.status === "confirmed" || match.confidence >= CONFIDENT) stats.confident++;
    // Unchanged on both sides since the last comparison: nothing to do.
    if (prev?.comparedAt && prev.sourceHash === sourceHash && product.lastFetchedAt && product.lastFetchedAt <= prev.comparedAt) continue;
    const { findings, dropped } = await compareProduct(site, product, src, opts);
    stats.findings += findings.length;
    stats.droppedQuotes += dropped;
    await prisma.manufacturerMatch.update({ where: { id: match.id }, data: { sourceHash, comparedAt: now, extracted: { name: src.name, sizes: src.sizes, inciCount: src.inci.length } as Prisma.InputJsonValue } });
    const synced = await storeComparison(site, product, { id: match.id, status: match.status, confidence: match.confidence, method: match.method, sourceUrl: src.url }, findings, brand.brandKey, now);
    changes.push(...synced.changes);
  }
  return { stats, changes };
}

/** The manufacturer step of a monitoring window. */
export async function runManufacturer(site: Site, opts: { deadline: Date; engine?: BrandEngine | null; judge?: Judge | null; llmDomains?: LlmDomains | null; now?: Date }) {
  const settings = readCatalogSettings(site.settings);
  const now = opts.now ?? new Date();
  const out: Record<string, unknown> = { brands: await syncBrands(site.id) };
  if (!settings.manufacturerCompare.enabled || !settings.schedule.jobs.manufacturer) return { ...out, skipped: "disabled", perBrand: [] as Record<string, unknown>[], llmBudgetLeft: 0, changes: [] as ItemChange[] };
  const engine = opts.engine === undefined ? getBrandEngine() : opts.engine;
  if (!engine) return { ...out, skipped: "engine_not_configured", perBrand: [] as Record<string, unknown>[], llmBudgetLeft: 0, changes: [] as ItemChange[] };
  const judge = opts.judge === undefined ? defaultCompareJudge(site) : opts.judge;
  const llmDomains = opts.llmDomains === undefined ? defaultLlmDomains(site) : opts.llmDomains;
  const budget = { left: settings.manufacturerCompare.perWindowBudget };
  const useBrandSite = settings.manufacturerCompare.sources.includes("brand_site");
  const allowOpenFacts = settings.manufacturerCompare.sources.some((s) => s !== "brand_site");
  const due = await prisma.brandSource.findMany({ where: { siteId: site.id, selected: true, active: true, OR: [{ nextCompareAt: null }, { nextCompareAt: { lte: now } }] }, orderBy: { productCount: "desc" } });
  const changes: ItemChange[] = [];
  const perBrand: Record<string, unknown>[] = [];
  for (let brand of due) {
    if (Date.now() >= opts.deadline.getTime() - 60_000) break;
    const entry: Record<string, unknown> = { brand: brand.brandKey };
    try {
      if (useBrandSite && brand.discoveryStatus !== "overridden" && (!brand.officialDomain || !brand.lastDiscoveredAt || now.getTime() - brand.lastDiscoveredAt.getTime() > REDISCOVER_MS)) {
        brand = await discoverBrand(site, brand, engine, { deadline: opts.deadline, llmDomains, now });
        entry.discovery = brand.discoveryStatus;
      }
      if (useBrandSite && brand.officialDomain && (!brand.lastIndexedAt || now.getTime() - brand.lastIndexedAt.getTime() >= Math.max(COMPARE_INTERVAL_MS[brand.compareEvery as keyof typeof COMPARE_INTERVAL_MS] ?? 0, 86_400_000))) {
        entry.index = await indexBrand(brand, engine, { deadline: opts.deadline, now });
      }
      const result = await compareBrand(site, brand, { judge, budget, now, allowOpenFacts });
      entry.compare = result.stats;
      changes.push(...result.changes);
      const interval = COMPARE_INTERVAL_MS[brand.compareEvery as keyof typeof COMPARE_INTERVAL_MS] ?? COMPARE_INTERVAL_MS.weekly;
      await prisma.brandSource.update({ where: { id: brand.id }, data: { lastComparedAt: now, nextCompareAt: interval ? new Date(now.getTime() + interval) : null } });
    } catch (err) {
      entry.error = err instanceof Error ? err.message.slice(0, 200) : "error";
    }
    perBrand.push(entry);
  }
  return { ...out, skipped: null as string | null, perBrand, llmBudgetLeft: budget.left, changes };
}
