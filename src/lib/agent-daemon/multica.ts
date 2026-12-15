// Adapter for a multica (https://github.com/multica-ai/multica) installation on the device. A job for a multica
// agent is sent to that agent as a private chat message through multica's own API, with the login the `multica`
// CLI saved on this device: the real agent answers (its runtime, skills and tools), no issue is opened, and the
// chat is deleted once the answer is read. multica agents run with full permissions on whichever machine hosts
// their runtime, hence the `--multica` gate in the daemon.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { MULTICA_AGENT_ID_PATTERN, type DaemonJob, type DeviceCapabilities, type JobResult } from "../agent-devices/protocol";
import { CLI_MODEL_PATTERN } from "../visibility-cli";
import { exec, findExecutable, sleep as realSleep } from "./exec";

type MulticaReport = NonNullable<DeviceCapabilities["multica"]>;
type Cached = <T>(key: string, load: () => Promise<T>) => Promise<T>;
type ErrorCode = Extract<JobResult, { kind: "error" }>["code"];

export const resolveMultica = () => findExecutable(process.env.MULTICA_BIN?.trim() || "multica");

// ---- the CLI: read-only commands for the heartbeat ----
export const versionArgs = () => ["version"];
export const daemonStatusArgs = () => ["daemon", "status", "--output", "json"];
export const agentListArgs = () => ["agent", "list", "--output", "json"];
export const runtimeListArgs = () => ["runtime", "list", "--output", "json"];

// ---- output shapes (multica 0.14; unknown fields are ignored, missing ones tolerated) ----
const daemonStatus = z.object({ status: z.string().optional() });
const agentRow = z.object({ id: z.string(), name: z.string().optional(), runtime_id: z.string().nullish(), archived_at: z.string().nullish(), model: z.string().nullish() });
const runtimeRow = z.object({ id: z.string(), provider: z.string().nullish() });

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
/** Rows of a JSON array that fit `schema`; anything else (an error page, a changed shape) yields none. */
function rows<T extends z.ZodType>(schema: T, stdout: string): z.infer<T>[] {
  const data = json(stdout);
  return Array.isArray(data) ? data.flatMap((row) => { const parsed = schema.safeParse(row); return parsed.success ? [parsed.data] : []; }) : [];
}

/** multica names runtimes after the product; EchoRank names the CLI. */
const PROVIDER_CLI: Record<string, string> = { antigravity: "agy" };

export function parseMulticaVersion(stdout: string): string | undefined {
  const line = stdout.split("\n").map((l) => l.trim()).find(Boolean);
  return (line?.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? line)?.slice(0, 100);
}
export function parseDaemonRunning(stdout: string): boolean {
  const parsed = daemonStatus.safeParse(json(stdout));
  return parsed.success && parsed.data.status === "running";
}
/**
 * Every agent of the workspace that is not archived, as `multica agent list` shows them: wherever its runtime is
 * and whatever CLI it is built on, since multica runs it. `provider` and `model` are shown in Settings only.
 */
export function parseAgents(agentsStdout: string, runtimesStdout = ""): MulticaReport["agents"] {
  const providers = new Map(rows(runtimeRow, runtimesStdout).map((r) => [r.id, r.provider?.trim().toLowerCase()]));
  return rows(agentRow, agentsStdout)
    .filter((a) => !a.archived_at && MULTICA_AGENT_ID_PATTERN.test(a.id))
    .slice(0, 200)
    .map((a) => {
      const provider = a.runtime_id ? providers.get(a.runtime_id) : undefined;
      const model = a.model?.trim();
      return {
        id: a.id,
        name: (a.name ?? a.id).slice(0, 200),
        ...(provider ? { provider: (PROVIDER_CLI[provider] ?? provider).slice(0, 50) } : {}),
        ...(model && CLI_MODEL_PATTERN.test(model) ? { model } : {}),
      };
    });
}

const READ_TIMEOUT_MS = 20_000;
const read = async (bin: string, args: string[]) => {
  try { const { stdout, code } = await exec(bin, args, { timeoutMs: READ_TIMEOUT_MS }); return code === 0 ? stdout : ""; } catch { return ""; }
};

/**
 * The `multica` part of a heartbeat. The version and the agent list (two calls to the multica server) go
 * through `cached`; the local daemon's state is read fresh every time.
 */
export async function multicaReport(bin: string, { enabled, cached = (_key, load) => load() }: { enabled: boolean; cached?: Cached }): Promise<MulticaReport> {
  const [version, lists, status] = await Promise.all([
    cached(`multica:version:${bin}`, async () => parseMulticaVersion(await read(bin, versionArgs()))),
    cached(`multica:agents:${bin}`, () => Promise.all([read(bin, agentListArgs()), read(bin, runtimeListArgs())])),
    read(bin, daemonStatusArgs()),
  ]);
  return { ...(version ? { version } : {}), daemonRunning: parseDaemonRunning(status), enabled, agents: parseAgents(lists[0], lists[1]) };
}

// ---- the API: one private chat per prompt ----

export type MulticaLogin = { serverUrl: string; workspaceId: string; token: string };
const loginFile = z.object({ server_url: z.string().min(1), workspace_id: z.string().regex(MULTICA_AGENT_ID_PATTERN), token: z.string().regex(/^[\x21-\x7e]{8,500}$/) });

/** `~/.multica/config.json` (`MULTICA_CONFIG` names another file): where `multica login` saved the server and the token. */
export const multicaConfigPath = () => process.env.MULTICA_CONFIG?.trim() || path.join(os.homedir(), ".multica", "config.json");

