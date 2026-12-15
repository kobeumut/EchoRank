"use client";

import { useState } from "react";
import type { AgentDevice } from "./agent-devices-card";
import { apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, ErrorState, Field, inputClass, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

type CliName = "claude" | "codex" | "agy";
type ModelOption = { id: string; label: string };
/** Where a CLI runs when not on this server; `null` everywhere below means this server. */
type Target = { deviceId: string; via: "direct" | "multica"; multicaAgentId?: string };
type SavedTarget = Target & { deviceName: string; available: boolean };
type CliSettings = {
  cli: CliName; installed: boolean; model: string; envModel: string | null; options: ModelOption[]; listError: boolean;
  target: SavedTarget | null; serverInstalled: boolean; serverOptions: ModelOption[]; serverListError: boolean;
};
type LlmSettings = { clis: CliSettings[]; devices: AgentDevice[] };
type Draft = { models: Partial<Record<CliName, string>>; targets: Partial<Record<CliName, Target | null>> };

const CLI_INFO: Record<CliName, { title: string; column: string }> = {
  claude: { title: "Claude Code (claude)", column: "Claude" },
  codex: { title: "Codex (codex)", column: "ChatGPT" },
  agy: { title: "Antigravity (agy)", column: "Gemini" },
};
/** multica `provider` values that mean this CLI; matching agents are listed first, the rest stay selectable. */
const MULTICA_PROVIDERS: Record<CliName, string[]> = { claude: ["claude", "claude-code"], codex: ["codex"], agy: ["agy", "antigravity", "gemini"] };
const CUSTOM = "__custom__";
/** The devices are polled so a daemon that has just started (or stopped) shows up without a reload. */
const POLL_MS = 20_000;

// <select> values: "" = this server, "direct:<device>", "multica:<device>:<agent>" (ids never contain ":").
const encode = (target: Target | null) => (!target ? "" : target.via === "direct" ? `direct:${target.deviceId}` : `multica:${target.deviceId}:${target.multicaAgentId ?? ""}`);
function decode(value: string): Target | null {
  const [via, deviceId, multicaAgentId] = value.split(":");
  if (via === "direct" && deviceId) return { deviceId, via };
  return via === "multica" && deviceId && multicaAgentId ? { deviceId, via, multicaAgentId } : null;
}

type Reason = "removed" | "offline" | "cliMissing" | "multicaMissing" | "multicaDisabled" | "agentMissing";
/** Why `target` cannot run `cli` right now, or null. Mirrors the server's `available` (services/app-settings.ts). */
function unavailableReason(cli: CliName, target: Target, devices: AgentDevice[]): Reason | null {
  const device = devices.find((d) => d.id === target.deviceId);
  if (!device) return "removed";
  if (target.via === "direct") return !device.capabilities.clis.some((c) => c.cli === cli) ? "cliMissing" : device.online ? null : "offline";
  const multica = device.capabilities.multica;
  if (!multica) return "multicaMissing";
  if (!multica.agents.some((a) => a.id === target.multicaAgentId)) return "agentMissing";
  // The agent runs wherever its multica runtime is, so the multica daemon of this device does not have to be up.
  return !device.online ? "offline" : !multica.enabled ? "multicaDisabled" : null;
}

/** Models to offer for `cli` at `target`: this server's list, the device's report, or none (a multica agent decides). */
function optionsAt(cli: CliSettings, target: Target | null, devices: AgentDevice[]): ModelOption[] {
  if (!target) return cli.serverOptions;
  if (target.via === "multica") return [];
  return devices.find((d) => d.id === target.deviceId)?.capabilities.clis.find((c) => c.cli === cli.cli)?.models ?? [];
}

function ModelField({ cli, options, disabled, hint, value, onChange }: { cli: CliSettings; options: ModelOption[]; disabled: boolean; hint?: string; value: string; onChange: (v: string) => void }) {
  const { t } = useFormat();
  const [custom, setCustom] = useState(!!value && !options.some((o) => o.id === value));
  const fallback = cli.envModel ? t("settings.cli.defaultEnv", { model: cli.envModel }) : t("settings.cli.defaultCli");
  return (
    <>
      <Field label={t("settings.cli.model")} hint={hint}>
        <select
          className={inputClass}
          disabled={disabled}
          value={custom ? CUSTOM : value}
          onChange={(e) => {
            const next = e.target.value;
            setCustom(next === CUSTOM);
            if (next !== CUSTOM) onChange(next);
          }}
        >
          <option value="">{fallback}</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label === o.id ? o.id : `${o.label} — ${o.id}`}
            </option>
          ))}
          <option value={CUSTOM}>{t("settings.cli.custom")}</option>
        </select>
      </Field>
      {custom && (
        <input
          className={`${inputClass} font-mono`}
          placeholder={t("settings.cli.customPlaceholder")}
          value={value}
          maxLength={100}
          onChange={(e) => onChange(e.target.value.trim())}
          aria-label={t("settings.cli.customLabel", { title: CLI_INFO[cli.cli].title })}
        />
      )}
    </>
  );
}

