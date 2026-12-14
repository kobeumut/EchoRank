"use client";

import { useState, type ReactNode } from "react";
import { Badge, Button, copyText, cx, EmptyState } from "./ui";
import { useFormat } from "./use-format";

// Visual report of a marketing run: the orchestrator fills the data with the visual report skill
// (src/lib/marketing/visual-report.ts); task and agent figures are counted here from the task graph.

type Level = "low" | "medium" | "high";
export type VisualReport = {
  headline: string; executiveSummary: string; health: "on_track" | "at_risk" | "blocked";
  kpis: { label: string; value: string; basis: "fact" | "target" | "assumption"; note?: string }[];
  channelMix: { channel: string; share: number; role?: string }[];
  roadmap: { phase: string; when?: string; items: string[] }[];
  highlights: { taskKey?: string; title: string; why: string }[];
  risks: { risk: string; impact: Level; likelihood: Level; mitigation?: string }[];
  decisions: string[];
  nextSteps: { action: string; owner?: string; when?: string }[];
  generatedAt: string; modelId: string; skill: string;
};
type TaskLite = { key: string; agent: string; title: string; status: string };

const HEALTH_TONE = { on_track: "good", at_risk: "warning", blocked: "critical" } as const;
const BASIS_CLASS = {
  fact: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  target: "bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300",
  assumption: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
};
const LEVELS: Level[] = ["low", "medium", "high"];
/** Validated categorical order (dataviz reference palette), light and dark steps; never cycled. */
const SERIES_LIGHT = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const SERIES_DARK = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const SERIES_CSS = [
  `.mvr{${SERIES_LIGHT.map((c, i) => `--s${i}:${c}`).join(";")}}`,
  `.dark .mvr{${SERIES_DARK.map((c, i) => `--s${i}:${c}`).join(";")}}`,
].join("");
const STATUS_ORDER = ["completed", "waiting_approval", "running", "ready", "pending", "waiting_children", "failed", "skipped", "cancelled"];
const STATUS_BAR: Record<string, string> = {
  completed: "bg-emerald-500", waiting_approval: "bg-amber-400", failed: "bg-red-500",
  running: "bg-indigo-400", ready: "bg-indigo-300", pending: "bg-zinc-300 dark:bg-zinc-600", waiting_children: "bg-zinc-300 dark:bg-zinc-600",
  skipped: "bg-zinc-200 dark:bg-zinc-700", cancelled: "bg-zinc-200 dark:bg-zinc-700",
};

/** Small icon button that copies text to the clipboard (e.g. a run's goal, to reuse it in a new run). */
export function CopyIconButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const { t } = useFormat();
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const title = state === "ok" ? t("shared.copied") : state === "fail" ? t("shared.copyFailed") : label;
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-live="polite"
      onClick={async (e) => {
        e.stopPropagation();
        setState((await copyText(text)) ? "ok" : "fail");
        setTimeout(() => setState("idle"), 1800);
      }}
      className={cx("inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200", state === "ok" && "text-emerald-600 dark:text-emerald-400", className)}
    >
      {state === "ok" ? (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden><path d="M4 10.5l4 4 8-9" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4" aria-hidden><rect x="7" y="7" width="10" height="10" rx="2" /><path d="M13 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" /></svg>
      )}
    </button>
  );
}

