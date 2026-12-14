"use client";

import { useState } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, cx, EmptyState, ErrorState, inputBase, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

type Candidate = { domain: string; finalUrl?: string | null; score: number; source: string; signals: Record<string, unknown> };
type Brand = {
  id: string; brandKey: string; brandName: string; aliases: string[] | null; productCount: number; kinds: Record<string, number> | null;
  selected: boolean; compareEvery: string; discoveryStatus: string; officialDomain: string | null; domainConfidence: number | null;
  candidates: Candidate[] | null; lastComparedAt: string | null; nextCompareAt: string | null; indexedProducts: number; openDifferences: number;
};

const STATUS_TONE: Record<string, "good" | "warning" | "critical" | "neutral"> = { found: "good", overridden: "good", needs_review: "warning", not_found: "critical", searching: "warning", pending: "neutral" };
const FREQUENCIES = ["window", "daily", "weekly", "monthly"] as const;

function BrandRow({ siteId, brand, onChanged }: { siteId: string; brand: Brand; onChanged: () => void }) {
  const { t, timeAgo } = useFormat();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [domain, setDomain] = useState(brand.officialDomain ?? "");
  const [showCandidates, setShowCandidates] = useState(false);

  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    try {
      await apiFetch(`/api/sites/${siteId}/brands/${encodeURIComponent(brand.brandKey)}`, { method: "PATCH", json: body });
      onChanged();
      setEditing(false);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setBusy(false);
    }
  }

  const aliases = (brand.aliases ?? []).filter((a) => a !== brand.brandName);
  return (
    <tr className={cx(brand.selected && "bg-indigo-50/40 dark:bg-indigo-950/20")}>
      <td className="py-2 pr-3 align-top">
        <input type="checkbox" checked={brand.selected} disabled={busy} onChange={(e) => patch({ selected: e.target.checked })} aria-label={t("guard.brands.select", { brand: brand.brandName })} />
      </td>
      <td className="py-2 pr-3 align-top">
        <div className="font-medium text-zinc-900 dark:text-zinc-100">{brand.brandName}</div>
        {aliases.length > 0 && <div className="text-[11px] text-amber-700 dark:text-amber-300">{t("guard.brands.aliases", { list: aliases.join(", ") })}</div>}
      </td>
      <td className="py-2 pr-3 align-top tabular-nums">{brand.productCount}</td>
      <td className="py-2 pr-3 align-top">
        <div className="flex flex-wrap items-center gap-1">
          <Badge tone={STATUS_TONE[brand.discoveryStatus] ?? "neutral"}>{t(`guard.brands.status.${brand.discoveryStatus}`)}</Badge>
          {brand.officialDomain && <a href={brand.officialDomain} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-indigo-600 hover:underline">{brand.officialDomain.replace(/^https?:\/\//, "").replace(/\/$/, "")}</a>}
          {brand.domainConfidence != null && brand.discoveryStatus !== "overridden" && <span className="text-[11px] text-zinc-500">%{Math.round(brand.domainConfidence * 100)}</span>}
        </div>
        {!!brand.candidates?.length && (
          <button type="button" className="mt-1 text-[11px] text-indigo-600 hover:underline" onClick={() => setShowCandidates((s) => !s)}>
            {showCandidates ? t("guard.brands.hideCandidates") : t("guard.brands.showCandidates", { count: brand.candidates.length })}
          </button>
        )}
        {showCandidates && (
          <ul className="mt-1 space-y-1">
            {brand.candidates!.map((c) => (
              <li key={c.domain} className="flex flex-wrap items-center gap-1 text-[11px]">
                <span className="font-mono">{(c.finalUrl ?? c.domain).replace(/^https?:\/\//, "")}</span>
                <span className="text-zinc-500">%{Math.round(c.score * 100)} · {t(`guard.brands.source.${c.source}`)}</span>
                {Array.isArray(c.signals.gtinOverlap) && (c.signals.gtinOverlap as unknown[]).length > 0 && <Badge tone="good">{t("guard.brands.signal.gtin")}</Badge>}
                {c.signals.gs1PrefixOverlap === true && <Badge tone="good">{t("guard.brands.signal.gs1")}</Badge>}
                <Button size="sm" disabled={busy} onClick={() => patch({ officialDomain: c.finalUrl ?? c.domain })}>{t("guard.brands.use")}</Button>
              </li>
            ))}
          </ul>
        )}
        {editing ? (
          <div className="mt-1 flex gap-1">
            <input className={cx(inputBase, "w-56 py-1 text-xs")} placeholder="https://www.marka.com.tr" value={domain} onChange={(e) => setDomain(e.target.value)} />
            <Button size="sm" variant="primary" loading={busy} onClick={() => patch({ officialDomain: domain.trim() || null })}>{t("guard.ui.save")}</Button>
          </div>
        ) : (
          <button type="button" className="mt-1 block text-[11px] text-zinc-500 hover:underline" onClick={() => setEditing(true)}>{t("guard.brands.setDomain")}</button>
        )}
      </td>
      <td className="py-2 pr-3 align-top">
        <select className={cx(inputBase, "py-1 text-xs")} value={brand.compareEvery} disabled={busy} onChange={(e) => patch({ compareEvery: e.target.value })} aria-label={t("guard.brands.frequency")}>
          {FREQUENCIES.map((f) => <option key={f} value={f}>{t(`guard.brands.every.${f}`)}</option>)}
        </select>
      </td>
      <td className="py-2 pr-3 align-top text-xs text-zinc-500">
        <div>{brand.indexedProducts ? t("guard.brands.indexed", { count: brand.indexedProducts }) : "–"}</div>
        <div>{brand.lastComparedAt ? timeAgo(brand.lastComparedAt) : t("guard.ui.notYet")}</div>
      </td>
      <td className="py-2 align-top">{brand.openDifferences > 0 ? <Badge tone="serious">{brand.openDifferences}</Badge> : <span className="text-xs text-zinc-400">0</span>}</td>
    </tr>
  );
}

export function BrandsPanel({ siteId, version }: { siteId: string; version: unknown }) {
  const { t } = useFormat();
  const toast = useToast();
  const [tick, setTick] = useState(0);
  const [q, setQ] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const params = new URLSearchParams({ limit: "300" });
  if (q.trim()) params.set("q", q.trim());
  if (onlySelected) params.set("selected", "1");
  const list = useApi<{ items: Brand[]; total: number }>(`/api/sites/${siteId}/brands?${params}`, { version: `${version}:${tick}` });
  const settings = useApi<{ settings: { manufacturerCompare: { enabled: boolean } } }>(`/api/sites/${siteId}/catalog/settings`, { version });

  async function selectTop() {
    try {
      await apiFetch(`/api/sites/${siteId}/brands/select-top`, { method: "POST", json: { count: 10 } });
      setTick((x) => x + 1);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    }
  }

  return (
    <Card title={t("guard.brands.title")} subtitle={t("guard.brands.subtitle")} action={<Button size="sm" onClick={selectTop}>{t("guard.brands.selectTop", { count: 10 })}</Button>}>
      {settings.data && !settings.data.settings.manufacturerCompare.enabled && (
        <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">{t("guard.brands.disabled")}</p>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input className={cx(inputBase, "w-56")} placeholder={t("guard.ui.search")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("guard.ui.search")} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} />{t("guard.brands.onlySelected")}</label>
      </div>
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : !list.data ? <SkeletonCard lines={6} /> : !list.data.items.length ? (
        <EmptyState title={t("guard.brands.empty")}>{t("guard.brands.emptyHint")}</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-zinc-500">
              <tr>
                <th className="py-2 pr-3"><span className="sr-only">{t("guard.brands.compare")}</span></th>
                <th className="py-2 pr-3">{t("guard.ui.brand")}</th>
                <th className="py-2 pr-3">{t("guard.ui.statProducts")}</th>
                <th className="py-2 pr-3">{t("guard.brands.site")}</th>
                <th className="py-2 pr-3">{t("guard.brands.frequency")}</th>
                <th className="py-2 pr-3">{t("guard.brands.lastCompare")}</th>
                <th className="py-2">{t("guard.brands.differences")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {list.data.items.map((b) => <BrandRow key={b.id} siteId={siteId} brand={b} onChanged={() => setTick((x) => x + 1)} />)}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-[11px] text-zinc-500">{t("guard.ui.odbl")}</p>
    </Card>
  );
}
