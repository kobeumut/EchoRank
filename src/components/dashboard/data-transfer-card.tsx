"use client";

import { useRef, useState } from "react";
import { ApiError, apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, ErrorState, Segmented, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

type Policy = "keep" | "replace" | "skip";
type Counts = { created: number; updated: number; kept: number; skipped: number; failed: number };
type SiteReport = { id: string; url: string; title: string; match: "new" | "id" | "url"; existing: { id: string; url: string; title: string } | null; counts: Counts };
type Report = { app: string | null; exportedAt: string | null; rows: number; sites: SiteReport[]; models: { model: string; counts: Counts }[]; totals: Counts; ignored: number; errors: string[] };
type Job = { id: string; state: "uploading" | "analyzing" | "ready" | "importing" | "done" | "failed"; received: number; processed: number; total: number; analysis: Report | null; result: Report | null; error: string | null };

/** Under the 10 MB a request body may have behind the Next.js proxy (see MAX_CHUNK_BYTES on the server). */
const CHUNK_BYTES = 4 * 1024 * 1024;
const BASE = "/api/settings/data/import";
const MODEL_LABELS: Record<string, string> = { AppSetting: "settings.data.model.AppSetting", ApiToken: "settings.data.model.ApiToken", AgentDevice: "settings.data.model.AgentDevice" };
const ERROR_KEYS = new Set(["invalid_file", "incomplete_file", "unsupported_version", "too_large", "cancelled", "internal"]);

function ProgressBar({ value, label }: { value: number; label: string }) {
  const percent = Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-xs text-zinc-600 dark:text-zinc-400">
        <span>{label}</span>
        <span className="tabular-nums">{percent}%</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
        <div className="h-full rounded-full bg-indigo-600 transition-[width] duration-300" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** One site or server-wide model in the analysis, with the choice of what to do with it. */
function ChoiceRow({ title, detail, here, counts, value, onChange }: { title: string; detail?: string; here: boolean; counts: Counts; value: Policy; onChange: (policy: Policy) => void }) {
  const { t, intlLocale } = useFormat();
  const number = (n: number) => n.toLocaleString(intlLocale);
  const options: { value: Policy; label: string }[] = here
    ? [
        { value: "keep", label: t("settings.data.choice.keep") },
        { value: "replace", label: t("settings.data.choice.replace") },
        { value: "skip", label: t("settings.data.choice.skip") },
      ]
    : [
        { value: "keep", label: t("settings.data.choice.import") },
        { value: "skip", label: t("settings.data.choice.skip") },
      ];
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{title}</span>
          <Badge tone={here ? "warning" : "good"}>{here ? t("settings.data.badge.here") : t("settings.data.badge.new")}</Badge>
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
          {detail && <span className="truncate">{detail}</span>}
          <span>{t("settings.data.rowCounts", { fresh: number(counts.created), here: number(counts.kept) })}</span>
        </div>
      </div>
      <Segmented label={t("settings.data.choice.label", { name: title })} value={value} options={options} onChange={onChange} />
    </li>
  );
}

function Totals({ report }: { report: Report }) {
  const { t, intlLocale } = useFormat();
  const number = (n: number) => n.toLocaleString(intlLocale);
  const entries: [keyof Counts, "good" | "neutral" | "critical"][] = [
    ["created", "good"],
    ["updated", "good"],
    ["kept", "neutral"],
    ["skipped", "neutral"],
    ["failed", "critical"],
  ];
  return (
    <div className="flex flex-wrap gap-2">
      {entries
        .filter(([kind]) => report.totals[kind] > 0 || kind === "created")
        .map(([kind, tone]) => (
          <Badge key={kind} tone={tone}>
            {t(`settings.data.result.${kind}`, { count: number(report.totals[kind]) })}
          </Badge>
        ))}
    </div>
  );
}

export function DataTransferCard() {
  const { t, formatDate, intlLocale } = useFormat();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  const [upload, setUpload] = useState<{ name: string; sent: number; size: number } | null>(null);
  const [choices, setChoices] = useState<Record<string, Policy>>({});
  const [starting, setStarting] = useState(false);
  const status = useApi<{ job: Job | null }>(BASE, { pollMs: (data) => (data?.job && (data.job.state === "analyzing" || data.job.state === "importing") ? 1000 : 0) });

  if (status.loading) return <SkeletonCard lines={3} />;
  if (status.error) return <ErrorState error={status.error} onRetry={() => void status.reload()} />;
  // An upload this page did not start cannot be continued (the file is gone with the page that had it).
  const job = status.data?.job && !(status.data.job.state === "uploading" && !upload) ? status.data.job : null;
  const number = (n: number) => n.toLocaleString(intlLocale);

  async function sendChunk(id: string, offset: number, part: Blob) {
    for (let attempt = 0; ; attempt++) {
      try {
        await apiFetch(`${BASE}/${id}?offset=${offset}&length=${part.size}`, { method: "PUT", body: part, headers: { "content-type": "application/octet-stream" } });
        return;
      } catch (err) {
        // The server keeps what it has: a chunk lost on the way can simply be sent again.
        if (attempt >= 3 || (err instanceof ApiError && err.status !== 409 && err.status < 500)) throw err;
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }

  async function startUpload(file: File) {
    if (!file.size) {
      toast.push("error", t("settings.data.error.invalid_file"));
      return;
    }
    cancelled.current = false;
    setChoices({});
    setUpload({ name: file.name, sent: 0, size: file.size });
    let id: string | null = null;
    try {
      id = (await apiFetch<{ job: Job }>(BASE, { method: "POST" })).job.id;
      for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
        if (cancelled.current) break;
        const part = file.slice(offset, offset + CHUNK_BYTES);
        await sendChunk(id, offset, part);
        setUpload({ name: file.name, sent: offset + part.size, size: file.size });
      }
      if (cancelled.current) await apiFetch(`${BASE}/${id}`, { method: "DELETE" }).catch(() => {});
      else await apiFetch(`${BASE}/${id}/analyze`, { method: "POST", json: { size: file.size } });
    } catch (err) {
      toast.push("error", errorMessage(err, t));
      if (id) await apiFetch(`${BASE}/${id}`, { method: "DELETE" }).catch(() => {});
    } finally {
      await status.reload();
      setUpload(null);
    }
  }

  async function run(current: Job) {
    setStarting(true);
    const decisions = { sites: {} as Record<string, Policy>, models: {} as Record<string, Policy> };
    for (const [key, value] of Object.entries(choices)) {
      const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      if (kind === "site") decisions.sites[id] = value;
      else decisions.models[id] = value;
    }
    try {
      await apiFetch(`${BASE}/${current.id}/run`, { method: "POST", json: decisions });
      await status.reload();
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setStarting(false);
    }
  }

  async function close(current: Job) {
    try {
      await apiFetch(`${BASE}/${current.id}`, { method: "DELETE" });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) toast.push("error", errorMessage(err, t));
    }
    setChoices({});
    await status.reload();
  }

  const analysis = job?.state === "ready" ? job.analysis : null;
  const conflictKeys = analysis ? [...analysis.sites.filter((site) => site.match !== "new").map((site) => `site:${site.id}`), ...analysis.models.filter((entry) => entry.counts.kept > 0).map((entry) => `model:${entry.model}`)] : [];
  const bulk = conflictKeys.length > 1 && conflictKeys.every((key) => (choices[key] ?? "keep") === (choices[conflictKeys[0]] ?? "keep")) ? (choices[conflictKeys[0]] ?? "keep") : null;

  return (
    <Card title={t("settings.data.title")} subtitle={t("settings.data.subtitle")}>
      <div className="space-y-6">
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t("settings.data.export.title")}</h3>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("settings.data.export.body")}</p>
          <a
            href="/api/settings/data/export"
            download
            className="inline-flex items-center justify-center rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium text-zinc-800 transition-colors hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
          >
            {t("settings.data.export.button")}
          </a>
          <p className="text-xs text-zinc-500">{t("settings.data.export.note")}</p>
        </section>

        <section className="space-y-3 border-t border-zinc-200 pt-5 dark:border-zinc-800">
          <h3 className="text-sm font-semibold">{t("settings.data.import.title")}</h3>

          {!job && !upload && (
            <>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">{t("settings.data.import.body")}</p>
              <input
                ref={input}
                type="file"
                accept=".gz,application/gzip"
                className="sr-only"
                aria-label={t("settings.data.import.choose")}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void startUpload(file);
                }}
              />
              <Button onClick={() => input.current?.click()}>{t("settings.data.import.choose")}</Button>
            </>
          )}

          {upload && (
            <div className="space-y-3">
              <ProgressBar value={upload.sent / upload.size} label={t("settings.data.import.uploading", { name: upload.name })} />
              <Button size="sm" variant="ghost" onClick={() => (cancelled.current = true)}>
                {t("settings.cli.cancel")}
              </Button>
            </div>
          )}

          {!upload && job && (job.state === "analyzing" || job.state === "importing") && (
            <div className="space-y-3">
              <ProgressBar
                value={job.total ? job.processed / job.total : 0}
                label={t(job.state === "analyzing" ? "settings.data.import.analyzing" : "settings.data.import.importing", { done: number(job.processed), total: number(job.total) })}
              />
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" variant="ghost" onClick={() => void close(job)}>
                  {t("settings.cli.cancel")}
                </Button>
                {job.state === "importing" && <span className="text-xs text-zinc-500">{t("settings.data.import.cancelNote")}</span>}
              </div>
            </div>
          )}

          {!upload && job && analysis && (
            <div className="space-y-4">
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                {t("settings.data.import.file", { rows: number(analysis.rows), version: analysis.app ?? "?", date: analysis.exportedAt ? formatDate(analysis.exportedAt) : "?" })}
              </p>
              {analysis.totals.failed + analysis.ignored > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                  {t("settings.data.import.unreadable", { count: number(analysis.totals.failed + analysis.ignored) })}
                </div>
              )}

              {conflictKeys.length > 0 && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/40">
                  <p className="text-sm text-amber-900 dark:text-amber-200">{t("settings.data.import.conflicts", { count: number(conflictKeys.length) })}</p>
                  <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-900/90 dark:text-amber-200/90">
                    <li>{t("settings.data.help.keep")}</li>
                    <li>{t("settings.data.help.replace")}</li>
                    <li>{t("settings.data.help.skip")}</li>
                  </ul>
                  {conflictKeys.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span className="text-xs font-medium text-amber-900 dark:text-amber-200">{t("settings.data.import.all")}</span>
                      <Segmented
                        label={t("settings.data.import.all")}
                        value={(bulk ?? "") as Policy}
                        options={[
                          { value: "keep", label: t("settings.data.choice.keep") },
                          { value: "replace", label: t("settings.data.choice.replace") },
                          { value: "skip", label: t("settings.data.choice.skip") },
                        ]}
                        onChange={(policy) => setChoices((prev) => ({ ...prev, ...Object.fromEntries(conflictKeys.map((key) => [key, policy])) }))}
                      />
                    </div>
                  )}
                </div>
              )}

              {analysis.sites.length + analysis.models.length === 0 ? (
                <p className="text-sm text-zinc-500">{t("settings.data.import.empty")}</p>
              ) : (
                <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {analysis.sites.map((site) => (
                    <ChoiceRow
                      key={site.id}
                      title={site.title || site.url}
                      detail={site.match === "url" ? t("settings.data.sameUrl", { url: site.url }) : site.url}
                      here={site.match !== "new"}
                      counts={site.counts}
                      value={choices[`site:${site.id}`] ?? "keep"}
                      onChange={(policy) => setChoices((prev) => ({ ...prev, [`site:${site.id}`]: policy }))}
                    />
                  ))}
                  {analysis.models.map((entry) => (
                    <ChoiceRow
                      key={entry.model}
                      title={MODEL_LABELS[entry.model] ? t(MODEL_LABELS[entry.model]) : entry.model}
                      here={entry.counts.kept > 0}
                      counts={entry.counts}
                      value={choices[`model:${entry.model}`] ?? "keep"}
                      onChange={(policy) => setChoices((prev) => ({ ...prev, [`model:${entry.model}`]: policy }))}
                    />
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-2">
                <Button variant="primary" loading={starting} onClick={() => void run(job)}>
                  {t("settings.data.import.start")}
                </Button>
                <Button variant="ghost" disabled={starting} onClick={() => void close(job)}>
                  {t("settings.cli.cancel")}
                </Button>
              </div>
            </div>
          )}

          {!upload && job?.state === "done" && job.result && (
            <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/30">
              <p className="text-sm font-medium">{t("settings.data.result.title")}</p>
              <Totals report={job.result} />
              {job.result.totals.failed > 0 && (
                <div className="space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                  <p>{t("settings.data.result.failedNote")}</p>
                  <ul className="list-disc pl-5 font-mono">
                    {[...new Set(job.result.errors)].map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
              <Button size="sm" variant="ghost" onClick={() => void close(job)}>
                {t("settings.data.result.close")}
              </Button>
            </div>
          )}

          {!upload && job?.state === "failed" && (
            <div className="space-y-3 rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-900/60 dark:bg-red-950/30">
              <p className="text-sm text-red-900 dark:text-red-200">{t(`settings.data.error.${job.error && ERROR_KEYS.has(job.error) ? job.error : "internal"}`)}</p>
              <Button size="sm" variant="ghost" onClick={() => void close(job)}>
                {t("settings.data.result.close")}
              </Button>
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}
