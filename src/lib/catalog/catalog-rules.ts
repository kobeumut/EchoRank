// Catalog-wide rules that need every product at once: duplicate titles, templated meta
// descriptions, inconsistent brand spellings and copied descriptions. Each group becomes one action item identified by
// (ruleId, details.groupKey); groups that disappear are resolved, dismissed ones stay dismissed.
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db";
import type { Severity } from "../constants";
import type { Locale } from "../i18n/config";
import { serverT } from "../i18n/request";
import { foldTurkish } from "../text/turkish";
import { findingPriority, SEVERITY_IMPACT, TEMPLATE_RULES, type ItemChange } from "./products";

const OPEN = ["open", "in_progress", "verifying"];
const MAX_GROUPS_PER_RULE = 100;
const MAX_URLS = 50;

type Row = { url: string; name: string; brand: string | null; brandKey: string | null; metaTitle: string | null; metaDescription: string | null; descriptionHash: string | null };

export type CatalogGroup = {
  ruleId: string;
  groupKey: string;
  severity: Severity;
  urls: string[];
  params: Record<string, string | number>;
  evidence: string[];
  /** Texts taken from the product findings (template groups); default: guard.catalog.<rule>.* */
  text?: { title: string; description: string | null; fix: string | null };
  affected?: number;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Meta description with the product's own name/brand removed and numbers masked: equal templates = templated text. */
export function metaTemplate(meta: string, name: string, brand: string | null): string {
  let t = ` ${foldTurkish(meta)} `;
  for (const part of [name, brand ?? ""].map((p) => foldTurkish(p).trim()).filter((p) => p.length >= 2).sort((a, b) => b.length - a.length)) {
    t = t.replace(new RegExp(escapeRe(part), "g"), " {x} ");
  }
  return t.replace(/\d+([.,]\d+)?/g, "#").replace(/[^\p{L}#{}x ]+/gu, " ").replace(/\s+/g, " ").trim();
}

function groupBy<T>(rows: T[], key: (r: T) => string | null) {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (!k) continue;
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

/** Pure grouping over product rows (exported for tests). */
export function catalogGroups(rows: Row[]): CatalogGroup[] {
  const out: CatalogGroup[] = [];
  const sortedUrls = (list: Row[]) => list.map((r) => r.url).sort();

  const titles = [...groupBy(rows, (r) => (r.metaTitle ? foldTurkish(r.metaTitle).replace(/\s+/g, " ").trim() : null)).entries()]
    .filter(([, list]) => list.length > 1).sort((a, b) => b[1].length - a[1].length).slice(0, MAX_GROUPS_PER_RULE);
  for (const [key, list] of titles) {
    out.push({ ruleId: "catalog.title_duplicate", groupKey: hash(key), severity: "major", urls: sortedUrls(list), params: { count: list.length, value: list[0].metaTitle!.slice(0, 120) }, evidence: list.slice(0, 5).map((r) => r.url) });
  }

  const withMeta = rows.filter((r) => r.metaDescription && r.metaDescription.length >= 30);
  const minGroup = Math.max(5, Math.ceil(withMeta.length * 0.02));
  const templates = [...groupBy(withMeta, (r) => metaTemplate(r.metaDescription!, r.name, r.brand)).entries()]
    .filter(([key, list]) => list.length >= minGroup && key.includes("{x}")).sort((a, b) => b[1].length - a[1].length).slice(0, 10);
  for (const [key, list] of templates) {
    out.push({ ruleId: "catalog.meta_template", groupKey: hash(key), severity: "major", urls: sortedUrls(list), params: { count: list.length }, evidence: list.slice(0, 3).map((r) => r.metaDescription!.slice(0, 300)) });
  }

  for (const [brandKey, list] of groupBy(rows, (r) => (r.brand ? r.brandKey : null))) {
    const spellings = new Map<string, number>();
    for (const r of list) spellings.set(r.brand!.trim(), (spellings.get(r.brand!.trim()) ?? 0) + 1);
    if (spellings.size < 2) continue;
    const ranked = [...spellings.entries()].sort((a, b) => b[1] - a[1]);
    out.push({
      ruleId: "catalog.brand_inconsistent", groupKey: brandKey, severity: "major", urls: sortedUrls(list),
      params: { brand: ranked[0][0], count: spellings.size, suggested: ranked[0][0] },
      evidence: ranked.map(([s, n]) => `"${s}" × ${n}`),
    });
  }

  const descs = [...groupBy(rows, (r) => r.descriptionHash).entries()]
    .filter(([, list]) => list.length > 1).sort((a, b) => b[1].length - a[1].length).slice(0, MAX_GROUPS_PER_RULE);
  for (const [key, list] of descs) {
    out.push({ ruleId: "catalog.duplicate_description", groupKey: key, severity: "minor", urls: sortedUrls(list), params: { count: list.length }, evidence: list.slice(0, 5).map((r) => r.url) });
  }
  return out;
}

const KEYS: Record<string, string> = {
  "catalog.template": "template",
  "catalog.title_duplicate": "title_duplicate",
  "catalog.meta_template": "meta_template",
  "catalog.brand_inconsistent": "brand_inconsistent",
  "catalog.duplicate_description": "duplicate_description",
};

/** Recomputes catalog-wide groups and syncs their action items. */
export async function runCatalogRules(siteId: string, locale: Locale, now = new Date()) {
  const t = serverT(locale);
  const rows = await prisma.product.findMany({
    where: { siteId, status: "active", lastFetchedAt: { not: null } },
    select: { url: true, name: true, brand: true, brandKey: true, metaTitle: true, metaDescription: true, descriptionHash: true },
  });
  const groups = [...catalogGroups(rows), ...(await templateGroups(siteId, rows.length, t))];
  const existing = await prisma.actionItem.findMany({ where: { siteId, ruleId: { startsWith: "catalog." } } });
  const byKey = new Map(existing.map((i) => [`${i.ruleId}|${(i.details as { groupKey?: string } | null)?.groupKey ?? ""}`, i]));
  const seen = new Set<string>();
  const changes: ItemChange[] = [];
  for (const g of groups) {
    const key = `${g.ruleId}|${g.groupKey}`;
    seen.add(key);
    const k = KEYS[g.ruleId];
    const data = {
      siteId,
      title: (g.text ? t("guard.catalog.template.title", { count: g.affected ?? g.urls.length, title: g.text.title }) : t(`guard.catalog.${k}.title` as never, g.params)).slice(0, 500),
      description: g.text ? [t("guard.catalog.template.description"), g.text.description].filter(Boolean).join(" ") : t(`guard.catalog.${k}.description` as never),
      category: g.ruleId === "catalog.brand_inconsistent" || g.ruleId === "catalog.template" ? "schema" : "content",
      impact: SEVERITY_IMPACT[g.severity],
      effort: g.ruleId === "catalog.template" ? "low" : g.urls.length > 20 ? "high" : "medium",
      ruleId: g.ruleId,
      priority: findingPriority({ severity: g.severity }) + Math.min(9, Math.floor(Math.log2(g.affected ?? g.urls.length))),
      targetUrl: g.urls[0],
      details: {
        check_id: g.ruleId, source: "catalog", groupKey: g.groupKey, severity: g.severity, review: false,
        evidence: g.evidence, fix: g.text ? g.text.fix : t(`guard.catalog.${k}.fix` as never, g.params),
        affected_urls: g.urls.slice(0, MAX_URLS), affected_count: g.affected ?? g.urls.length,
      } as Prisma.InputJsonValue,
    };
    const prev = byKey.get(key);
    if (!prev) {
      changes.push({ item: await prisma.actionItem.create({ data: { ...data, status: "open" } }), severity: g.severity, change: "created" });
    } else if (prev.status === "resolved") {
      changes.push({ item: await prisma.actionItem.update({ where: { id: prev.id }, data: { ...data, status: "open", resolvedAt: null } }), severity: g.severity, change: "reopened" });
    } else if (prev.status !== "dismissed") {
      await prisma.actionItem.update({ where: { id: prev.id }, data });
    }
  }
  const stale = existing.filter((i) => OPEN.includes(i.status) && !seen.has(`${i.ruleId}|${(i.details as { groupKey?: string } | null)?.groupKey ?? ""}`));
  if (stale.length) await prisma.actionItem.updateMany({ where: { id: { in: stale.map((i) => i.id) } }, data: { status: "resolved", resolvedAt: now } });
  return { groups: groups.length, changes, resolved: stale.length };
}

/** One group per template-level rule (TEMPLATE_RULES) that fired on at least one checked product. */
async function templateGroups(siteId: string, checked: number, t: ReturnType<typeof serverT>): Promise<CatalogGroup[]> {
  const out: CatalogGroup[] = [];
  for (const ruleId of TEMPLATE_RULES) {
    const where = { siteId, status: "active", ruleIds: { contains: `|${ruleId}|` } };
    const count = await prisma.product.count({ where });
    if (!count) continue;
    const sample = await prisma.product.findMany({ where, orderBy: { url: "asc" }, take: MAX_URLS, select: { url: true, findings: true } });
    const finding = (Array.isArray(sample[0]?.findings) ? (sample[0].findings as { ruleId: string; title: string; description?: string | null; fix?: string | null; evidence?: string[] }[]) : []).find((f) => f.ruleId === ruleId);
    out.push({
      ruleId: "catalog.template", groupKey: ruleId,
      severity: count >= Math.max(20, checked * 0.2) ? "major" : "minor",
      urls: sample.map((s) => s.url), affected: count, params: { count },
      evidence: [t("guard.catalog.template.evidence", { count, checked }), ...(finding?.evidence ?? []).slice(0, 2)],
      text: { title: finding?.title ?? ruleId, description: finding?.description ?? null, fix: finding?.fix ?? null },
    });
  }
  return out;
}
