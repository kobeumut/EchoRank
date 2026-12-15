"use client";

import { useEffect, useState } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, CodeBlock, CopyButton, ErrorState, Field, inputClass, RichText, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

/** A paired device as the API returns it (DeviceView in src/lib/agent-devices/devices.ts). */
export type AgentDevice = {
  id: string;
  name: string;
  prefix: string;
  hostname: string | null;
  platform: string | null;
  daemonVersion: string | null;
  online: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  capabilities: {
    clis: { cli: "claude" | "codex" | "agy"; version?: string; models: { id: string; label: string }[] }[];
    multica: { version?: string; daemonRunning: boolean; enabled: boolean; agents: { id: string; name: string; provider?: string }[] } | null;
  };
};
type DeviceList = { devices: AgentDevice[] };

/** A daemon heartbeats every 30 s; polling shows a newly started one without a reload. */
const POLL_MS = 10_000;

function useOrigin() {
  const [origin, setOrigin] = useState("http://localhost:3000");
  // window is only known on the client; the server-rendered placeholder is replaced after mount.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setOrigin(window.location.origin), []);
  return origin;
}

/**
 * The three commands that connect a device with the standalone `echorank` CLI (docs/agent-devices.md). With `secret`
 * (right after a device was added) the sign-in command carries the token; without it the CLI asks for the token.
 */
function ConnectSteps({ origin, secret }: { origin: string; secret?: string }) {
  const { t } = useFormat();
  const mono = (text: string) => <code className="font-mono">{text}</code>;
  return (
    <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400">
      <p>{t("settings.devices.stepInstall")}</p>
      <CodeBlock language="bash" code={`curl -fsSL ${origin}/api/cli/install.sh | sh`} />
      <p>{secret ? t("settings.devices.stepLogin") : t("settings.devices.stepLoginPrompt")}</p>
      <CodeBlock language="bash" code={`echorank login --server ${origin}${secret ? ` --token ${secret}` : ""}`} />
      <p>{t("settings.devices.stepStart")}</p>
      <CodeBlock language="bash" code="echorank daemon start" />
      <p>
        <RichText
          message={t("settings.devices.stepsNote")}
          slots={{ autostart: mono("echorank daemon autostart enable"), flag: mono("--multica"), start: mono("daemon start"), doc: mono("docs/agent-devices.md") }}
        />
      </p>
    </div>
  );
}

function DeviceRow({ device, onRemoved }: { device: AgentDevice; onRemoved: () => void }) {
  const { t, timeAgo } = useFormat();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const { clis, multica } = device.capabilities;

  async function remove() {
    setBusy(true);
    try {
      await apiFetch(`/api/settings/devices/${device.id}`, { method: "DELETE" });
      toast.push("success", t("settings.devices.removed", { name: device.name }));
      onRemoved();
    } catch (err) {
      toast.push("error", errorMessage(err, t));
      setBusy(false);
    }
  }

  const multicaState = !multica
    ? null
    : !multica.enabled
      ? t("settings.devices.multicaDisabled")
      : !multica.daemonRunning
        ? t("settings.devices.multicaStopped")
        : t("settings.devices.multicaAgents", { count: multica.agents.length });

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{device.name}</span>
          <Badge tone={device.online ? "good" : "neutral"} icon>{device.online ? t("settings.devices.online") : t("settings.devices.offline")}</Badge>
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
          <code className="font-mono">{device.prefix}</code>
          {device.hostname && <span>{device.platform ? `${device.hostname} · ${device.platform}` : device.hostname}</span>}
          <span>{device.lastSeenAt ? t("settings.devices.lastSeen", { ago: timeAgo(device.lastSeenAt) }) : t("settings.devices.neverConnected")}</span>
        </div>
        {device.lastSeenAt && (
          <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
            <span>{clis.length ? t("settings.devices.clis", { list: clis.map((c) => c.cli).join(", ") }) : t("settings.devices.noClis")}</span>
            {multicaState && <span>{multicaState}</span>}
          </div>
        )}
      </div>
      {confirming ? (
        <div className="flex gap-2">
          <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>
            {t("settings.devices.confirmRemove")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
            {t("settings.cli.cancel")}
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
          {t("settings.devices.remove")}
        </Button>
      )}
    </li>
  );
}

export function AgentDevicesCard() {
  const { t } = useFormat();
  const toast = useToast();
  const origin = useOrigin();
  const list = useApi<DeviceList>("/api/settings/devices", { pollMs: POLL_MS });
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);

  if (list.loading) return <SkeletonCard lines={4} />;
  // A failed poll keeps the list that is already on screen.
  if (list.error && !list.data) return <ErrorState error={list.error} onRetry={() => void list.reload()} />;
  const { devices } = list.data!;

  async function create() {
    setCreating(true);
    try {
      const res = await apiFetch<{ device: AgentDevice; secret: string }>("/api/settings/devices", { method: "POST", json: { name: name.trim() } });
      setCreated({ name: res.device.name, secret: res.secret });
      setName("");
      list.mutate((prev) => (prev ? { devices: [res.device, ...prev.devices] } : prev));
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setCreating(false);
    }
  }

  return (
    <Card
      title={t("settings.devices.title")}
      subtitle={t("settings.devices.subtitle")}
      action={
        <Button variant="ghost" size="sm" loading={list.refreshing} onClick={() => void list.reload()}>
          {t("settings.devices.refresh")}
        </Button>
      }
    >
      <div className="space-y-5">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void create();
          }}
        >
          <div className="min-w-56 flex-1">
            <Field label={t("settings.devices.name")}>
              <input className={inputClass} value={name} maxLength={60} placeholder={t("settings.devices.namePlaceholder")} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <Button type="submit" variant="primary" loading={creating} disabled={!name.trim()}>
            {t("settings.devices.add")}
          </Button>
        </form>

        {created && (
          <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/30">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="good" icon>{t("settings.devices.createdTitle", { name: created.name })}</Badge>
              <span className="text-xs text-zinc-600 dark:text-zinc-400">{t("settings.devices.once")}</span>
            </div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100">{created.secret}</code>
              <CopyButton text={created.secret} />
            </div>
            <ConnectSteps origin={origin} secret={created.secret} />
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
              {t("settings.devices.done")}
            </Button>
          </div>
        )}

        {devices.length ? (
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {devices.map((device) => (
              <DeviceRow
                key={device.id}
                device={device}
                onRemoved={() => list.mutate((prev) => (prev ? { devices: prev.devices.filter((x) => x.id !== device.id) } : prev))}
              />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-zinc-500">{t("settings.devices.empty")}</p>
        )}
        {/* The steps above disappear with the token; these stay, without any token. */}
        <details className="rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800">
          <summary className="cursor-pointer text-sm font-medium text-zinc-700 dark:text-zinc-300">{t("settings.devices.howTo")}</summary>
          <div className="mt-3">
            <ConnectSteps origin={origin} />
          </div>
        </details>
        <p className="text-xs text-zinc-500">{t("settings.devices.note")}</p>
      </div>
    </Card>
  );
}
