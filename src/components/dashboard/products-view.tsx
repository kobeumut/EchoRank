"use client";

import { useState } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { BrandsPanel } from "./brands-panel";
import { CatalogSettingsPanel } from "./catalog-settings";
import { useSite } from "./site-shell";
import { useToast } from "./toast";
import { Badge, Button, Card, cx, EmptyState, ErrorState, inputBase, Modal, Segmented, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

type Severity = "critical" | "major" | "minor";
type Issues = { critical: number; major: number; minor: number };
type ProductRow = {
  id: string; url: string; name: string; brand: string | null; brandKey: string | null; kind: string; gtin: string | null;
  sizeValue: number | null; sizeUnit: string | null; score: number | null; status: string; statusCode: number | null;
  lastCheckedAt: string | null; nextCheckAt: string; issues: Issues;
};
type Summary = {
  status: Record<string, number>; kinds: Record<string, number>; checked: number; avgScore: number | null;
  openIssues: { total: number; critical: number; major: number; minor: number; verifying: number };
  brands: { brandKey: string; name: string; count: number }[];
};
type Finding = { ruleId: string; severity: Severity; title: string; description?: string | null; fix?: string | null; evidence: string[]; review: boolean };
type Detail = {
  product: ProductRow & { fields: Record<string, unknown> | null; findings: Finding[] | null; compareOptOut: boolean; lastError: string | null;
    matches: { id: string; sourceUrl: string; sourceType: string; method: string; confidence: number; status: string; comparedAt: string | null }[];
    discrepancies: { id: string; field: string; severity: Severity; status: string; siteValue: string | null; sourceValue: string | null; matchId: string | null }[] };
  items: { id: string; title: string; status: string; ruleId: string | null; taskLink: { taskUrl: string | null } | null }[];
};
type Notification = { id: string; kind: string; severity: string; title: string; body: string | null; link: string | null; createdAt: string; readAt: string | null; deliveredAt: string | null; deliverAfter: string };

const SEVERITY_TONE: Record<string, "critical" | "serious" | "neutral" | "good"> = { critical: "critical", major: "serious", minor: "neutral", info: "good" };

function scoreTone(score: number | null): "good" | "warning" | "critical" | "neutral" {
  if (score === null) return "neutral";
  return score >= 85 ? "good" : score >= 60 ? "warning" : "critical";
}

function IssueChips({ issues }: { issues: Issues }) {
  const { t } = useFormat();
  if (!issues.critical && !issues.major && !issues.minor) return <span className="text-xs text-zinc-400">{t("guard.ui.noIssues")}</span>;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {issues.critical > 0 && <Badge tone="critical">{issues.critical} {t("guard.task.severity.critical")}</Badge>}
      {issues.major > 0 && <Badge tone="serious">{issues.major} {t("guard.task.severity.major")}</Badge>}
      {issues.minor > 0 && <Badge>{issues.minor} {t("guard.task.severity.minor")}</Badge>}
    </span>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: string }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">{label}</div>
      <div className={cx("mt-1 text-2xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100", tone)}>{value}</div>
      {hint && <div className="mt-1 text-xs text-zinc-500">{hint}</div>}
    </div>
  );
}

