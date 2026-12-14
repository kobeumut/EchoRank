// Scheduled catalog monitoring. The worker calls `monitorTick` every minute:
//   - always (light work): due notifications, digests, task sync + verifications (tasks.pollMinutes)
//   - inside a monitoring window (or continuously): one heavy sequence per window occurrence:
//     discovery (product sitemap) -> product checks until the window ends -> catalog-wide rules -> weekly site audit.
// Heavy sequences run in the background so one long window never blocks light work; an expiring lease on
// MonitorRun keeps two workers from running the same sequence and releases it if a worker crashes.
import type { ActionItem, MonitorRun, Prisma, Site } from "@prisma/client";
import { prisma } from "../db";
import { readCatalogSettings, WEEKDAYS, type CatalogSettings } from "../catalog/settings";
import { getProductsEngine, type ProductsEngine } from "../catalog/engine";
import { applyFetchOutput, applyProductResult, applySitemap, dueProducts, type ItemChange } from "../catalog/products";
import { runCatalogRules } from "../catalog/catalog-rules";
import { applyRegulation } from "../compliance/judge";
import { compareBrand, defaultCompareJudge, runManufacturer } from "../manufacturer/run";
import { syncBrands } from "../manufacturer/brands";
import { createNotification, deliverPending, notifyItemChanges, runDigests } from "../notifications";
import { syncTasks, type Rechecker } from "../tasks/sync";
import { serverT } from "../i18n/request";
import { siteLocale } from "../services/sites";
import { executeAudit, getAuditRunner, startAudit } from "../services/audit";
import { activeWindow, localParts } from "./window";

const LEASE_GRACE_MS = 5 * 60_000;
const BATCH = 400;
const CONTINUOUS_SLICE_MS = 55 * 60_000;
const CONTINUOUS_GAP_MS = 15 * 60_000;

/** Default product sitemap path per parsing profile. */
const PROFILE_SITEMAP: Record<CatalogSettings["profile"], string> = { tsoft: "/xml/sitemap/product.xml" };

export function productSitemapUrl(site: Pick<Site, "url">, settings: CatalogSettings) {
  return settings.productSitemap ?? new URL(PROFILE_SITEMAP[settings.profile], site.url).href;
}

// ---- leases ----

export async function acquireLease(siteId: string, kind: string, leaseUntil: Date, opts: { windowId?: string | null; trigger?: string; now?: Date } = {}): Promise<MonitorRun | null> {
  const now = opts.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const running = await tx.monitorRun.findFirst({ where: { siteId, kind, status: "running" }, orderBy: { createdAt: "desc" } });
    if (running && running.leaseUntil.getTime() > now.getTime()) return null;
    if (running) await tx.monitorRun.update({ where: { id: running.id }, data: { status: "failed", error: "Lease expired (worker stopped?)", finishedAt: now } });
    return tx.monitorRun.create({ data: { siteId, kind, leaseUntil, windowId: opts.windowId ?? null, trigger: opts.trigger ?? "schedule" } });
  });
}

export async function finishRun(id: string, status: string, stats: Record<string, unknown>, error?: string) {
  await prisma.monitorRun.update({ where: { id }, data: { status, stats: stats as Prisma.InputJsonValue, error: error?.slice(0, 500) ?? null, finishedAt: new Date() } });
}

// ---- heavy sequence ----

export type SequenceResult = { runId: string; status: string; stats: Record<string, unknown> };

async function notify(site: Site, changes: ItemChange[], now: Date) {
  if (changes.length) await notifyItemChanges(site, changes, now);
}

async function discovery(site: Site, settings: CatalogSettings, engine: ProductsEngine, signal?: AbortSignal) {
  const state = await prisma.catalogState.upsert({ where: { siteId: site.id }, create: { siteId: site.id }, update: {} });
  const out = await engine.sitemap(productSitemapUrl(site, settings), { etag: state.sitemapEtag, lastModified: state.sitemapLastModified }, signal);
  const now = new Date();
  await prisma.catalogState.update({ where: { siteId: site.id }, data: { lastDiscoveryAt: now, ...(out.notModified ? {} : { sitemapEtag: out.etag ?? null, sitemapLastModified: out.lastModified ?? null }) } });
  if (out.notModified) return { notModified: true, total: null, added: 0, removed: 0 };
  return { notModified: false, ...(await applySitemap(site.id, out.urls, now)) };
}