export function VisualReportPanel({ report, tasks, hasFinalReport, busy, onGenerate }: { report: VisualReport | null; tasks: TaskLite[]; hasFinalReport: boolean; busy: boolean; onGenerate: () => void }) {
  const { t, formatDate } = useFormat();
  if (!hasFinalReport) return <EmptyState icon="◔" title={t("marketing.visual.waitTitle")}>{t("marketing.visual.waitHint")}</EmptyState>;
  if (!report) {
    return (
      <EmptyState icon="◔" title={t("marketing.visual.emptyTitle")} action={<Button variant="primary" loading={busy} onClick={onGenerate}>{t("marketing.visual.generate")}</Button>}>
        {t("marketing.visual.emptyHint")}
      </EmptyState>
    );
  }
  return (
    <div className="mvr space-y-4">
      <style>{SERIES_CSS}</style>
      <section className="rounded-xl border border-zinc-200 bg-gradient-to-br from-indigo-50 via-white to-white p-5 dark:border-zinc-800 dark:from-indigo-950/50 dark:via-zinc-900 dark:to-zinc-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-3xl">
            <div className="text-xs font-medium uppercase tracking-wide text-indigo-600 dark:text-indigo-400">{t("marketing.visual.kicker")}</div>
            <h3 className="mt-1 text-xl font-semibold leading-snug">{report.headline}</h3>
            <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">{report.executiveSummary}</p>
          </div>
          <div className="flex flex-col items-end gap-2">
            <Badge tone={HEALTH_TONE[report.health]} icon>{t(`marketing.visual.health.${report.health}`)}</Badge>
            <Button size="sm" variant="ghost" loading={busy} onClick={onGenerate}>{t("marketing.visual.regenerate")}</Button>
          </div>
        </div>
        <p className="mt-3 text-xs text-zinc-400">{t("marketing.visual.meta", { date: formatDate(report.generatedAt), model: report.modelId })}</p>
      </section>

      {report.kpis.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {report.kpis.map((k, i) => (
            <div key={i} className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs text-zinc-500">{k.label}</span>
                <span className={cx("rounded px-1.5 py-0.5 text-[10px] font-medium", BASIS_CLASS[k.basis])}>{t(`marketing.visual.basis.${k.basis}`)}</span>
              </div>
              <div className="mt-1 text-2xl font-semibold tabular-nums">{k.value}</div>
              {k.note && <div className="mt-1 text-xs text-zinc-500">{k.note}</div>}
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {report.channelMix.length > 0 && <Panel title={t("marketing.visual.channelMix")}><ChannelMix items={report.channelMix} /></Panel>}
        <Panel title={t("marketing.visual.delivery")}><Delivery tasks={tasks} /></Panel>
      </div>

      {report.roadmap.length > 0 && (
        <Panel title={t("marketing.visual.roadmap")}>
          <ol className="grid gap-3" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(11rem, 1fr))` }}>
            {report.roadmap.map((p, i) => (
              <li key={i} className="relative rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-indigo-600 text-xs font-semibold text-white">{i + 1}</span>
                  <span className="text-sm font-semibold">{p.phase}</span>
                </div>
                {p.when && <div className="mt-1 text-xs text-indigo-600 dark:text-indigo-400">{p.when}</div>}
                <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-zinc-600 dark:text-zinc-300">{p.items.map((it, j) => <li key={j}>{it}</li>)}</ul>
              </li>
            ))}
          </ol>
        </Panel>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {report.highlights.length > 0 && (
          <Panel title={t("marketing.visual.highlights")}>
            <ul className="space-y-2">
              {report.highlights.map((h, i) => (
                <li key={i} className="flex gap-2 text-sm">
                  {h.taskKey && <code className="mt-0.5 shrink-0 rounded bg-zinc-100 px-1 text-xs text-zinc-500 dark:bg-zinc-800">{h.taskKey}</code>}
                  <span><span className="font-medium">{h.title}</span><span className="block text-xs text-zinc-500">{h.why}</span></span>
                </li>
              ))}
            </ul>
          </Panel>
        )}
        {report.risks.length > 0 && <Panel title={t("marketing.visual.risks")}><RiskMatrix risks={report.risks} /></Panel>}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {report.decisions.length > 0 && (
          <section className="rounded-xl border border-amber-300 bg-amber-50/60 p-4 dark:border-amber-800 dark:bg-amber-950/30">
            <h4 className="text-sm font-semibold">{t("marketing.visual.decisions")}</h4>
            <ul className="mt-2 space-y-1.5 text-sm">{report.decisions.map((d, i) => <li key={i} className="flex gap-2"><span className="text-amber-600" aria-hidden>!</span><span>{d}</span></li>)}</ul>
          </section>
        )}
        {report.nextSteps.length > 0 && (
          <Panel title={t("marketing.visual.nextSteps")}>
            <table className="w-full text-sm">
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {report.nextSteps.map((s, i) => (
                  <tr key={i}>
                    <td className="py-1.5 pr-3">{s.action}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-xs text-zinc-500">{s.owner}</td>
                    <td className="whitespace-nowrap py-1.5 text-xs text-zinc-500">{s.when}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
      </div>
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <h4 className="mb-3 text-sm font-semibold">{title}</h4>
      {children}
    </section>
  );
}

/** One stacked bar of shares with a legend; identity never by color alone (legend names + values). */
function ChannelMix({ items }: { items: VisualReport["channelMix"] }) {
  const { t } = useFormat();
  const total = items.reduce((s, c) => s + c.share, 0) || 1;
  return (
    <div>
      <div className="flex h-4 gap-[2px] overflow-hidden rounded" role="img" aria-label={t("marketing.visual.channelMix")}>
        {items.map((c, i) => <div key={i} title={`${c.channel}: ${c.share}%`} style={{ width: `${(c.share / total) * 100}%`, background: `var(--s${i})` }} />)}
      </div>
      <ul className="mt-3 space-y-1.5 text-sm">
        {items.map((c, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: `var(--s${i})` }} aria-hidden />
            <span className="min-w-0 flex-1"><span className="font-medium">{c.channel}</span>{c.role && <span className="block text-xs text-zinc-500">{c.role}</span>}</span>
            <span className="tabular-nums text-zinc-600 dark:text-zinc-300">{Math.round(c.share)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Task status bar and work per agent, counted from the task graph (no model involved). */
function Delivery({ tasks }: { tasks: TaskLite[] }) {
  const { t } = useFormat();
  const byStatus = STATUS_ORDER.map((s) => ({ s, n: tasks.filter((x) => x.status === s).length })).filter((x) => x.n > 0);
  const agents = [...new Set(tasks.map((x) => x.agent))].map((a) => ({ a, n: tasks.filter((x) => x.agent === a).length, done: tasks.filter((x) => x.agent === a && x.status === "completed").length })).sort((x, y) => y.n - x.n);
  const max = Math.max(1, ...agents.map((x) => x.n));
  const done = tasks.filter((x) => x.status === "completed").length;
  return (
    <div>
      <div className="flex items-baseline gap-2">
        <span className="text-2xl font-semibold tabular-nums">{tasks.length ? Math.round((done / tasks.length) * 100) : 0}%</span>
        <span className="text-xs text-zinc-500">{t("marketing.run.taskCount", { done, total: tasks.length })}</span>
      </div>
      <div className="mt-2 flex h-3 gap-[2px] overflow-hidden rounded">
        {byStatus.map(({ s, n }) => <div key={s} className={STATUS_BAR[s]} title={`${t(`marketing.status.${s}`)}: ${n}`} style={{ width: `${(n / Math.max(1, tasks.length)) * 100}%` }} />)}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-500">
        {byStatus.map(({ s, n }) => <li key={s} className="flex items-center gap-1"><span className={cx("h-2 w-2 rounded-sm", STATUS_BAR[s])} aria-hidden />{t(`marketing.status.${s}`)} {n}</li>)}
      </ul>
      <div className="mt-4 text-xs font-medium uppercase tracking-wide text-zinc-500">{t("marketing.visual.byAgent")}</div>
      <ul className="mt-2 space-y-1.5">
        {agents.map(({ a, n, done: d }) => (
          <li key={a} className="grid grid-cols-[8rem_1fr_2.5rem] items-center gap-2 text-xs" title={`${t(`marketing.agent.${a}`)}: ${d}/${n}`}>
            <span className="truncate text-zinc-600 dark:text-zinc-300">{t(`marketing.agent.${a}`)}</span>
            <span className="h-2 rounded-r bg-zinc-100 dark:bg-zinc-800"><span className="block h-2 rounded-r bg-indigo-500" style={{ width: `${(n / max) * 100}%` }} /></span>
            <span className="text-right tabular-nums text-zinc-500">{d}/{n}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 3×3 likelihood × impact grid with numbered risks, and the list below it. */
function RiskMatrix({ risks }: { risks: VisualReport["risks"] }) {
  const { t } = useFormat();
  const cellTone = (impact: number, likelihood: number) => {
    const score = impact + likelihood;
    return score >= 3 ? "bg-red-50 dark:bg-red-950/40" : score === 2 ? "bg-amber-50 dark:bg-amber-950/30" : "bg-zinc-50 dark:bg-zinc-800/40";
  };
  return (
    <div>
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <div className="flex items-center"><span className="text-[10px] uppercase tracking-wide text-zinc-400 [writing-mode:vertical-rl] rotate-180">{t("marketing.visual.impact")}</span></div>
        <div>
          <div className="grid grid-cols-3 gap-[2px]">
            {[...LEVELS].reverse().map((impact) => LEVELS.map((likelihood) => {
              const here = risks.map((r, i) => ({ r, i })).filter(({ r }) => r.impact === impact && r.likelihood === likelihood);
              return (
                <div key={`${impact}-${likelihood}`} className={cx("flex min-h-12 flex-wrap content-center items-center justify-center gap-1 rounded p-1", cellTone(LEVELS.indexOf(impact), LEVELS.indexOf(likelihood)))}>
                  {here.map(({ r, i }) => <span key={i} title={r.risk} className="flex h-6 w-6 items-center justify-center rounded-full bg-white text-xs font-semibold shadow-sm ring-2 ring-white dark:bg-zinc-900 dark:ring-zinc-900">{i + 1}</span>)}
                </div>
              );
            }))}
          </div>
          <div className="mt-1 grid grid-cols-3 text-center text-[10px] text-zinc-400">{LEVELS.map((l) => <span key={l}>{t(`marketing.visual.level.${l}`)}</span>)}</div>
          <div className="text-center text-[10px] uppercase tracking-wide text-zinc-400">{t("marketing.visual.likelihood")}</div>
        </div>
      </div>
      <ol className="mt-3 space-y-1.5 text-sm">
        {risks.map((r, i) => (
          <li key={i} className="flex gap-2">
            <span className="w-4 shrink-0 text-right text-xs font-semibold text-zinc-500">{i + 1}</span>
            <span className="min-w-0">{r.risk}{r.mitigation && <span className="block text-xs text-zinc-500">↳ {r.mitigation}</span>}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
