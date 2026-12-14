// Dashboard/API facing Catalog Guard services: settings view, products list/detail, single product check, runs,
// notifications.
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import { HttpError, notFound } from "../http";
import { PRODUCT_KINDS } from "../constants";
import { asIntegrationRecord, readIntegrationSecret, sealIntegrations } from "../secrets";
import { siteLocale } from "../services/sites";
import { capacityEstimate, nextWindow } from "../monitor/window";
import { checkServiceBaseUrl, isTrustedOrigin } from "../net/service-request";
import { notifyItemChanges } from "../notifications";
import { getProductsEngine, productsBin } from "./engine";
import { applyProductResult } from "./products";
import { CATALOG_SECRETS, catalogSettingsPatch, readCatalogSettings } from "./settings";
import { getSite, saveCatalogSettings } from "./store";

const hasSecret = (stored: unknown, name: string) => {
  try {
    return !!readIntegrationSecret(stored, name);
  } catch {
    return false;
  }
};

export async function catalogSettingsView(siteId: string) {
  const site = await getSite(siteId);
  const settings = readCatalogSettings(site.settings);
  const [products, state, lastRun] = await Promise.all([
    prisma.product.count({ where: { siteId, status: { in: ["active", "unreachable"] } } }),
    prisma.catalogState.findUnique({ where: { siteId } }),
    prisma.monitorRun.findFirst({ where: { siteId, kind: "product_check" }, orderBy: { createdAt: "desc" } }),
  ]);
  const rps = settings.crawl.rate === "fixed" && settings.crawl.fixedRps ? settings.crawl.fixedRps : state?.lastRps ?? 1;
  const next = settings.schedule.mode === "windows" ? nextWindow(settings.schedule.windows, settings.schedule.timezone, new Date()) : null;
  const endpoint = (raw: string | null) => {
    if (!raw) return null;
    const check = checkServiceBaseUrl(raw);
    return { value: raw, trusted: isTrustedOrigin(raw), ok: check.ok, reason: check.ok ? null : check.reason };
  };
  return {
    settings,
    secrets: {
      nextcloudAppPassword: hasSecret(site.integrations, CATALOG_SECRETS.nextcloudAppPassword),
      nextcloudWebhookSecret: hasSecret(site.integrations, CATALOG_SECRETS.nextcloudWebhookSecret),
      difyApiKey: hasSecret(site.integrations, CATALOG_SECRETS.difyApiKey),
    },
    endpoints: { nextcloud: endpoint(settings.nextcloud.url), dify: endpoint(settings.compliance.dify.baseUrl) },
    engine: { configured: !!productsBin() },
    capacity: { rps, products, ...capacityEstimate({ mode: settings.schedule.mode, windows: settings.schedule.windows, rps, products }) },
    nextWindow: next ? { id: next.window.id, start: next.start.toISOString(), end: next.end.toISOString() } : null,
    lastRun: lastRun ? { id: lastRun.id, status: lastRun.status, trigger: lastRun.trigger, createdAt: lastRun.createdAt, finishedAt: lastRun.finishedAt, stats: lastRun.stats } : null,
    locale: siteLocale(site),
  };
}

const secretValue = z.string().trim().min(1).max(500).nullable();
export const catalogSettingsInput = z.object({
  settings: catalogSettingsPatch.optional(),
  /** null removes a secret; omitted keeps it. Values are never returned by the API. */
  secrets: z.object({
    nextcloudAppPassword: secretValue.optional(),
    nextcloudWebhookSecret: secretValue.optional(),
    difyApiKey: secretValue.optional(),
  }).strict().optional(),
}).strict();

