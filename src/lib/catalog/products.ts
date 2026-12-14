// Product catalog persistence: sitemap sync, rotation queue, and turning geo-products results into Product rows and
// ActionItems. Findings of one product page own the (ruleId, targetUrl=product URL) action items in the per-page
// namespaces; catalog-wide items (catalog.*) and manufacturer differences (accuracy.*) are owned elsewhere.
import { createHash } from "node:crypto";
import type { ActionItem, Prisma } from "@prisma/client";
import { prisma } from "../db";
import type { Severity } from "../constants";
import type { EngineFinding, EngineProduct, FetchOutput } from "./engine";

/** Per-page namespaces written by applyProductResult. */
const PAGE_RULE_PREFIXES = ["product.", "compliance.", "supplement."];
export const isPageRule = (ruleId: string | null) => !!ruleId && PAGE_RULE_PREFIXES.some((p) => ruleId.startsWith(p));

const OPEN_STATUSES = ["open", "in_progress", "verifying"];
/**
 * Template-level rules: they come from the shop theme, fire on (almost) every product and are fixed once. They stay in
 * each product's findings and score but become one catalog item (catalog.template, see catalog-rules.ts) instead of one
 * action item per product.
 */
export const TEMPLATE_RULES = ["product.og_image_small", "product.size_not_structured", "product.ingredients_not_structured", "product.description_bloat"] as const;
const isTemplateRule = (ruleId: string) => (TEMPLATE_RULES as readonly string[]).includes(ruleId);
const DAY = 86_400_000;

export const SEVERITY_IMPACT: Record<Severity, "high" | "medium" | "low"> = { critical: "high", major: "medium", minor: "low" };
const SEVERITY_PRIORITY: Record<Severity, number> = { critical: 90, major: 60, minor: 30 };

export function findingPriority(f: { severity: Severity; review?: boolean }) {
  return SEVERITY_PRIORITY[f.severity] - (f.review ? 10 : 0);
}

function categoryOf(ruleId: string, given?: string | null) {
  if (ruleId.startsWith("compliance.") || ruleId.startsWith("supplement.")) return "compliance";
  if (ruleId.startsWith("accuracy.")) return "accuracy";
  return given === "compliance" || given === "accuracy" ? given : "product";
}

// ---- sitemap ----

export type SitemapEntry = { loc: string; lastmod?: string | null };

function slugName(url: string) {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? url;
    return decodeURIComponent(last).replace(/[-_]+/g, " ").slice(0, 200) || url;
  } catch {
    return url.slice(0, 200);
  }
}

const parseDate = (v?: string | null) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Syncs the product URL list: new URLs are queued first (nextCheckAt = now), changed lastmod moves a product to the
 * front, URLs missing from a non-empty sitemap become `removed` and their open items are resolved.
 */
export async function applySitemap(siteId: string, entries: SitemapEntry[], now = new Date()) {
  const site = await prisma.site.findUniqueOrThrow({ where: { id: siteId }, select: { url: true } });
  const origin = new URL(site.url).origin;
  const wanted = new Map<string, Date | null>();
  for (const e of entries) {
    try {
      const u = new URL(e.loc);
      // Only same-site URLs (www/non-www tolerated): a sitemap must not make the crawler fetch other hosts.
      if (u.hostname.replace(/^www\./, "") !== new URL(origin).hostname.replace(/^www\./, "")) continue;
      u.hash = "";
      wanted.set(u.href, parseDate(e.lastmod));
    } catch { /* skip malformed */ }
  }
  const existing = await prisma.product.findMany({ where: { siteId }, select: { id: true, url: true, status: true, sitemapLastmod: true, lastFetchedAt: true } });
  const byUrl = new Map(existing.map((p) => [p.url, p]));

  const toCreate = [...wanted.entries()].filter(([url]) => !byUrl.has(url));
  for (let i = 0; i < toCreate.length; i += 500) {
    await prisma.product.createMany({
      data: toCreate.slice(i, i + 500).map(([url, lastmod]) => ({ siteId, url, name: slugName(url), sitemapLastmod: lastmod, nextCheckAt: now })),
    });
  }

  const updates: Prisma.PrismaPromise<unknown>[] = [];
  for (const p of existing) {
    if (!wanted.has(p.url)) continue;
    const lastmod = wanted.get(p.url) ?? null;
    const changed = lastmod && (!p.sitemapLastmod || lastmod.getTime() > p.sitemapLastmod.getTime());
    const revived = p.status === "removed";
    if (changed || revived) {
      const refetch = revived || (lastmod && (!p.lastFetchedAt || lastmod.getTime() > p.lastFetchedAt.getTime()));
      updates.push(prisma.product.update({
        where: { id: p.id },
        data: { sitemapLastmod: lastmod ?? p.sitemapLastmod, status: revived ? "active" : undefined, ...(refetch ? { nextCheckAt: now } : {}) },
      }));
    }
  }
  for (let i = 0; i < updates.length; i += 200) await prisma.$transaction(updates.slice(i, i + 200));

  let removed = 0;
  if (wanted.size > 0) {
    const gone = existing.filter((p) => !wanted.has(p.url) && p.status !== "removed");
    removed = gone.length;
    for (let i = 0; i < gone.length; i += 500) {
      const chunk = gone.slice(i, i + 500);
      await prisma.product.updateMany({ where: { id: { in: chunk.map((p) => p.id) } }, data: { status: "removed" } });
      await resolveItemsForUrls(siteId, chunk.map((p) => p.url), now);
    }
  }
  return { total: wanted.size, added: toCreate.length, removed };
}