function CliCard({ cli, devices, model, target, onModel, onTarget }: {
  cli: CliSettings; devices: AgentDevice[]; model: string; target: Target | null; onModel: (v: string) => void; onTarget: (v: Target | null) => void;
}) {
  const { t } = useFormat();
  const reasonText = (reason: Reason) => t(`settings.cli.reason.${reason}`);
  const withReason = (label: string, reason: Reason | null) => (reason ? t("settings.cli.target.unavailable", { label, reason: reasonText(reason) }) : label);
  const reason = target ? unavailableReason(cli.cli, target, devices) : null;
  const ready = target ? !reason : cli.serverInstalled;
  const agentModel = target?.via === "multica" ? devices.find((d) => d.id === target.deviceId)?.capabilities.multica?.agents.find((a) => a.id === target.multicaAgentId)?.model : undefined;

  const direct = devices.filter((d) => d.capabilities.clis.some((c) => c.cli === cli.cli));
  const matches = (provider?: string) => !!provider && MULTICA_PROVIDERS[cli.cli].includes(provider.toLowerCase());
  const multica = devices.flatMap((device) => {
    const agents = device.capabilities.multica?.agents ?? [];
    // Stable sort: agents backed by this CLI first.
    return agents.length ? [{ device, agents: [...agents].sort((a, b) => Number(matches(b.provider)) - Number(matches(a.provider))) }] : [];
  });
  // A saved target that is no longer offered (device removed, CLI or agent gone) still has to show as the selection.
  const listed = !target || (target.via === "direct" ? direct.some((d) => d.id === target.deviceId) : multica.some((m) => m.device.id === target.deviceId && m.agents.some((a) => a.id === target.multicaAgentId)));
  const orphanName = target ? devices.find((d) => d.id === target.deviceId)?.name ?? (cli.target?.deviceId === target.deviceId ? cli.target.deviceName : "") : "";

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{CLI_INFO[cli.cli].title}</span>
        <Badge tone={ready ? "good" : "warning"} icon>
          {target ? (ready ? t("settings.cli.targetReady") : t("settings.cli.targetUnavailable")) : ready ? t("settings.cli.installed") : t("settings.cli.notFound")}
        </Badge>
        <span className="text-xs text-zinc-500">{t("settings.cli.answers", { column: CLI_INFO[cli.cli].column })}</span>
      </div>
      <Field label={t("settings.cli.runsOn")} hint={devices.length ? undefined : t("settings.cli.noDevices")}>
        <select className={inputClass} value={encode(target)} onChange={(e) => onTarget(decode(e.target.value))}>
          <option value="">{cli.serverInstalled ? t("settings.cli.target.serverInstalled") : t("settings.cli.target.serverNotFound")}</option>
          {target && !listed && (
            <option value={encode(target)} disabled>
              {withReason(orphanName || t("settings.cli.target.removedDevice"), reason)}
            </option>
          )}
          {direct.length > 0 && (
            <optgroup label={t("settings.cli.target.devices")}>
              {direct.map((d) => (
                <option key={d.id} value={`direct:${d.id}`} disabled={!d.online}>
                  {withReason(d.name, d.online ? null : "offline")}
                </option>
              ))}
            </optgroup>
          )}
          {multica.map(({ device, agents }) => (
            <optgroup key={device.id} label={t("settings.cli.target.multicaGroup", { device: device.name })}>
              {agents.map((a) => {
                const value: Target = { deviceId: device.id, via: "multica", multicaAgentId: a.id };
                const why = unavailableReason(cli.cli, value, devices);
                return (
                  <option key={a.id} value={encode(value)} disabled={!!why}>
                    {withReason(t("settings.cli.target.multicaAgent", { agent: a.name, device: device.name }), why)}
                  </option>
                );
              })}
            </optgroup>
          ))}
        </select>
      </Field>
      {reason && <p className="text-xs text-amber-700 dark:text-amber-300">{t("settings.cli.targetUnavailableHint", { reason: reasonText(reason) })}</p>}
      {target?.via === "multica" ? (
        <>
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200" role="note">
            {t("settings.cli.multicaWarning")}
          </p>
          <p className="text-xs text-zinc-500">{agentModel ? t("settings.cli.multicaModelNamed", { model: agentModel }) : t("settings.cli.multicaModel")}</p>
        </>
      ) : (
        <ModelField
          // Remount when the saved model or the target changes: "custom" is derived from that target's list.
          key={`${cli.model}:${encode(target)}`}
          cli={cli}
          options={optionsAt(cli, target, devices)}
          disabled={!target && !cli.serverInstalled}
          hint={!target && cli.serverListError ? t("settings.cli.listError") : cli.cli === "agy" ? t("settings.cli.agyHint") : undefined}
          value={model}
          onChange={onModel}
        />
      )}
    </div>
  );
}