function ProductDetail({ siteId, productId, onClose, onChanged }: { siteId: string; productId: string; onClose: () => void; onChanged: () => void }) {
  const { t, timeAgo, label } = useFormat();
  const toast = useToast();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const detail = useApi<Detail>(`/api/sites/${siteId}/products/${productId}`, { version: tick });
  const p = detail.data?.product;
  const fieldLabel = (field: string) => (field.startsWith("inci") ? "INCI" : field === "spf" ? "SPF" : field === "size" ? t("guard.ui.size") : t(`guard.accuracy.field.${field}`));
  const f = (p?.fields ?? {}) as Record<string, unknown>;

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await fn();
      toast.push("success", ok);
      setTick((x) => x + 1);
      onChanged();
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal open onClose={onClose} size="lg" title={p?.name ?? t("guard.ui.product")} subtitle={p ? <a href={p.url} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-indigo-600 hover:underline">{p.url}</a> : null}
      footer={p && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" loading={busy === "check"} disabled={!!busy} onClick={() => act("check", () => apiFetch(`/api/sites/${siteId}/products/${productId}/check`, { method: "POST" }), t("guard.ui.checked"))}>
            {t("guard.ui.checkNow")}
          </Button>
          <Button size="sm" loading={busy === "optout"} disabled={!!busy} onClick={() => act("optout", () => apiFetch(`/api/sites/${siteId}/products/${productId}`, { method: "PATCH", json: { compareOptOut: !p.compareOptOut } }), t("guard.ui.saved"))}>
            {p.compareOptOut ? t("guard.ui.compareInclude") : t("guard.ui.compareExclude")}
          </Button>
        </div>
      )}>
      {detail.error ? <ErrorState error={detail.error} onRetry={detail.reload} /> : !p ? <SkeletonCard lines={6} /> : (
        <div className="space-y-5 text-sm">
          <div className="flex flex-wrap gap-2">
            <Badge tone={scoreTone(p.score)}>{t("guard.ui.score")}: {p.score ?? "–"}</Badge>
            <Badge>{t(`guard.kind.${p.kind}`)}</Badge>
            {p.brand && <Badge>{p.brand}</Badge>}
            {p.gtin && <Badge>EAN {p.gtin}</Badge>}
            {p.sizeValue && <Badge>{p.sizeValue} {p.sizeUnit}</Badge>}
            {typeof f.price === "number" && <Badge>{String(f.price)} {String(f.currency ?? "")}</Badge>}
            {p.statusCode && p.statusCode >= 400 && <Badge tone="critical">HTTP {p.statusCode}</Badge>}
            <span className="text-xs text-zinc-500">{t("guard.ui.lastChecked")}: {timeAgo(p.lastCheckedAt)}</span>
          </div>

          <section>
            <h3 className="mb-2 font-semibold">{t("guard.ui.findings")}</h3>
            {!(p.findings ?? []).length ? <p className="text-zinc-500">{t("guard.ui.noIssues")}</p> : (
              <ul className="space-y-2">
                {(p.findings ?? []).map((x) => (
                  <li key={x.ruleId} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={SEVERITY_TONE[x.severity]}>{t(`guard.task.severity.${x.severity}`)}</Badge>
                      {x.review && <Badge tone="warning">{t("guard.ui.review")}</Badge>}
                      <span className="font-medium">{x.title}</span>
                      <code className="ml-auto text-[11px] text-zinc-400">{x.ruleId}</code>
                    </div>
                    {x.description && <p className="mt-1 text-zinc-600 dark:text-zinc-400">{x.description}</p>}
                    {!!x.evidence?.length && <ul className="mt-1 list-disc pl-5 text-xs text-zinc-600 dark:text-zinc-400">{x.evidence.slice(0, 6).map((e, i) => <li key={i}>{e}</li>)}</ul>}
                    {x.fix && <p className="mt-1 text-xs text-indigo-800 dark:text-indigo-300">{t("guard.task.fix")}: {x.fix}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {!!detail.data!.items.length && (
            <section>
              <h3 className="mb-2 font-semibold">{t("guard.ui.items")}</h3>
              <ul className="space-y-1">
                {detail.data!.items.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center gap-2">
                    <Badge>{label("actionStatus", i.status)}</Badge>
                    <span>{i.title}</span>
                    {i.taskLink?.taskUrl && <a className="text-xs text-indigo-600 hover:underline" href={i.taskLink.taskUrl} target="_blank" rel="noopener noreferrer">{t("guard.ui.openTask")} ↗</a>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section>
            <h3 className="mb-2 font-semibold">{t("guard.ui.manufacturer")}</h3>
            {!p.matches.length ? <p className="text-zinc-500">{t("guard.ui.noMatch")}</p> : (
              <ul className="space-y-3">
                {p.matches.map((m) => (
                  <li key={m.id} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={m.status === "confirmed" ? "good" : m.status === "rejected" ? "critical" : "warning"}>{t(`guard.match.${m.status}`)}</Badge>
                      <Badge>{t(`guard.match.method.${m.method}`)} · %{Math.round(m.confidence * 100)}</Badge>
                      <a href={m.sourceUrl} target="_blank" rel="noopener noreferrer" className="truncate font-mono text-xs text-indigo-600 hover:underline">{m.sourceUrl}</a>
                      {m.sourceType !== "brand_site" && <span className="text-[11px] text-zinc-500">{t("guard.ui.odbl")}</span>}
                    </div>
                    {m.status !== "rejected" && (
                      <div className="mt-2 flex gap-2">
                        {m.status !== "confirmed" && <Button size="sm" variant="primary" loading={busy === `c${m.id}`} disabled={!!busy} onClick={() => act(`c${m.id}`, () => apiFetch(`/api/sites/${siteId}/products/${productId}/matches/${m.id}`, { method: "PATCH", json: { status: "confirmed" } }), t("guard.ui.saved"))}>{t("guard.ui.confirmMatch")}</Button>}
                        <Button size="sm" loading={busy === `r${m.id}`} disabled={!!busy} onClick={() => act(`r${m.id}`, () => apiFetch(`/api/sites/${siteId}/products/${productId}/matches/${m.id}`, { method: "PATCH", json: { status: "rejected" } }), t("guard.ui.saved"))}>{t("guard.ui.rejectMatch")}</Button>
                      </div>
                    )}
                    <ul className="mt-2 space-y-1">
                      {p.discrepancies.filter((d) => d.matchId === m.id && d.status === "open").map((d) => (
                        <li key={d.id} className="grid gap-1 rounded bg-zinc-50 p-2 text-xs dark:bg-zinc-950 md:grid-cols-[8rem_1fr_1fr]">
                          <span><Badge tone={SEVERITY_TONE[d.severity]}>{fieldLabel(d.field)}</Badge></span>
                          <span className="text-zinc-700 dark:text-zinc-300">{d.siteValue}</span>
                          <span className="text-zinc-500">{d.sourceValue}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}

function ProductsList({ siteId, summary, version, onChanged }: { siteId: string; summary: Summary | undefined; version: unknown; onChanged: () => void }) {
  const { t, timeAgo } = useFormat();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "cosmetic" | "supplement">("all");
  const [issues, setIssues] = useState<"all" | "critical" | "major" | "none">("all");
  const [brand, setBrand] = useState("");
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const limit = 50;
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (q.trim()) params.set("q", q.trim());
  if (kind !== "all") params.set("kind", kind);
  if (issues !== "all") params.set("issues", issues);
  if (brand) params.set("brand", brand);
  const list = useApi<{ items: ProductRow[]; total: number }>(`/api/sites/${siteId}/products?${params}`, { version });
  const reset = <T,>(fn: (v: T) => void) => (v: T) => { fn(v); setOffset(0); };

  return (
    <Card title={t("guard.ui.products")} subtitle={list.data ? t("guard.ui.productsCount", { count: list.data.total }) : undefined}>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <input className={cx(inputBase, "w-56")} placeholder={t("guard.ui.search")} value={q} onChange={(e) => reset(setQ)(e.target.value)} aria-label={t("guard.ui.search")} />
        <Segmented label={t("guard.ui.kind")} value={kind} onChange={reset(setKind)} options={[{ value: "all", label: t("guard.ui.all") }, { value: "cosmetic", label: t("guard.kind.cosmetic"), count: summary?.kinds.cosmetic }, { value: "supplement", label: t("guard.kind.supplement"), count: summary?.kinds.supplement }]} />
        <Segmented label={t("guard.ui.issues")} value={issues} onChange={reset(setIssues)} options={[{ value: "all", label: t("guard.ui.all") }, { value: "critical", label: t("guard.task.severity.critical") }, { value: "major", label: t("guard.ui.majorPlus") }, { value: "none", label: t("guard.ui.noIssues") }]} />
        <select className={inputBase} value={brand} onChange={(e) => reset(setBrand)(e.target.value)} aria-label={t("guard.ui.brand")}>
          <option value="">{t("guard.ui.allBrands")}</option>
          {(summary?.brands ?? []).slice(0, 300).map((b) => <option key={b.brandKey} value={b.brandKey}>{b.name} ({b.count})</option>)}
        </select>
      </div>
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : !list.data ? <SkeletonCard lines={8} /> : !list.data.items.length ? (
        <EmptyState title={t("guard.ui.noProducts")}>{t("guard.ui.noProductsHint")}</EmptyState>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-zinc-500">
                <tr><th className="py-2 pr-3">{t("guard.ui.product")}</th><th className="py-2 pr-3">{t("guard.ui.brand")}</th><th className="py-2 pr-3">{t("guard.ui.score")}</th><th className="py-2 pr-3">{t("guard.ui.issues")}</th><th className="py-2">{t("guard.ui.lastChecked")}</th></tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {list.data.items.map((p) => (
                  <tr key={p.id} className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/40" onClick={() => setOpen(p.id)}>
                    <td className="max-w-md py-2 pr-3">
                      <div className="truncate font-medium text-zinc-900 dark:text-zinc-100">{p.name}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-400">{p.url}</div>
                    </td>
                    <td className="py-2 pr-3">{p.brand ?? "–"}</td>
                    <td className="py-2 pr-3"><Badge tone={scoreTone(p.score)}>{p.score ?? "–"}</Badge></td>
                    <td className="py-2 pr-3"><IssueChips issues={p.issues} /></td>
                    <td className="whitespace-nowrap py-2 text-xs text-zinc-500">{p.lastCheckedAt ? timeAgo(p.lastCheckedAt) : t("guard.ui.notYet")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center justify-end gap-2 text-xs text-zinc-500">
            <span>{offset + 1}–{Math.min(offset + limit, list.data.total)} / {list.data.total}</span>
            <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>‹</Button>
            <Button size="sm" disabled={offset + limit >= list.data.total} onClick={() => setOffset(offset + limit)}>›</Button>
          </div>
        </>
      )}
      {open && <ProductDetail siteId={siteId} productId={open} onClose={() => setOpen(null)} onChanged={onChanged} />}
    </Card>
  );
}

function NotificationsPanel({ siteId, version }: { siteId: string; version: unknown }) {
  const { t, timeAgo } = useFormat();
  const toast = useToast();
  const [tick, setTick] = useState(0);
  const list = useApi<{ items: Notification[]; unread: number }>(`/api/sites/${siteId}/notifications?limit=50`, { version: `${version}:${tick}`, pollMs: 60_000 });
  async function markAll() {
    try {
      await apiFetch(`/api/sites/${siteId}/notifications`, { method: "PATCH", json: { all: true } });
      setTick((x) => x + 1);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    }
  }
  return (
    <Card title={t("guard.ui.notifications")} subtitle={list.data ? t("guard.ui.unread", { count: list.data.unread }) : undefined}
      action={list.data?.unread ? <Button size="sm" onClick={markAll}>{t("guard.ui.markAllRead")}</Button> : null}>
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : !list.data ? <SkeletonCard lines={4} /> : !list.data.items.length ? (
        <EmptyState title={t("guard.ui.noNotifications")} />
      ) : (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {list.data.items.map((n) => (
            <li key={n.id} className={cx("py-3 text-sm", !n.readAt && "font-medium")}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={SEVERITY_TONE[n.severity] ?? "neutral"}>{t(`guard.notifyKind.${n.kind}`)}</Badge>
                <span className="text-zinc-900 dark:text-zinc-100">{n.title}</span>
                <span className="ml-auto text-xs font-normal text-zinc-500">{timeAgo(n.createdAt)}</span>
              </div>
              {n.body && <pre className="mt-1 whitespace-pre-wrap font-sans text-xs font-normal text-zinc-600 dark:text-zinc-400">{n.body}</pre>}
              <div className="mt-1 text-[11px] font-normal text-zinc-400">
                {n.deliveredAt ? t("guard.ui.delivered", { when: timeAgo(n.deliveredAt) }) : t("guard.ui.pendingDelivery", { when: timeAgo(n.deliverAfter) })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

type SettingsView = { engine: { configured: boolean }; nextWindow: { start: string; end: string } | null; lastRun: { status: string; createdAt: string; finishedAt: string | null; trigger: string; stats: Record<string, unknown> | null } | null; settings: { enabled: boolean } };

export function ProductsView() {
  const { siteId, version } = useSite();
  const { t, formatDate, timeAgo } = useFormat();
  const toast = useToast();
  const [tab, setTab] = useState<"products" | "brands" | "notifications" | "settings">("products");
  const [tick, setTick] = useState(0);
  const [running, setRunning] = useState(false);
  const v = `${version}:${tick}`;
  const summary = useApi<Summary>(`/api/sites/${siteId}/products/summary`, { version: v });
  const view = useApi<SettingsView>(`/api/sites/${siteId}/catalog/settings`, { version: v, pollMs: (d) => (d?.lastRun?.status === "running" ? 10_000 : 0) });
  const s = summary.data;
  const run = view.data?.lastRun;

  async function runNow() {
    setRunning(true);
    try {
      await apiFetch(`/api/sites/${siteId}/catalog/run`, { method: "POST", json: { minutes: 60 } });
      toast.push("success", t("guard.ui.runStarted"));
      setTick((x) => x + 1);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented label={t("guard.ui.sections")} value={tab} onChange={setTab} options={[
          { value: "products", label: t("guard.ui.products"), count: s?.status.active },
          { value: "brands", label: t("guard.ui.brands"), count: s?.brands.length },
          { value: "notifications", label: t("guard.ui.notifications") },
          { value: "settings", label: t("guard.ui.settings") },
        ]} />
        <div className="flex items-center gap-3 text-xs text-zinc-500">
          {run && <span>{t("guard.ui.lastRun")}: <Badge tone={run.status === "failed" ? "critical" : run.status === "running" ? "warning" : "good"}>{t(`guard.runStatus.${run.status}`)}</Badge> {timeAgo(run.createdAt)}</span>}
          {view.data?.nextWindow && <span>{t("guard.ui.nextWindow")}: {formatDate(view.data.nextWindow.start)}</span>}
          <Button size="sm" variant="primary" loading={running} disabled={!view.data?.engine.configured || run?.status === "running"} onClick={runNow} title={view.data && !view.data.engine.configured ? t("guard.ui.engineMissing") : undefined}>
            {t("guard.ui.runNow")}
          </Button>
        </div>
      </div>

      {view.data && !view.data.settings.enabled && tab !== "settings" && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          {t("guard.ui.disabledHint")} <button type="button" className="font-medium underline" onClick={() => setTab("settings")}>{t("guard.ui.openSettings")}</button>
        </div>
      )}

      {tab === "products" && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label={t("guard.ui.statProducts")} value={s ? (s.status.active ?? 0) : "…"} hint={s ? t("guard.ui.statChecked", { count: s.checked }) : null} />
            <Stat label={t("guard.ui.statScore")} value={s?.avgScore ?? "–"} />
            <Stat label={t("guard.ui.statOpen")} value={s ? s.openIssues.total : "…"} hint={s && <IssueChips issues={s.openIssues} />} />
            <Stat label={t("guard.ui.statVerifying")} value={s ? s.openIssues.verifying : "…"} hint={t("guard.ui.statVerifyingHint")} />
          </div>
          <ProductsList siteId={siteId} summary={s} version={v} onChanged={() => setTick((x) => x + 1)} />
        </>
      )}
      {tab === "brands" && <BrandsPanel siteId={siteId} version={v} />}
      {tab === "notifications" && <NotificationsPanel siteId={siteId} version={v} />}
      {tab === "settings" && <CatalogSettingsPanel siteId={siteId} onSaved={() => setTick((x) => x + 1)} />}
    </div>
  );
}