export async function updateCatalogSettings(siteId: string, input: z.infer<typeof catalogSettingsInput>) {
  if (input.settings) {
    for (const raw of [input.settings.nextcloud?.url, input.settings.compliance?.dify?.baseUrl]) {
      if (!raw) continue;
      const check = checkServiceBaseUrl(raw);
      if (!check.ok) {
        const message = check.reason === "needs_https_or_trusted" ? `Use HTTPS, or add ${new URL(raw).origin} to TRUSTED_INTERNAL_ORIGINS` : "Invalid service URL";
        throw new HttpError(400, message, { code: check.reason, url: raw });
      }
    }
    await saveCatalogSettings(siteId, input.settings);
  }
  if (input.secrets) {
    const site = await getSite(siteId);
    const record = asIntegrationRecord(site.integrations);
    for (const [k, v] of Object.entries(input.secrets)) {
      if (v === undefined) continue;
      if (v === null) delete record[k];
      else record[k] = v;
    }
    await prisma.site.update({ where: { id: siteId }, data: { integrations: sealIntegrations(record) } });
  }
  return catalogSettingsView(siteId);
}

// ---- products ----

export const productListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  kind: z.enum(PRODUCT_KINDS).optional(),
  brand: z.string().trim().max(100).optional(),
  status: z.enum(["active", "removed", "unreachable", "all"]).default("active"),
  issues: z.enum(["any", "critical", "major", "none"]).optional(),
  sort: z.enum(["score", "name", "checked"]).default("score"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

type FindingLite = { ruleId: string; severity: "critical" | "major" | "minor"; title: string; review?: boolean };
const findingsOf = (v: unknown): FindingLite[] => (Array.isArray(v) ? (v as FindingLite[]) : []);

export async function listProducts(siteId: string, q: z.infer<typeof productListQuery>) {
  await getSite(siteId);
  const where: Prisma.ProductWhereInput = {
    siteId,
    ...(q.status === "all" ? {} : { status: q.status }),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.brand ? { brandKey: q.brand } : {}),
    ...(q.q ? { OR: [{ name: { contains: q.q } }, { url: { contains: q.q } }, { gtin: { contains: q.q } }] } : {}),
    ...(q.issues === "none" ? { score: { gte: 100 } } : q.issues ? { score: { lt: 100 } } : {}),
  };
  const orderBy: Prisma.ProductOrderByWithRelationInput[] = q.sort === "name"
    ? [{ name: "asc" }]
    : q.sort === "checked" ? [{ lastCheckedAt: "desc" }] : [{ score: { sort: "asc", nulls: "last" } }, { name: "asc" }];
  // Severity filters look inside the findings JSON: filter in memory over a bounded window.
  const severityFilter = q.issues === "critical" || q.issues === "major" ? q.issues : null;
  const rows = await prisma.product.findMany({
    where, orderBy, skip: severityFilter ? 0 : q.offset, take: severityFilter ? 5000 : q.limit,
    select: { id: true, url: true, name: true, brand: true, brandKey: true, kind: true, gtin: true, sizeValue: true, sizeUnit: true, score: true, status: true, statusCode: true, findings: true, lastCheckedAt: true, nextCheckAt: true },
  });
  const filtered = severityFilter
    ? rows.filter((r) => findingsOf(r.findings).some((f) => f.severity === "critical" || (severityFilter === "major" && f.severity === "major")))
    : rows;
  const page = severityFilter ? filtered.slice(q.offset, q.offset + q.limit) : filtered;
  const total = severityFilter ? filtered.length : await prisma.product.count({ where });
  const items = page.map(({ findings, ...p }) => {
    const f = findingsOf(findings);
    return { ...p, issues: { critical: f.filter((x) => x.severity === "critical").length, major: f.filter((x) => x.severity === "major").length, minor: f.filter((x) => x.severity === "minor").length } };
  });
  return { items, total };
}