export function SettingsHeader({ version }: { version: string }) {
  const { t } = useFormat();
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-bold tracking-tight">{t("settings.title")}</h1>
        <span className="font-mono text-xs text-zinc-500" title={t("settings.version", { version })}>
          {t("settings.version", { version })}
        </span>
      </div>
      <p className="mt-1 text-sm text-zinc-500">{t("settings.subtitle")}</p>
    </div>
  );
}

const saved = (cli: CliSettings): Target | null => (cli.target ? { deviceId: cli.target.deviceId, via: cli.target.via, ...(cli.target.multicaAgentId ? { multicaAgentId: cli.target.multicaAgentId } : {}) } : null);

export function SettingsView() {
  const { t } = useFormat();
  const toast = useToast();
  const settings = useApi<LlmSettings>("/api/settings/llm", { pollMs: POLL_MS });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  if (settings.loading) return <SkeletonCard lines={6} />;
  if (settings.error && !settings.data) return <ErrorState error={settings.error} onRetry={() => void settings.reload()} />;
  const { clis, devices } = settings.data!;
  const value = (cli: CliSettings) => draft?.models[cli.cli] ?? cli.model;
  const target = (cli: CliSettings) => (draft && cli.cli in draft.targets ? draft.targets[cli.cli] ?? null : saved(cli));
  const dirty = !!draft && clis.some((c) => value(c) !== c.model || encode(target(c)) !== encode(saved(c)));

  /** Asks the CLIs for their model lists again once; the polled URL stays the cached one. */
  async function refresh() {
    setRefreshing(true);
    try {
      const next = await apiFetch<LlmSettings>("/api/settings/llm?refresh=1");
      settings.mutate(() => next);
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setRefreshing(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const next = await apiFetch<LlmSettings>("/api/settings/llm", {
        method: "PUT",
        json: { cliModels: Object.fromEntries(clis.map((c) => [c.cli, value(c)])), cliTargets: Object.fromEntries(clis.map((c) => [c.cli, target(c)])) },
      });
      settings.mutate(() => next);
      setDraft(null);
      toast.push("success", t("settings.cli.saved"));
    } catch (err) {
      toast.push("error", err instanceof Error ? errorMessage(err, t) : t("settings.cli.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  function changeTarget(cli: CliSettings, next: Target | null) {
    // A model the new place does not offer would be passed to a CLI that may not know it: back to the default.
    const keep = optionsAt(cli, next, devices).some((o) => o.id === value(cli));
    setDraft((d) => ({ models: { ...d?.models, ...(keep ? {} : { [cli.cli]: "" }) }, targets: { ...d?.targets, [cli.cli]: next } }));
  }

  return (
    <Card
      title={t("settings.cli.title")}
      subtitle={t("settings.cli.subtitle")}
      action={
        <Button variant="ghost" size="sm" loading={refreshing} onClick={() => void refresh()}>
          {t("settings.cli.refresh")}
        </Button>
      }
    >
      <div className="grid gap-4 lg:grid-cols-3">
        {clis.map((c) => (
          <CliCard
            key={c.cli}
            cli={c}
            devices={devices}
            model={value(c)}
            target={target(c)}
            onModel={(v) => setDraft((d) => ({ models: { ...d?.models, [c.cli]: v }, targets: { ...d?.targets } }))}
            onTarget={(next) => changeTarget(c, next)}
          />
        ))}
      </div>
      <p className="mt-4 text-xs text-zinc-500">
        {t("settings.cli.note")}
      </p>
      <div className="mt-4 flex gap-2">
        <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty}>
          {t("settings.cli.save")}
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => setDraft(null)}>
            {t("settings.cli.cancel")}
          </Button>
        )}
      </div>
    </Card>
  );
}