/**
 * Discovery + product checks + catalog rules (+ weekly audit). `deadline` ends the product checks; the run is
 * `window_closed` when work was left for the next window.
 */
export async function runSequence(site: Site, opts: { deadline: Date; windowId?: string | null; trigger?: string; signal?: AbortSignal; engine?: ProductsEngine | null; now?: Date }): Promise<SequenceResult | null> {
  const engine = opts.engine === undefined ? getProductsEngine() : opts.engine;
  if (!engine) return null;
  const settings = readCatalogSettings(site.settings);
  const run = await acquireLease(site.id, "product_check", new Date(opts.deadline.getTime() + LEASE_GRACE_MS), { windowId: opts.windowId, trigger: opts.trigger, now: opts.now });
  if (!run) return null;
  const stats: Record<string, unknown> = {};
  // The deadline comes from the window around `opts.now`; measure elapsed time from there, not from the wall clock.
  const startedAt = Date.now();
  const clock = () => (opts.now ? opts.now.getTime() + (Date.now() - startedAt) : Date.now());
  const locale = siteLocale(site);
  const t = serverT(locale);
  let status = "completed";
  try {
    if (settings.schedule.jobs.discovery) {
      try {
        stats.discovery = await discovery(site, settings, engine, opts.signal);
      } catch {
        stats.discovery = { error: "sitemap_failed" };
      }
    }
    const totals = { checked: 0, changed: 0, failed: 0, notProducts: 0, created: 0, reopened: 0, resolved: 0, batches: 0 };
    let avgRps: number | null = null;
    const difyOn = settings.compliance.dify.enabled && settings.compliance.provider !== "lexicon";
    const difyBudget = { left: settings.compliance.dify.perWindowBudget };
    if (settings.schedule.jobs.productCheck) {
      const state = await prisma.catalogState.findUnique({ where: { siteId: site.id } });
      let startRps = state?.lastRps ?? null;
      for (;;) {
        if (opts.signal?.aborted || clock() >= opts.deadline.getTime() - 30_000) {
          status = (await dueProducts(site.id, 1)).length ? "window_closed" : status;
          break;
        }
        const due = await dueProducts(site.id, BATCH);
        if (!due.length) break;
        const output = await engine.fetch(due.map((p) => p.url), {
          profile: settings.profile, lang: locale,
          rate: settings.crawl.rate === "fixed" && settings.crawl.fixedRps ? settings.crawl.fixedRps : "auto",
          maxRps: settings.crawl.maxRps, startRps, deadline: opts.deadline, signal: opts.signal,
        });
        if (difyOn) for (const p of output.products) await applyRegulation(site, p, { budget: difyBudget });
        const { stats: s, changes } = await applyFetchOutput(site.id, output, { rotationDays: settings.crawl.rotationDays });
        for (const k of Object.keys(s) as (keyof typeof s)[]) totals[k] += s[k];
        totals.batches++;
        await notify(site, changes, new Date());
        const rps = Number((output.stats as { avgRps?: unknown }).avgRps);
        if (Number.isFinite(rps) && rps > 0) avgRps = startRps = rps;
        await prisma.monitorRun.update({ where: { id: run.id }, data: { stats: { ...stats, products: totals } as Prisma.InputJsonValue } });
        if (output.stoppedReason === "challenged") {
          status = "partial";
          await createNotification(site, { kind: "run_summary", severity: "major", title: t("guard.notify.challenged.title", { site: site.title }), body: t("guard.notify.challenged.body"), dedupKey: `challenged:${new Date().toISOString().slice(0, 10)}` });
          break;
        }
        if (output.stoppedReason === "deadline") {
          status = "window_closed";
          break;
        }
        // Nothing fetched in a full batch (e.g. robots disallow): avoid spinning on the same URLs.
        if (!output.products.length) break;
      }
      if (avgRps) await prisma.catalogState.update({ where: { siteId: site.id }, data: { lastRps: avgRps, lastWindowStats: totals as Prisma.InputJsonValue } });
    }
    stats.products = totals;
    if (settings.checks.catalog) {
      const rules = await runCatalogRules(site.id, locale);
      stats.catalog = { groups: rules.groups, created: rules.changes.length, resolved: rules.resolved };
      await notify(site, rules.changes, new Date());
    }
    // The brand list feeds the Brands screen even when the manufacturer comparison is off or the window is over.
    stats.brands = await syncBrands(site.id);
    if (clock() < opts.deadline.getTime() - 60_000) {
      const m = await runManufacturer(site, { deadline: opts.deadline });
      const { changes: mChanges, ...mStats } = m;
      stats.manufacturer = mStats;
      await notify(site, mChanges, new Date());
    }
    stats.siteAudit = await maybeSiteAudit(site, settings, locale);
  } catch (err) {
    status = "failed";
    await finishRun(run.id, status, stats, err instanceof Error ? err.message : "error");
    return { runId: run.id, status, stats };
  }
  await finishRun(run.id, status, stats);
  return { runId: run.id, status, stats };
}

