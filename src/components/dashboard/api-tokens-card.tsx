"use client";

import { useEffect, useState } from "react";
import { apiFetch, errorMessage, useApi } from "./api";
import { useToast } from "./toast";
import { Badge, Button, Card, CodeBlock, CopyButton, ErrorState, Field, inputClass, RichText, SkeletonCard } from "./ui";
import { useFormat } from "./use-format";

type ApiToken = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null };
type TokenList = { required: boolean; tokens: ApiToken[] };

function useMcpUrl() {
  const [origin, setOrigin] = useState("http://localhost:3000");
  // window is only known on the client; the server-rendered placeholder is replaced after mount.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setOrigin(window.location.origin), []);
  return `${origin}/api/mcp`;
}

/** Setup commands for Claude Code and Codex; `secret` null means the server is open and needs no header. */
function McpCommands({ url, secret }: { url: string; secret: string | null }) {
  const { t } = useFormat();
  const claude = secret
    ? `claude mcp add --transport http echorank ${url} \\\n  --header "Authorization: Bearer ${secret}"`
    : `claude mcp add --transport http echorank ${url}`;
  const codex = secret
    ? `export ECHORANK_TOKEN=${secret}\ncodex mcp add echorank --url ${url} \\\n  --bearer-token-env-var ECHORANK_TOKEN`
    : `codex mcp add echorank --url ${url}`;
  return (
    <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400">
      <p>{t("settings.tokens.claude")}</p>
      <CodeBlock language="bash" code={claude} />
      <p>{t("settings.tokens.codex")}</p>
      <CodeBlock language="bash" code={codex} />
    </div>
  );
}

function TokenRow({ token, onRevoked }: { token: ApiToken; onRevoked: () => void }) {
  const { t, formatDate, timeAgo } = useFormat();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function revoke() {
    setBusy(true);
    try {
      await apiFetch(`/api/settings/tokens/${token.id}`, { method: "DELETE" });
      toast.push("success", t("settings.tokens.revoked", { name: token.name }));
      onRevoked();
    } catch (err) {
      toast.push("error", errorMessage(err, t));
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1">
        <div className="font-medium">{token.name}</div>
        <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-zinc-500">
          <code className="font-mono">{token.prefix}</code>
          <span>{t("settings.tokens.created", { date: formatDate(token.createdAt) })}</span>
          <span>{token.lastUsedAt ? t("settings.tokens.lastUsed", { ago: timeAgo(token.lastUsedAt) }) : t("settings.tokens.neverUsed")}</span>
        </div>
      </div>
      {confirming ? (
        <div className="flex gap-2">
          <Button size="sm" variant="danger" loading={busy} onClick={() => void revoke()}>
            {t("settings.tokens.confirmRevoke")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
            {t("settings.cli.cancel")}
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
          {t("settings.tokens.revoke")}
        </Button>
      )}
    </li>
  );
}

export function ApiTokensCard() {
  const { t } = useFormat();
  const toast = useToast();
  const url = useMcpUrl();
  const list = useApi<TokenList>("/api/settings/tokens");
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);

  if (list.loading) return <SkeletonCard lines={4} />;
  if (list.error) return <ErrorState error={list.error} onRetry={() => void list.reload()} />;
  const { required, tokens } = list.data!;

  async function create() {
    setCreating(true);
    try {
      const res = await apiFetch<{ token: ApiToken; secret: string }>("/api/settings/tokens", { method: "POST", json: { name: name.trim() } });
      setCreated({ name: res.token.name, secret: res.secret });
      setName("");
      list.mutate((prev) => (prev ? { ...prev, tokens: [res.token, ...prev.tokens] } : prev));
    } catch (err) {
      toast.push("error", errorMessage(err, t));
    } finally {
      setCreating(false);
    }
  }

  return (
    <Card title={t("settings.tokens.title")} subtitle={t("settings.tokens.subtitle")}>
      {!required ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            <RichText message={t("settings.tokens.open")} slots={{ token: <code className="font-mono">API_TOKEN</code>, env: <code className="font-mono">.env</code> }} />
          </div>
          <McpCommands url={url} secret={null} />
        </div>
      ) : (
        <div className="space-y-5">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) void create();
            }}
          >
            <div className="min-w-56 flex-1">
              <Field label={t("settings.tokens.name")}>
                <input className={inputClass} value={name} maxLength={60} placeholder={t("settings.tokens.namePlaceholder")} onChange={(e) => setName(e.target.value)} />
              </Field>
            </div>
            <Button type="submit" variant="primary" loading={creating} disabled={!name.trim()}>
              {t("settings.tokens.create")}
            </Button>
          </form>

          {created && (
            <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/30">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="good" icon>{t("settings.tokens.createdTitle", { name: created.name })}</Badge>
                <span className="text-xs text-zinc-600 dark:text-zinc-400">{t("settings.tokens.once")}</span>
              </div>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100">{created.secret}</code>
                <CopyButton text={created.secret} />
              </div>
              <McpCommands url={url} secret={created.secret} />
              <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
                {t("settings.tokens.done")}
              </Button>
            </div>
          )}

          {tokens.length ? (
            <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  onRevoked={() => list.mutate((prev) => (prev ? { ...prev, tokens: prev.tokens.filter((x) => x.id !== token.id) } : prev))}
                />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-zinc-500">{t("settings.tokens.empty")}</p>
          )}
          <p className="text-xs text-zinc-500">{t("settings.tokens.note")}</p>
        </div>
      )}
    </Card>
  );
}