/**
 * The login the multica CLI uses, or null when there is none. The token is only ever sent to that server, and
 * only over https (plain http is accepted for a server on this machine).
 */
export function readMulticaLogin(file = multicaConfigPath()): MulticaLogin | null {
  let parsed;
  try { parsed = loginFile.safeParse(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; }
  if (!parsed.success) return null;
  try {
    const url = new URL(parsed.data.server_url);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && local))) return null;
    return { serverUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, workspaceId: parsed.data.workspace_id, token: parsed.data.token };
  } catch { return null; }
}

const LIMIT = /rate.?limit|usage limit|quota|too many requests|\b429\b|overloaded/i;
const AUTH = /not logged in|log ?in|sign ?in|unauthori[sz]ed|authenticat|\b401\b/i;
const failure = (text: string): ErrorCode => (LIMIT.test(text) ? "rate_limited" : AUTH.test(text) ? "unauthorized" : "provider_error");
const error = (code: ErrorCode): JobResult => ({ kind: "error", code });

const chatSession = z.object({ id: z.string().regex(MULTICA_AGENT_ID_PATTERN) });
const sentMessage = z.object({ task_id: z.string().min(1) });
const pendingTask = z.object({ task_id: z.string().optional() });
const chatMessage = z.object({ role: z.string(), content: z.string().nullish(), task_id: z.string().nullish(), failure_reason: z.string().nullish() });

/** Built from the job id only: chat titles show up in multica's UI while the prompt runs. */
export const chatTitle = (jobId: string) => `EchoRank ${jobId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "prompt"}`;

/** The agent's reply to the task we started: its text, or the failure multica recorded for it. */
export function pickReply(messages: unknown, taskId: string): { text?: string; failed?: string } {
  const replies = (Array.isArray(messages) ? messages : []).flatMap((m) => { const parsed = chatMessage.safeParse(m); return parsed.success && parsed.data.role === "assistant" ? [parsed.data] : []; });
  const reply = replies.findLast((m) => m.task_id === taskId) ?? replies.at(-1);
  if (!reply) return {};
  if (reply.failure_reason) return { failed: `${reply.failure_reason} ${reply.content ?? ""}` };
  return { text: reply.content?.trim() || undefined };
}

export type MulticaChatDeps = { login?: MulticaLogin | null; fetch?: typeof fetch; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> };

/**
 * Sends the job's prompt to multica agent `job.multicaAgentId` in a new private chat, waits for the reply within
 * `job.timeoutMs`, and deletes the chat (which also cancels a run that is still going). Nothing stays in multica.
 */
export async function runMulticaJob(job: DaemonJob, { login = readMulticaLogin(), fetch: fetchImpl = fetch, pollMs = 2_000, now = Date.now, sleep = realSleep }: MulticaChatDeps = {}): Promise<JobResult> {
  const agentId = job.multicaAgentId;
  if (!agentId || !MULTICA_AGENT_ID_PATTERN.test(agentId) || !login) return error("not_configured");
  const deadline = now() + job.timeoutMs;
  const call = async (method: string, route: string, body?: unknown, timeoutMs = Math.max(1_000, Math.min(30_000, deadline - now()))) => {
    const res = await fetchImpl(`${login.serverUrl}${route}`, {
      method,
      // Never follow a redirect: the token must not travel to another host.
      redirect: "error",
      headers: { authorization: `Bearer ${login.token}`, "x-workspace-id": login.workspaceId, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, data: json(await res.text()) };
  };
  const refused = (status: number): JobResult => error(status === 401 ? "unauthorized" : status === 429 ? "rate_limited" : status === 400 || status === 403 || status === 404 ? "not_configured" : "provider_error");

  let sessionId: string | undefined;
  try {
    const created = await call("POST", "/api/chat/sessions", { agent_id: agentId, title: chatTitle(job.id) });
    if (created.status >= 300) return refused(created.status);
    const session = chatSession.safeParse(created.data);
    if (!session.success) return error("invalid_response");
    sessionId = session.data.id;
    const base = `/api/chat/sessions/${sessionId}`;

    const sent = await call("POST", `${base}/messages`, { content: job.prompt });
    if (sent.status >= 300) return refused(sent.status);
    const task = sentMessage.safeParse(sent.data);
    if (!task.success) return error("invalid_response");

    for (;;) {
      if (now() + pollMs >= deadline) return error("timeout");
      await sleep(pollMs);
      // A failed poll (multica server hiccup) is not the run failing: poll again.
      const pending = await call("GET", `${base}/pending-task`).catch(() => null);
      if (!pending) continue;
      if (pending.status === 401 || pending.status === 403 || pending.status === 404) return refused(pending.status);
      const state = pendingTask.safeParse(pending.data);
      if (pending.status === 200 && state.success && !state.data.task_id) break;
    }
    const messages = await call("GET", `${base}/messages`);
    if (messages.status >= 300) return refused(messages.status);
    const reply = pickReply(messages.data, task.data.task_id);
    if (reply.failed) return error(failure(reply.failed));
    return reply.text ? { kind: "text", text: reply.text.slice(0, 1_000_000) } : error("invalid_response");
  } catch (err) {
    return error(err instanceof Error && err.name === "TimeoutError" ? "timeout" : "provider_error");
  } finally {
    // Also after a timeout, and with its own time: the chat must not stay behind.
    if (sessionId) await call("DELETE", `/api/chat/sessions/${sessionId}`, undefined, 15_000).catch(() => undefined);
  }
}