async function maybeSiteAudit(site: Site, settings: CatalogSettings, locale: ReturnType<typeof siteLocale>) {
  const day = settings.schedule.jobs.siteAudit;
  if (!day || !getAuditRunner()) return "skipped";
  const now = new Date();
  const local = localParts(now, settings.schedule.timezone);
  if (WEEKDAYS[local.weekday] !== day) return "skipped";
  const state = await prisma.catalogState.findUnique({ where: { siteId: site.id } });
  if (state?.lastSiteAuditAt && now.getTime() - state.lastSiteAuditAt.getTime() < 6 * 86_400_000) return "skipped";
  try {
    const job = await startAudit(site.id, { trigger: "scheduled" }, undefined, locale);
    await prisma.catalogState.update({ where: { siteId: site.id }, data: { lastSiteAuditAt: now } });
    await executeAudit(job);
    return "completed";
  } catch {
    return "failed";
  }
}

// ---- verification re-check ----

/** Re-fetches what an item depends on and reports whether its rule still fires (used by the task loop). */
export function createRechecker(engine: ProductsEngine | null = getProductsEngine()): Rechecker {
  return async (site: Site, item: ActionItem) => {
    if (!engine) return { ok: false, reason: "engine_not_configured" };
    const settings = readCatalogSettings(site.settings);
    const locale = siteLocale(site);
    const details = (item.details ?? {}) as { affected_urls?: string[] };
    const fetchOpts = { profile: settings.profile, lang: locale, rate: 1 as const, maxRps: 1, deadline: new Date(Date.now() + 10 * 60_000) };
    if (item.ruleId?.startsWith("catalog.")) {
      const urls = (details.affected_urls ?? [item.targetUrl ?? ""]).filter(Boolean).slice(0, 20);
      const output = await engine.fetch(urls, fetchOpts);
      await applyFetchOutput(site.id, output, { rotationDays: settings.crawl.rotationDays });
      await runCatalogRules(site.id, locale);
      const fresh = await prisma.actionItem.findUnique({ where: { id: item.id } });
      return { ok: true, stillPresent: !!fresh && fresh.status !== "resolved" };
    }
    if (item.ruleId?.startsWith("accuracy.") && item.targetUrl) {
      const output = await engine.fetch([item.targetUrl], fetchOpts);
      const r = output.products[0];
      if (!r || (r.error && !r.findings.length)) return { ok: false, reason: "fetch_failed" };
      await applyProductResult(site.id, r, { rotationDays: settings.crawl.rotationDays, rulesVersion: output.rulesVersion ?? null });
      const product = await prisma.product.findFirst({ where: { siteId: site.id, url: item.targetUrl } });
      const brand = product?.brandKey ? await prisma.brandSource.findUnique({ where: { siteId_brandKey: { siteId: site.id, brandKey: product.brandKey } } }) : null;
      if (!product || !brand) return { ok: false, reason: "no_manufacturer_source" };
      await compareBrand(site, brand, { judge: defaultCompareJudge(site), budget: { left: 1 }, allowOpenFacts: true, productId: product.id });
      const fresh = await prisma.actionItem.findUnique({ where: { id: item.id } });
      return { ok: true, stillPresent: !!fresh && fresh.status !== "resolved" };
    }
    if (!item.targetUrl) return { ok: false, reason: "no_target_url" };
    const output = await engine.fetch([item.targetUrl], fetchOpts);
    const r = output.products[0];
    if (!r) return { ok: false, reason: output.stoppedReason ?? "not_fetched" };
    if (r.error && !r.findings.length) return { ok: false, reason: "fetch_failed" };
    await applyProductResult(site.id, r, { rotationDays: settings.crawl.rotationDays, rulesVersion: output.rulesVersion ?? null });
    const finding = r.findings.find((f) => f.ruleId === item.ruleId);
    return { ok: true, stillPresent: !!finding, evidence: finding?.evidence };
  };
}

