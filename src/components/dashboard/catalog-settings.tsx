"use client";

import { useState, type ReactNode } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, cx, ErrorState, Field, inputBase, inputClass, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const SEVERITIES = ["critical", "major", "minor"] as const;
const CHANNELS = ["in_app", "nextcloud_talk", "nextcloud_notify", "email", "webhook"] as const;
const PRIORITIES = ["urgent", "high", "normal", "low"] as const;

type Window = { id: string; days: string[]; start: string; durationMinutes: number };
type Settings = {
  enabled: boolean; profile: string; productSitemap: string | null;
  crawl: { rate: "auto" | "fixed"; maxRps: number; fixedRps: number | null; rotationDays: number };
  schedule: { timezone: string; mode: "windows" | "continuous"; windows: Window[]; jobs: { discovery: boolean; productCheck: boolean; manufacturer: boolean; siteAudit: string | false }; verifyOutsideWindow: boolean };
  checks: Record<string, boolean>;
  compliance: { provider: string; dify: { enabled: boolean; baseUrl: string | null; datasetId: string | null; searchMethod: string; topK: number; scoreThreshold: number; kbVersion: number; perWindowBudget: number } };
  manufacturerCompare: { enabled: boolean; sources: string[]; autoAcceptDomainScore: number; perWindowBudget: number; llm: { transport: string; provider: string } };
  notify: { instant: string[]; digest: { daily: string[]; weekly: string[]; dailyAt: string; weeklyDay: string }; quietHours: { enabled: boolean; start: string; end: string }; channels: string[]; muteHours: number; talk: { roomName: string; roomToken: string | null }; notifyUsers: string[]; emailRecipients: string[]; webhookUrl: string | null; publicUrl: string | null };
  tasks: { enabled: boolean; provider: string; minSeverity: string; projectId: number | null; projectTitle: string | null; priorityMap: Record<string, string>; dueDays: Record<string, number | null>; pollMinutes: number };
  nextcloud: { url: string | null; user: string | null };
};
type View = {
  settings: Settings;
  secrets: { nextcloudAppPassword: boolean; nextcloudWebhookSecret: boolean; difyApiKey: boolean };
  endpoints: { nextcloud: { value: string; trusted: boolean; ok: boolean; reason: string | null } | null; dify: { value: string; trusted: boolean; ok: boolean; reason: string | null } | null };
  engine: { configured: boolean };
  capacity: { rps: number; products: number; minutesPerWeek: number; pagesPerWeek: number; fullPassDays: number | null };
};
type NcTest = { ok: boolean; error?: string; version?: string; provider?: string | null; workhub?: { version: string; taskBackend: string; projects: boolean } | null; deck?: { version: string; webhookEvents: boolean } | null; talk?: { available: boolean; roomName: string; room: { token: string; displayName: string } | null; error: string | null }; adminNotifications?: boolean; project?: { id: number; url: string | null } | null; projectError?: string | null };
type SearchResult = { sentence: string; records: { score: number; content: string; documentName: string | null }[]; verdict: { verdict: string; reason: string; quotes: { quote: string; documentName: string | null }[] } | null };

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return (
    <label className="flex items-center gap-2 text-sm text-zinc-800 dark:text-zinc-200">
      <input type="checkbox" className="h-4 w-4" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function Multi({ values, options, onChange, render }: { values: string[]; options: readonly string[]; onChange: (v: string[]) => void; render: (v: string) => ReactNode }) {
  return (
    <div className="flex flex-wrap gap-3">
      {options.map((o) => (
        <Toggle key={o} checked={values.includes(o)} label={render(o)} onChange={(on) => onChange(on ? [...values, o] : values.filter((x) => x !== o))} />
      ))}
    </div>
  );
}

const lines = (v: string) => v.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);