async function resolveItemsForUrls(siteId: string, urls: string[], now: Date) {
  if (!urls.length) return 0;
  const items = await prisma.actionItem.findMany({ where: { siteId, targetUrl: { in: urls }, status: { in: OPEN_STATUSES } }, select: { id: true, ruleId: true } });
  const ids = items.filter((i) => isPageRule(i.ruleId)).map((i) => i.id);
  if (ids.length) await prisma.actionItem.updateMany({ where: { id: { in: ids } }, data: { status: "resolved", resolvedAt: now } });
  return ids.length;
}

/** Products to fetch next: never-fetched first, then the oldest due ones. */
export async function dueProducts(siteId: string, limit: number, now = new Date()) {
  const fresh = await prisma.product.findMany({
    where: { siteId, status: { in: ["active", "unreachable"] }, lastFetchedAt: null, nextCheckAt: { lte: now } },
    orderBy: { firstSeenAt: "asc" }, take: limit, select: { id: true, url: true },
  });
  if (fresh.length >= limit) return fresh;
  const rest = await prisma.product.findMany({
    where: { siteId, status: { in: ["active", "unreachable"] }, lastFetchedAt: { not: null }, nextCheckAt: { lte: now } },
    orderBy: { nextCheckAt: "asc" }, take: limit - fresh.length, select: { id: true, url: true },
  });
  return [...fresh, ...rest];
}

// ---- engine results ----

export type ItemChange = { item: ActionItem; severity: Severity; change: "created" | "reopened" };
export type ApplyStats = { checked: number; changed: number; failed: number; notProducts: number; created: number; reopened: number; resolved: number };

const str = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

function metaOf(fields: Record<string, unknown> | null | undefined) {
  const meta = (fields?.meta ?? {}) as Record<string, unknown>;
  const description = typeof fields?.description === "string" ? fields.description : "";
  const normalized = description.toLocaleLowerCase("tr-TR").replace(/\s+/g, " ").trim();
  return {
    metaTitle: str(meta.title, 300),
    metaDescription: str(meta.description, 1000),
    descriptionHash: normalized.length >= 80 ? createHash("sha256").update(normalized).digest("hex").slice(0, 32) : null,
  };
}

function itemData(siteId: string, url: string, productId: string, productName: string, f: EngineFinding) {
  return {
    siteId,
    title: f.title.slice(0, 500),
    description: f.description ?? null,
    category: categoryOf(f.ruleId, f.category),
    impact: SEVERITY_IMPACT[f.severity],
    effort: "low",
    ruleId: f.ruleId,
    priority: findingPriority(f),
    targetUrl: url,
    details: {
      check_id: f.ruleId,
      source: "catalog",
      severity: f.severity,
      review: f.review,
      evidence: f.evidence,
      fix: f.fix ?? null,
      data: f.data ?? null,
      productId,
      productName,
      affected_urls: [url],
      affected_count: 1,
    } as Prisma.InputJsonValue,
  };
}

/**
 * Upserts the page's findings as action items: same (ruleId, url) open -> updated; resolved -> reopened;
 * dismissed -> left alone; open items whose rule did not fire any more -> resolved.
 */
export async function syncPageFindings(siteId: string, url: string, productId: string, productName: string, findings: EngineFinding[], now = new Date(), owns: (ruleId: string | null) => boolean = isPageRule, extraDetails: Record<string, unknown> = {}) {
  const existing = await prisma.actionItem.findMany({ where: { siteId, targetUrl: url } });
  const pageItems = existing.filter((i) => owns(i.ruleId));
  const byRule = new Map(pageItems.map((i) => [i.ruleId!, i]));
  const changes: ItemChange[] = [];
  let resolved = 0;
  const seen = new Set<string>();
  for (const f of findings) {
    if (!owns(f.ruleId) || seen.has(f.ruleId)) continue;
    seen.add(f.ruleId);
    const base = itemData(siteId, url, productId, productName, f);
    const data = { ...base, details: { ...(base.details as Record<string, unknown>), ...extraDetails, ...(f.data && typeof f.data === "object" ? { data: f.data } : {}) } as Prisma.InputJsonValue };
    const prev = byRule.get(f.ruleId);
    if (!prev) {
      const item = await prisma.actionItem.create({ data: { ...data, status: "open" } });
      changes.push({ item, severity: f.severity, change: "created" });
    } else if (prev.status === "dismissed") {
      continue;
    } else if (prev.status === "resolved") {
      const item = await prisma.actionItem.update({ where: { id: prev.id }, data: { ...data, status: "open", resolvedAt: null } });
      changes.push({ item, severity: f.severity, change: "reopened" });
    } else {
      // Keep in_progress / verifying: the verification loop decides about those.
      await prisma.actionItem.update({ where: { id: prev.id }, data });
    }
  }
  const stale = pageItems.filter((i) => OPEN_STATUSES.includes(i.status) && !seen.has(i.ruleId!));
  if (stale.length) {
    await prisma.actionItem.updateMany({ where: { id: { in: stale.map((i) => i.id) } }, data: { status: "resolved", resolvedAt: now } });
    resolved = stale.length;
  }
  return { changes, resolved, resolvedIds: stale.map((i) => i.id) };
}