export async function productSummary(siteId: string) {
  await getSite(siteId);
  const [byStatus, byKind, checked, brands, openItems] = await Promise.all([
    prisma.product.groupBy({ by: ["status"], where: { siteId }, _count: true }),
    prisma.product.groupBy({ by: ["kind"], where: { siteId, status: "active", lastFetchedAt: { not: null } }, _count: true }),
    prisma.product.aggregate({ where: { siteId, status: "active", lastCheckedAt: { not: null } }, _avg: { score: true }, _count: true }),
    prisma.product.groupBy({ by: ["brandKey", "brand"], where: { siteId, status: "active", brandKey: { not: null } }, _count: true }),
    prisma.actionItem.findMany({ where: { siteId, status: { in: ["open", "in_progress", "verifying"] } }, select: { details: true, status: true } }),
  ]);
  const catalogItems = openItems.filter((i) => (i.details as { source?: string } | null)?.source === "catalog");
  const sev = (s: string) => catalogItems.filter((i) => (i.details as { severity?: string }).severity === s).length;
  const brandMap = new Map<string, { brandKey: string; name: string; count: number }>();
  for (const b of brands) {
    const cur = brandMap.get(b.brandKey!) ?? { brandKey: b.brandKey!, name: b.brand ?? b.brandKey!, count: 0 };
    cur.count += b._count;
    brandMap.set(b.brandKey!, cur);
  }
  return {
    status: Object.fromEntries(byStatus.map((s) => [s.status, s._count])),
    kinds: Object.fromEntries(byKind.map((k) => [k.kind, k._count])),
    checked: checked._count,
    avgScore: checked._avg.score === null ? null : Math.round(checked._avg.score),
    openIssues: { total: catalogItems.length, critical: sev("critical"), major: sev("major"), minor: sev("minor"), verifying: catalogItems.filter((i) => i.status === "verifying").length },
    brands: [...brandMap.values()].sort((a, b) => b.count - a.count),
  };
}

export async function productDetail(siteId: string, productId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, siteId }, include: { matches: true, discrepancies: true } });
  if (!product) throw notFound("Product");
  const items = await prisma.actionItem.findMany({ where: { siteId, targetUrl: product.url }, orderBy: [{ priority: "desc" }], include: { taskLink: true } });
  return { product, items };
}

/** Fetches and checks one product now (dashboard "check now"). */
export async function checkProductNow(siteId: string, productId: string) {
  const site = await getSite(siteId);
  const product = await prisma.product.findFirst({ where: { id: productId, siteId } });
  if (!product) throw notFound("Product");
  const engine = getProductsEngine();
  if (!engine) throw new HttpError(503, "Configure GEO_PRODUCTS_BIN (or GEO_AUDIT_BIN) to run product checks", { code: "engine_not_configured" });
  const settings = readCatalogSettings(site.settings);
  const output = await engine.fetch([product.url], { profile: settings.profile, lang: siteLocale(site), rate: 1, maxRps: 1, deadline: new Date(Date.now() + 2 * 60_000) });
  const r = output.products[0];
  if (!r) throw new HttpError(502, "The page was not fetched", { code: output.stoppedReason ?? "not_fetched" });
  const result = await applyProductResult(siteId, r, { rotationDays: settings.crawl.rotationDays, rulesVersion: output.rulesVersion ?? null });
  await notifyItemChanges(site, result.changes);
  return productDetail(siteId, productId);
}

export async function listRuns(siteId: string, limit = 20) {
  await getSite(siteId);
  return prisma.monitorRun.findMany({ where: { siteId }, orderBy: { createdAt: "desc" }, take: limit });
}

// ---- notifications ----

export const notificationQuery = z.object({ unread: z.enum(["0", "1"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });

export async function listNotifications(siteId: string, q: z.infer<typeof notificationQuery>) {
  await getSite(siteId);
  const [items, unread] = await Promise.all([
    prisma.notification.findMany({ where: { siteId, ...(q.unread === "1" ? { readAt: null } : {}) }, orderBy: { createdAt: "desc" }, take: q.limit }),
    prisma.notification.count({ where: { siteId, readAt: null } }),
  ]);
  return { items, unread };
}

export const markReadInput = z.object({ ids: z.array(z.string().min(1).max(40)).max(200).optional(), all: z.boolean().optional() }).strict();

export async function markNotificationsRead(siteId: string, input: z.infer<typeof markReadInput>) {
  await getSite(siteId);
  const where: Prisma.NotificationWhereInput = { siteId, readAt: null, ...(input.all ? {} : { id: { in: input.ids ?? [] } }) };
  const r = await prisma.notification.updateMany({ where, data: { readAt: new Date() } });
  return { updated: r.count };
}