export function CatalogSettingsPanel({ siteId, onSaved }: { siteId: string; onSaved: () => void }) {
  const { t, intlLocale } = useFormat();
  const toast = useToast();
  const [tick, setTick] = useState(0);
  const view = useApi<View>(`/api/sites/${siteId}/catalog/settings`, { version: tick });
  const [s, setS] = useState<Settings | null>(null);
  const [secrets, setSecrets] = useState<{ nextcloudAppPassword: string; difyApiKey: string }>({ nextcloudAppPassword: "", difyApiKey: "" });
  const [saving, setSaving] = useState(false);
  const [ncTest, setNcTest] = useState<NcTest | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Empty until edited: the webhook then uses the address links carry (the usual case, a public HTTPS address).
  const [callbackBase, setCallbackBase] = useState("");
  const [query, setQuery] = useState({ text: "", kind: "supplement", judge: false });
  const [search, setSearch] = useState<SearchResult | null>(null);

  // New server data (first load or after saving): reset the form (state adjustment during render, no effect).
  const [loaded, setLoaded] = useState<View | undefined>(undefined);
  if (view.data && view.data !== loaded) {
    setLoaded(view.data);
    const next = structuredClone(view.data.settings);
    // Not set yet: offer the address this dashboard is open at, so links in messages lead back here once saved.
    if (!next.notify.publicUrl && typeof window !== "undefined") next.notify.publicUrl = window.location.origin;
    setS(next);
  }

  if (view.error) return <ErrorState error={view.error} onRetry={view.reload} />;
  if (!view.data || !s) return <SkeletonCard lines={10} />;
  const v = view.data;
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setS({ ...s, [key]: value });

  async function save() {
    setSaving(true);
    try {
      const secretPatch: Record<string, string> = {};
      if (secrets.nextcloudAppPassword.trim()) secretPatch.nextcloudAppPassword = secrets.nextcloudAppPassword.trim();
      if (secrets.difyApiKey.trim()) secretPatch.difyApiKey = secrets.difyApiKey.trim();
      await apiFetch(`/api/sites/${siteId}/catalog/settings`, { method: "PATCH", json: { settings: s, ...(Object.keys(secretPatch).length ? { secrets: secretPatch } : {}) } });
      setSecrets({ nextcloudAppPassword: "", difyApiKey: "" });
      toast.push("success", t("guard.ui.saved"));
      setTick((x) => x + 1);
      onSaved();
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setSaving(false);
    }
  }

  async function action<T>(key: string, fn: () => Promise<T>, done: (r: T) => void) {
    setBusy(key);
    try {
      done(await fn());
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setBusy(null);
    }
  }

  const updateWindow = (i: number, patch: Partial<Window>) => set("schedule", { ...s.schedule, windows: s.schedule.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) });
  const endpointHint = (e: View["endpoints"]["nextcloud"]) => !e ? null : e.ok ? (e.trusted ? t("guard.settings.trustedOrigin") : null) : <span className="text-red-600">{t("guard.settings.untrusted", { origin: (() => { try { return new URL(e.value).origin; } catch { return e.value; } })() })}</span>;

  return (
    <div className="space-y-6">
      <Card title={t("guard.settings.general")} action={<Toggle checked={s.enabled} onChange={(x) => set("enabled", x)} label={<span className="font-medium">{t("guard.settings.enabled")}</span>} />}>
        {!v.engine.configured && <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">{t("guard.ui.engineMissing")}</p>}
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t("guard.settings.sitemap")} hint={t("guard.settings.sitemapHint")}>
            <input className={inputClass} value={s.productSitemap ?? ""} placeholder="https://shop.example.com/xml/sitemap/product.xml" onChange={(e) => set("productSitemap", e.target.value.trim() || null)} />
          </Field>
          <Field label={t("guard.settings.rate")} hint={s.crawl.rate === "auto" ? t("guard.settings.rateAutoHint") : undefined}>
            <div className="flex gap-2">
              <select className={inputBase} value={s.crawl.rate} onChange={(e) => set("crawl", { ...s.crawl, rate: e.target.value as "auto" | "fixed", fixedRps: e.target.value === "fixed" ? s.crawl.fixedRps ?? 1 : s.crawl.fixedRps })}>
                <option value="auto">{t("guard.settings.rateAuto")}</option>
                <option value="fixed">{t("guard.settings.rateFixed")}</option>
              </select>
              {s.crawl.rate === "fixed" ? (
                <input type="number" min={0.1} max={10} step={0.1} className={cx(inputBase, "w-24")} value={s.crawl.fixedRps ?? 1} onChange={(e) => set("crawl", { ...s.crawl, fixedRps: Number(e.target.value) })} aria-label={t("guard.settings.rps")} />
              ) : (
                <input type="number" min={0.5} max={10} step={0.5} className={cx(inputBase, "w-24")} value={s.crawl.maxRps} onChange={(e) => set("crawl", { ...s.crawl, maxRps: Number(e.target.value) })} aria-label={t("guard.settings.maxRps")} title={t("guard.settings.maxRps")} />
              )}
            </div>
          </Field>
          <Field label={t("guard.settings.rotation")}>
            <input type="number" min={1} max={90} className={inputClass} value={s.crawl.rotationDays} onChange={(e) => set("crawl", { ...s.crawl, rotationDays: Number(e.target.value) })} />
          </Field>
          <Field label={t("guard.settings.checks")}>
            <Multi values={Object.entries(s.checks).filter(([, on]) => on).map(([k]) => k)} options={Object.keys(s.checks)} render={(k) => t(`guard.settings.check.${k}`)} onChange={(on) => set("checks", Object.fromEntries(Object.keys(s.checks).map((k) => [k, on.includes(k)])))} />
          </Field>
        </div>
      </Card>

      <Card title={t("guard.settings.schedule")} subtitle={t("guard.settings.capacity", { pages: v.capacity.pagesPerWeek.toLocaleString(intlLocale), days: v.capacity.fullPassDays ?? "–", rps: v.capacity.rps.toFixed(1), products: v.capacity.products })}>
        <div className="grid gap-4 md:grid-cols-3">
          <Field label={t("guard.settings.mode")}>
            <select className={inputClass} value={s.schedule.mode} onChange={(e) => set("schedule", { ...s.schedule, mode: e.target.value as "windows" | "continuous" })}>
              <option value="windows">{t("guard.settings.modeWindows")}</option>
              <option value="continuous">{t("guard.settings.modeContinuous")}</option>
            </select>
          </Field>
          <Field label={t("guard.settings.timezone")}>
            <input className={inputClass} value={s.schedule.timezone} onChange={(e) => set("schedule", { ...s.schedule, timezone: e.target.value })} />
          </Field>
          <Field label={t("guard.settings.siteAudit")}>
            <select className={inputClass} value={s.schedule.jobs.siteAudit || ""} onChange={(e) => set("schedule", { ...s.schedule, jobs: { ...s.schedule.jobs, siteAudit: e.target.value || false } })}>
              <option value="">{t("guard.settings.never")}</option>
              {DAYS.map((d) => <option key={d} value={d}>{t(`guard.day.${d}`)}</option>)}
            </select>
          </Field>
        </div>
        {s.schedule.mode === "windows" && (
          <div className="mt-4 space-y-2">
            {s.schedule.windows.map((w, i) => (
              <div key={i} className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                <div className="flex flex-wrap gap-1">
                  {DAYS.map((d) => (
                    <button key={d} type="button" onClick={() => updateWindow(i, { days: w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d] })}
                      className={cx("rounded px-2 py-1 text-xs", w.days.includes(d) ? "bg-indigo-600 text-white" : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300")}>
                      {t(`guard.dayShort.${d}`)}
                    </button>
                  ))}
                </div>
                <label className="flex items-center gap-1 text-sm">{t("guard.settings.start")}<input type="time" className={inputBase} value={w.start} onChange={(e) => updateWindow(i, { start: e.target.value })} /></label>
                <label className="flex items-center gap-1 text-sm">{t("guard.settings.duration")}<input type="number" min={15} max={1440} step={15} className={cx(inputBase, "w-24")} value={w.durationMinutes} onChange={(e) => updateWindow(i, { durationMinutes: Number(e.target.value) })} />{t("guard.settings.minutes")}</label>
                <Button size="sm" variant="ghost" onClick={() => set("schedule", { ...s.schedule, windows: s.schedule.windows.filter((_, j) => j !== i) })}>{t("guard.settings.remove")}</Button>
              </div>
            ))}
            <Button size="sm" onClick={() => set("schedule", { ...s.schedule, windows: [...s.schedule.windows, { id: `w${Date.now().toString(36).slice(-5)}`, days: [...DAYS], start: "03:00", durationMinutes: 60 }] })}>{t("guard.settings.addWindow")}</Button>
          </div>
        )}
        <div className="mt-4 flex flex-wrap gap-4">
          <Toggle checked={s.schedule.jobs.discovery} onChange={(x) => set("schedule", { ...s.schedule, jobs: { ...s.schedule.jobs, discovery: x } })} label={t("guard.settings.job.discovery")} />
          <Toggle checked={s.schedule.jobs.productCheck} onChange={(x) => set("schedule", { ...s.schedule, jobs: { ...s.schedule.jobs, productCheck: x } })} label={t("guard.settings.job.productCheck")} />
          <Toggle checked={s.schedule.jobs.manufacturer} onChange={(x) => set("schedule", { ...s.schedule, jobs: { ...s.schedule.jobs, manufacturer: x } })} label={t("guard.settings.job.manufacturer")} />
          <Toggle checked={s.schedule.verifyOutsideWindow} onChange={(x) => set("schedule", { ...s.schedule, verifyOutsideWindow: x })} label={t("guard.settings.verifyOutside")} />
        </div>
      </Card>

      <Card title={t("guard.settings.notifications")} action={<Button size="sm" loading={busy === "testNotify"} onClick={() => action("testNotify", () => apiFetch<{ deliveries: { channel: string; status: string; detail: string }[] }>(`/api/sites/${siteId}/notifications/test`, { method: "POST" }), (r) => toast.push(r.deliveries.every((d) => d.status === "sent") ? "success" : "error", r.deliveries.map((d) => `${t(`guard.channel.${d.channel}`)}: ${d.status} (${d.detail})`).join(" · ") || t("guard.settings.noChannels")))}>{t("guard.settings.sendTest")}</Button>}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t("guard.settings.channels")}>
            <Multi values={s.notify.channels} options={CHANNELS} render={(c) => t(`guard.channel.${c}`)} onChange={(x) => set("notify", { ...s.notify, channels: x })} />
          </Field>
          <Field label={t("guard.settings.talkRoom")} hint={t("guard.settings.talkRoomHint")}>
            <input className={inputClass} value={s.notify.talk.roomName} onChange={(e) => set("notify", { ...s.notify, talk: { ...s.notify.talk, roomName: e.target.value, roomToken: null } })} />
          </Field>
          <Field label={t("guard.settings.instant")}>
            <Multi values={s.notify.instant} options={SEVERITIES} render={(x) => t(`guard.task.severity.${x}`)} onChange={(x) => set("notify", { ...s.notify, instant: x })} />
          </Field>
          <Field label={t("guard.settings.quietHours")}>
            <div className="flex flex-wrap items-center gap-2">
              <Toggle checked={s.notify.quietHours.enabled} onChange={(x) => set("notify", { ...s.notify, quietHours: { ...s.notify.quietHours, enabled: x } })} label="" />
              <input type="time" className={inputBase} value={s.notify.quietHours.start} onChange={(e) => set("notify", { ...s.notify, quietHours: { ...s.notify.quietHours, start: e.target.value } })} />
              <span>–</span>
              <input type="time" className={inputBase} value={s.notify.quietHours.end} onChange={(e) => set("notify", { ...s.notify, quietHours: { ...s.notify.quietHours, end: e.target.value } })} />
            </div>
          </Field>
          <Field label={t("guard.settings.dailyDigest")}>
            <div className="flex flex-wrap items-center gap-3">
              <Multi values={s.notify.digest.daily} options={SEVERITIES} render={(x) => t(`guard.task.severity.${x}`)} onChange={(x) => set("notify", { ...s.notify, digest: { ...s.notify.digest, daily: x } })} />
              <input type="time" className={inputBase} value={s.notify.digest.dailyAt} onChange={(e) => set("notify", { ...s.notify, digest: { ...s.notify.digest, dailyAt: e.target.value } })} />
            </div>
          </Field>
          <Field label={t("guard.settings.weeklyDigest")}>
            <div className="flex flex-wrap items-center gap-3">
              <Multi values={s.notify.digest.weekly} options={SEVERITIES} render={(x) => t(`guard.task.severity.${x}`)} onChange={(x) => set("notify", { ...s.notify, digest: { ...s.notify.digest, weekly: x } })} />
              <select className={inputBase} value={s.notify.digest.weeklyDay} onChange={(e) => set("notify", { ...s.notify, digest: { ...s.notify.digest, weeklyDay: e.target.value } })}>
                {DAYS.map((d) => <option key={d} value={d}>{t(`guard.day.${d}`)}</option>)}
              </select>
            </div>
          </Field>
          <Field label={t("guard.settings.publicUrl")} hint={t("guard.settings.publicUrlHint")}>
            <input type="url" className={inputClass} value={s.notify.publicUrl ?? ""} placeholder="https://echorank.example.com" onChange={(e) => set("notify", { ...s.notify, publicUrl: e.target.value.trim() || null })} />
          </Field>
          <Field label={t("guard.settings.notifyUsers")} hint={t("guard.settings.listHint")}>
            <input className={inputClass} value={s.notify.notifyUsers.join(", ")} onChange={(e) => set("notify", { ...s.notify, notifyUsers: lines(e.target.value) })} />
          </Field>
          <Field label={t("guard.settings.emails")} hint={t("guard.settings.listHint")}>
            <input className={inputClass} value={s.notify.emailRecipients.join(", ")} onChange={(e) => set("notify", { ...s.notify, emailRecipients: lines(e.target.value) })} />
          </Field>
        </div>
      </Card>

      <Card title={t("guard.settings.nextcloud")} subtitle={t("guard.settings.nextcloudHint")}
        action={<Button size="sm" loading={busy === "nc"} onClick={() => action("nc", () => apiFetch<NcTest>(`/api/sites/${siteId}/integrations/nextcloud/test`, { method: "POST" }), setNcTest)}>{t("guard.settings.testConnection")}</Button>}>
        <div className="grid gap-4 md:grid-cols-3">
          <Field label={t("guard.settings.ncUrl")} hint={endpointHint(v.endpoints.nextcloud)}>
            <input className={inputClass} value={s.nextcloud.url ?? ""} placeholder="http://localhost:18081" onChange={(e) => set("nextcloud", { ...s.nextcloud, url: e.target.value.trim() || null })} />
          </Field>
          <Field label={t("guard.settings.ncUser")}>
            <input className={inputClass} value={s.nextcloud.user ?? ""} autoComplete="off" onChange={(e) => set("nextcloud", { ...s.nextcloud, user: e.target.value.trim() || null })} />
          </Field>
          <Field label={t("guard.settings.ncPassword")} hint={v.secrets.nextcloudAppPassword ? t("guard.settings.secretSet") : t("guard.settings.appPasswordHint")}>
            <input type="password" className={inputClass} value={secrets.nextcloudAppPassword} autoComplete="new-password" placeholder={v.secrets.nextcloudAppPassword ? "••••••••" : ""} onChange={(e) => setSecrets({ ...secrets, nextcloudAppPassword: e.target.value })} />
          </Field>
        </div>
        {ncTest && (
          <div className="mt-4 rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-950">
            {!ncTest.ok ? <span className="text-red-600">{t("guard.settings.ncFailed", { code: ncTest.error ?? "?" })}</span> : (
              <ul className="space-y-1">
                <li>Nextcloud {ncTest.version}</li>
                <li>{t("guard.settings.ncProvider")}: <Badge tone={ncTest.provider ? "good" : "critical"}>{ncTest.provider ? t(`guard.provider.${ncTest.provider}`) : t("guard.settings.none")}</Badge>
                  {ncTest.workhub && <span className="ml-2 text-xs text-zinc-500">Workhub {ncTest.workhub.version} ({ncTest.workhub.taskBackend})</span>}
                  {ncTest.deck && <span className="ml-2 text-xs text-zinc-500">Deck {ncTest.deck.version}</span>}</li>
                <li>{t("guard.settings.ncTalk")}: {ncTest.talk?.room ? <Badge tone="good">{ncTest.talk.room.displayName}</Badge> : <Badge tone="warning">{t("guard.settings.roomMissing", { name: ncTest.talk?.roomName ?? "" })}</Badge>}</li>
                {ncTest.project && <li>{t("guard.settings.ncProject")}: {ncTest.project.url ? <a className="text-indigo-600 hover:underline" href={ncTest.project.url} target="_blank" rel="noopener noreferrer">#{ncTest.project.id} ↗</a> : `#${ncTest.project.id}`}</li>}
                {ncTest.projectError && <li className="text-red-600">{t("guard.settings.ncProjectError", { code: ncTest.projectError })}</li>}
              </ul>
            )}
          </div>
        )}
        <div className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
          <Toggle checked={s.tasks.enabled} onChange={(x) => set("tasks", { ...s.tasks, enabled: x })} label={<span className="font-medium">{t("guard.settings.tasksEnabled")}</span>} />
          <div className="mt-3 grid gap-4 md:grid-cols-3">
            <Field label={t("guard.settings.taskProvider")}>
              <select className={inputClass} value={s.tasks.provider} onChange={(e) => set("tasks", { ...s.tasks, provider: e.target.value })}>
                <option value="auto">{t("guard.settings.providerAuto")}</option>
                <option value="workhub">Workhub</option>
                <option value="nextcloud_deck">Deck</option>
              </select>
            </Field>
            <Field label={t("guard.settings.minSeverity")}>
              <select className={inputClass} value={s.tasks.minSeverity} onChange={(e) => set("tasks", { ...s.tasks, minSeverity: e.target.value })}>
                {SEVERITIES.map((x) => <option key={x} value={x}>{t(`guard.task.severity.${x}`)}</option>)}
              </select>
            </Field>
            <Field label={t("guard.settings.projectTitle")} hint={t("guard.settings.projectTitleHint")}>
              <input className={inputClass} value={s.tasks.projectTitle ?? ""} onChange={(e) => set("tasks", { ...s.tasks, projectTitle: e.target.value.trim() || null, projectId: null })} />
            </Field>
            {SEVERITIES.map((sev) => (
              <Field key={sev} label={t("guard.settings.taskFor", { severity: t(`guard.task.severity.${sev}`) })}>
                <div className="flex gap-2">
                  <select className={inputBase} value={s.tasks.priorityMap[sev]} onChange={(e) => set("tasks", { ...s.tasks, priorityMap: { ...s.tasks.priorityMap, [sev]: e.target.value } })} aria-label={t("guard.settings.priority")}>
                    {PRIORITIES.map((p) => <option key={p} value={p}>{t(`guard.priority.${p}`)}</option>)}
                  </select>
                  <input type="number" min={0} max={365} className={cx(inputBase, "w-24")} placeholder={t("guard.settings.noDue")} value={s.tasks.dueDays[sev] ?? ""} onChange={(e) => set("tasks", { ...s.tasks, dueDays: { ...s.tasks.dueDays, [sev]: e.target.value === "" ? null : Number(e.target.value) } })} aria-label={t("guard.settings.dueDays")} title={t("guard.settings.dueDays")} />
                </div>
              </Field>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap items-end gap-2">
            <Field label={t("guard.settings.callbackBase")} hint={t("guard.settings.callbackHint")}>
              <input className={cx(inputBase, "w-80")} value={callbackBase} placeholder={s.notify.publicUrl ?? ""} onChange={(e) => setCallbackBase(e.target.value)} />
            </Field>
            <Button size="sm" loading={busy === "hook"} onClick={() => action("hook", () => apiFetch<{ uri: string; reused: boolean }>(`/api/sites/${siteId}/integrations/nextcloud/webhook`, { method: "POST", json: { callbackBase: callbackBase.trim() || s.notify.publicUrl || undefined } }), (r) => toast.push("success", t("guard.settings.webhookDone", { uri: r.uri })))}>{t("guard.settings.setupWebhook")}</Button>
          </div>
        </div>
      </Card>

      <Card title={t("guard.settings.manufacturer")} subtitle={t("guard.settings.manufacturerHint")} action={<Toggle checked={s.manufacturerCompare.enabled} onChange={(x) => set("manufacturerCompare", { ...s.manufacturerCompare, enabled: x })} label={<span className="font-medium">{t("guard.settings.enabled")}</span>} />}>
        <div className="grid gap-4 md:grid-cols-3">
          <Field label={t("guard.settings.sources")}>
            <Multi values={s.manufacturerCompare.sources} options={["brand_site", "open_beauty_facts", "open_food_facts"]} render={(x) => t(`guard.source.${x}`)} onChange={(x) => set("manufacturerCompare", { ...s.manufacturerCompare, sources: x })} />
          </Field>
          <Field label={t("guard.settings.autoAccept")} hint={t("guard.settings.autoAcceptHint")}>
            <input type="number" min={0.5} max={1} step={0.05} className={inputClass} value={s.manufacturerCompare.autoAcceptDomainScore} onChange={(e) => set("manufacturerCompare", { ...s.manufacturerCompare, autoAcceptDomainScore: Number(e.target.value) })} />
          </Field>
          <Field label={t("guard.settings.llmBudget")}>
            <input type="number" min={0} max={5000} className={inputClass} value={s.manufacturerCompare.perWindowBudget} onChange={(e) => set("manufacturerCompare", { ...s.manufacturerCompare, perWindowBudget: Number(e.target.value) })} />
          </Field>
          <Field label={t("guard.settings.llm")}>
            <div className="flex gap-2">
              <select className={inputBase} value={s.manufacturerCompare.llm.provider} onChange={(e) => set("manufacturerCompare", { ...s.manufacturerCompare, llm: { ...s.manufacturerCompare.llm, provider: e.target.value } })}>
                <option value="claude">Claude</option><option value="chatgpt">ChatGPT</option><option value="gemini">Gemini</option>
              </select>
              <select className={inputBase} value={s.manufacturerCompare.llm.transport} onChange={(e) => set("manufacturerCompare", { ...s.manufacturerCompare, llm: { ...s.manufacturerCompare.llm, transport: e.target.value } })}>
                <option value="cli">CLI</option><option value="api">API</option><option value="auto">auto</option>
              </select>
            </div>
          </Field>
        </div>
      </Card>

      <Card title={t("guard.settings.compliance")} subtitle={t("guard.settings.complianceHint")}>
        <div className="grid gap-4 md:grid-cols-3">
          <Field label={t("guard.settings.complianceSource")}>
            <select className={inputClass} value={s.compliance.provider} onChange={(e) => set("compliance", { ...s.compliance, provider: e.target.value })}>
              <option value="lexicon">{t("guard.settings.lexicon")}</option>
              <option value="dify">Dify</option>
              <option value="lexicon+dify">{t("guard.settings.lexiconDify")}</option>
            </select>
          </Field>
          <Field label="Dify">
            <Toggle checked={s.compliance.dify.enabled} onChange={(x) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, enabled: x } })} label={t("guard.settings.difyEnabled")} />
          </Field>
          <Field label={t("guard.settings.difyUrl")} hint={endpointHint(v.endpoints.dify)}>
            <input className={inputClass} value={s.compliance.dify.baseUrl ?? ""} placeholder="https://dify.example.com" onChange={(e) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, baseUrl: e.target.value.trim() || null } })} />
          </Field>
          <Field label={t("guard.settings.difyDataset")}>
            <input className={inputClass} value={s.compliance.dify.datasetId ?? ""} onChange={(e) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, datasetId: e.target.value.trim() || null } })} />
          </Field>
          <Field label={t("guard.settings.difyKey")} hint={v.secrets.difyApiKey ? t("guard.settings.secretSet") : undefined}>
            <input type="password" className={inputClass} autoComplete="new-password" value={secrets.difyApiKey} placeholder={v.secrets.difyApiKey ? "••••••••" : ""} onChange={(e) => setSecrets({ ...secrets, difyApiKey: e.target.value })} />
          </Field>
          <Field label={t("guard.settings.difySearch")}>
            <div className="flex gap-2">
              <select className={inputBase} value={s.compliance.dify.searchMethod} onChange={(e) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, searchMethod: e.target.value } })}>
                {["hybrid_search", "semantic_search", "full_text_search", "keyword_search"].map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              <input type="number" min={1} max={20} className={cx(inputBase, "w-16")} value={s.compliance.dify.topK} onChange={(e) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, topK: Number(e.target.value) } })} aria-label="top_k" title="top_k" />
              <input type="number" min={0} max={1} step={0.05} className={cx(inputBase, "w-20")} value={s.compliance.dify.scoreThreshold} onChange={(e) => set("compliance", { ...s.compliance, dify: { ...s.compliance.dify, scoreThreshold: Number(e.target.value) } })} aria-label="score_threshold" title="score_threshold" />
            </div>
          </Field>
        </div>
        <div className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
          <h3 className="text-sm font-semibold">{t("guard.settings.testSearch")}</h3>
          <p className="text-xs text-zinc-500">{t("guard.settings.testSearchHint")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <input className={cx(inputBase, "min-w-72 flex-1")} placeholder={t("guard.settings.testSearchPlaceholder")} value={query.text} onChange={(e) => setQuery({ ...query, text: e.target.value })} />
            <select className={inputBase} value={query.kind} onChange={(e) => setQuery({ ...query, kind: e.target.value })}>
              <option value="supplement">{t("guard.kind.supplement")}</option>
              <option value="cosmetic">{t("guard.kind.cosmetic")}</option>
            </select>
            <Toggle checked={query.judge} onChange={(x) => setQuery({ ...query, judge: x })} label={t("guard.settings.judge")} />
            <Button size="sm" variant="primary" loading={busy === "search"} disabled={query.text.trim().length < 2} onClick={() => action("search", () => apiFetch<SearchResult>(`/api/sites/${siteId}/compliance/search`, { method: "POST", json: { query: query.text, kind: query.kind, judge: query.judge } }), setSearch)}>{t("guard.settings.search")}</Button>
          </div>
          {search && (
            <div className="mt-3 space-y-2 text-sm">
              {search.verdict && (
                <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
                  <Badge tone={search.verdict.verdict === "prohibited" ? "critical" : search.verdict.verdict === "allowed" ? "good" : "warning"}>{t(`guard.verdict.${search.verdict.verdict}`)}</Badge>
                  <span className="ml-2">{search.verdict.reason}</span>
                  {search.verdict.quotes.map((q, i) => <blockquote key={i} className="mt-1 border-l-2 border-zinc-300 pl-2 text-xs text-zinc-600">“{q.quote}” — {q.documentName}</blockquote>)}
                </div>
              )}
              {!search.records.length ? <p className="text-zinc-500">{t("guard.settings.noRecords")}</p> : search.records.map((r, i) => (
                <div key={i} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="flex items-center gap-2 text-xs text-zinc-500"><Badge>{r.score.toFixed(2)}</Badge>{r.documentName}</div>
                  <p className="mt-1 whitespace-pre-wrap text-xs text-zinc-700 dark:text-zinc-300">{r.content.slice(0, 1200)}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      <div className="sticky bottom-4 flex justify-end">
        <Button variant="primary" loading={saving} onClick={save}>{t("guard.ui.save")}</Button>
      </div>
    </div>
  );
}