/** Applies one product result. Returns the item changes for notifications. */
export async function applyProductResult(siteId: string, r: EngineProduct, opts: { now?: Date; rotationDays: number; rulesVersion?: string | null }) {
  const now = opts.now ?? new Date();
  const product = await prisma.product.findUnique({ where: { siteId_url: { siteId, url: r.url } } });
  const base = product ?? await prisma.product.create({ data: { siteId, url: r.url, name: slugName(r.url) } });
  const failed = !!r.error || r.statusCode === null || r.statusCode >= 400;

  if (!failed && !r.isProduct) {
    await prisma.product.update({
      where: { id: base.id },
      data: { status: "removed", statusCode: r.statusCode, lastError: "not_a_product", lastFetchedAt: now, nextCheckAt: new Date(now.getTime() + opts.rotationDays * DAY) },
    });
    const resolved = await resolveItemsForUrls(siteId, [r.url], now);
    return { changes: [] as ItemChange[], resolved, changed: false, failed: false, notProduct: true };
  }

  const changed = !!r.contentHash && r.contentHash !== base.contentHash;
  // A product whose content changed is looked at again sooner (follow-up edits often come in bursts).
  const nextDays = failed ? Math.min(1, opts.rotationDays) : changed && base.contentHash ? Math.max(1, opts.rotationDays / 2) : opts.rotationDays;
  const fields = (r.fields ?? null) as Record<string, unknown> | null;
  const update: Prisma.ProductUpdateInput = {
    statusCode: r.statusCode,
    lastError: r.error ? r.error.slice(0, 500) : failed ? `HTTP ${r.statusCode}` : null,
    lastFetchedAt: now,
    nextCheckAt: new Date(now.getTime() + nextDays * DAY),
    status: failed ? "unreachable" : "active",
  };
  if (!failed) {
    Object.assign(update, {
      name: (r.name ?? base.name).slice(0, 300),
      kind: r.kind,
      gtin: r.gtin, sku: r.sku, brand: r.brand, brandKey: r.brandKey, sizeValue: r.sizeValue, sizeUnit: r.sizeUnit,
      fields: (fields ?? undefined) as Prisma.InputJsonValue | undefined,
      contentHash: r.contentHash,
      ...metaOf(fields),
    });
  }
  // The engine reports findings for failed fetches too (e.g. product.http_status); a pure network error has none,
  // and then the previous findings stay as they were.
  const hasVerdict = !failed || r.findings.length > 0;
  if (hasVerdict) {
    Object.assign(update, {
      findings: r.findings as unknown as Prisma.InputJsonValue,
      ruleIds: r.findings.length ? `|${r.findings.map((f) => f.ruleId).join("|")}|` : null,
      score: typeof r.score === "number" ? Math.round(r.score) : null,
      rulesVersion: opts.rulesVersion ?? null,
      lastCheckedAt: now,
    });
  }
  const saved = await prisma.product.update({ where: { id: base.id }, data: update });
  if (!hasVerdict) return { changes: [] as ItemChange[], resolved: 0, changed: false, failed, notProduct: false };
  const { changes, resolved } = await syncPageFindings(siteId, r.url, saved.id, saved.name, r.findings.filter((f) => !isTemplateRule(f.ruleId)), now);
  return { changes, resolved, changed, failed, notProduct: false };
}

export async function applyFetchOutput(siteId: string, output: FetchOutput, opts: { now?: Date; rotationDays: number }) {
  const stats: ApplyStats = { checked: 0, changed: 0, failed: 0, notProducts: 0, created: 0, reopened: 0, resolved: 0 };
  const changes: ItemChange[] = [];
  for (const r of output.products) {
    const res = await applyProductResult(siteId, r, { ...opts, rulesVersion: output.rulesVersion ?? null });
    stats.checked++;
    if (res.changed) stats.changed++;
    if (res.failed) stats.failed++;
    if (res.notProduct) stats.notProducts++;
    stats.resolved += res.resolved;
    for (const c of res.changes) {
      changes.push(c);
      if (c.change === "created") stats.created++;
      else stats.reopened++;
    }
  }
  return { stats, changes };
}