// ---- tick ----

const active = new Map<string, Promise<unknown>>();
const lastTaskSync = new Map<string, number>();

export type TickOptions = { now?: Date; engine?: ProductsEngine | null; /** await heavy sequences (tests, --once) */ wait?: boolean };

/** Sites with Catalog Guard enabled. */
async function enabledSites(): Promise<Site[]> {
  const sites = await prisma.site.findMany();
  return sites.filter((s) => readCatalogSettings(s.settings).enabled);
}

async function lastSequenceStart(siteId: string) {
  return prisma.monitorRun.findFirst({ where: { siteId, kind: "product_check" }, orderBy: { createdAt: "desc" } });
}

/** Decides whether a heavy sequence should start now, and until when it may run. */
export async function heavyWorkDue(site: Site, settings: CatalogSettings, now: Date): Promise<{ deadline: Date; windowId: string | null } | null> {
  if (settings.schedule.mode === "continuous") {
    const last = await lastSequenceStart(site.id);
    if (last && now.getTime() - last.createdAt.getTime() < CONTINUOUS_GAP_MS) return null;
    if (!(await dueProducts(site.id, 1, now)).length && last && now.getTime() - last.createdAt.getTime() < 24 * 3_600_000) return null;
    return { deadline: new Date(now.getTime() + CONTINUOUS_SLICE_MS), windowId: null };
  }
  const w = activeWindow(settings.schedule.windows, settings.schedule.timezone, now);
  if (!w) return null;
  const windowId = `${w.window.id}@${w.start.toISOString()}`;
  const already = await prisma.monitorRun.findFirst({ where: { siteId: site.id, kind: "product_check", windowId } });
  if (already) return null;
  return { deadline: w.end, windowId };
}

export async function monitorTick(opts: TickOptions = {}) {
  const now = opts.now ?? new Date();
  const engine = opts.engine === undefined ? getProductsEngine() : opts.engine;
  const report: Record<string, unknown>[] = [];
  for (const site of await enabledSites()) {
    const settings = readCatalogSettings(site.settings);
    const entry: Record<string, unknown> = { siteId: site.id };
    try {
      entry.delivered = (await deliverPending(site, now)).delivered;
      entry.digests = (await runDigests(site, now)).length;
    } catch {
      entry.notifyError = true;
    }
    const pollMs = settings.tasks.pollMinutes * 60_000;
    if (settings.tasks.enabled && now.getTime() - (lastTaskSync.get(site.id) ?? 0) >= pollMs) {
      lastTaskSync.set(site.id, now.getTime());
      const inWindow = settings.schedule.mode === "continuous" || !!activeWindow(settings.schedule.windows, settings.schedule.timezone, now);
      const recheck: Rechecker = settings.schedule.verifyOutsideWindow || inWindow ? createRechecker(engine) : async () => ({ ok: false, reason: "outside_window" });
      try {
        entry.tasks = await syncTasks(site, recheck, now);
      } catch {
        entry.tasks = { error: "task_sync_failed" };
      }
    }
    if (!active.has(site.id)) {
      const due = await heavyWorkDue(site, settings, now);
      if (due && engine) {
        const p = runSequence(site, { ...due, engine, now }).catch(() => null).finally(() => active.delete(site.id));
        active.set(site.id, p);
        entry.started = due.windowId ?? "continuous";
        if (opts.wait) entry.sequence = await p;
      }
    }
    report.push(entry);
  }
  return report;
}

/** Waits for running heavy sequences (graceful shutdown). */
export async function drainMonitor() {
  await Promise.allSettled([...active.values()]);
}

/** Manual "run now" from the dashboard: ignores the window, runs up to `minutes`. */
export async function runNow(siteId: string, minutes = 60) {
  const site = await prisma.site.findUniqueOrThrow({ where: { id: siteId } });
  if (active.has(site.id)) return { started: false, reason: "already_running" as const };
  const engine = getProductsEngine();
  if (!engine) return { started: false, reason: "engine_not_configured" as const };
  const p = runSequence(site, { deadline: new Date(Date.now() + minutes * 60_000), trigger: "manual", engine }).catch(() => null).finally(() => active.delete(site.id));
  active.set(site.id, p);
  return { started: true as const };
}
