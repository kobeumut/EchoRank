import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/agent-daemon/client";
import { checkConcurrency, checkServerUrl, checkToken } from "@/lib/agent-daemon/config";
import { createDetector } from "@/lib/agent-daemon/detect";
import { DAEMON_VERSION, executeJob, runDaemon, type DaemonOptions } from "@/lib/agent-daemon/loop";
import { chatTitle, multicaReport, parseAgents, pickReply, readMulticaLogin, runMulticaJob } from "@/lib/agent-daemon/multica";
import { heartbeatInput, type DaemonJob, type JobResult } from "@/lib/agent-devices/protocol";

const PROMPT = "--secret-prompt best CRM for a small team?";
const TOKEN = "erd_test_token_value";
let dir: string;
const file = (name: string) => path.join(dir, name);
const lines = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8").split("\n").filter(Boolean) : []);

function script(name: string, body: string[]) {
  writeFileSync(file(name), ["#!/bin/sh", ...body, ""].join("\n"));
  chmodSync(file(name), 0o755);
  return file(name);
}
const heredoc = (text: string) => ["cat <<'__EOF__'", text, "__EOF__"];
/** A stand-in agent CLI: logs argv, answers `--version`, otherwise records stdin and prints `stdout`. */
function fakeCli(name: "claude" | "codex" | "agy", stdout: string, opts: { code?: number; sleep?: number; version?: string } = {}) {
  const bin = script(name, [
    `echo "$*" >> "${dir}/${name}.argv"`,
    `if [ "$1" = "--version" ]; then ${opts.version ? `echo "${opts.version}"; exit 0` : "exit 2"}; fi`,
    `cat > "${dir}/${name}.stdin"`,
    ...(opts.sleep ? [`sleep ${opts.sleep}`] : []),
    ...heredoc(stdout),
    `exit ${opts.code ?? 0}`,
  ]);
  vi.stubEnv(`${name.toUpperCase()}_CLI_BIN`, bin);
}

const AGENTS = JSON.stringify([
  { id: "agent-1", name: "Researcher", runtime_id: "rt-claude", archived_at: null, instructions: "ignored", model: "claude-opus-5-5" },
  { id: "agent-2", name: "Gemini writer", runtime_id: "rt-agy", archived_at: null, model: "--not a model" },
  { id: "agent-3", name: "Unbound", runtime_id: "", archived_at: null },
  { id: "agent-4", name: "Old", runtime_id: "rt-claude", archived_at: "2026-01-01T00:00:00Z" },
  { id: "-rf", name: "Bad id", runtime_id: "rt-claude" },
  { name: "No id" },
]);
const RUNTIMES = JSON.stringify([{ id: "rt-claude", provider: "claude", status: "online" }, { id: "rt-agy", provider: "antigravity" }]);
/** A stand-in `multica` CLI that only knows the read-only commands: anything else exits 3. */
function fakeMultica(opts: { daemon?: string } = {}) {
  const bin = script("multica", [
    `echo "$*" >> "${dir}/multica.argv"`,
    'case "$1 $2" in',
    '"version ") echo "multica 0.14.3 (commit: abc, built: 2026-12-09)"; echo "go: go1.27";;',
    `"daemon status") ${heredoc(opts.daemon ?? JSON.stringify({ status: "running", agents: ["opencode", "claude"], device_name: "mac", workspaces: [{ id: "ws-1", runtimes: ["rt-claude"] }] })).join("\n")}\n;;`,
    `"agent list") ${heredoc(AGENTS).join("\n")}\n;;`,
    `"runtime list") ${heredoc(RUNTIMES).join("\n")}\n;;`,
    "*) exit 3;;",
    "esac",
  ]);
  vi.stubEnv("MULTICA_BIN", bin);
  return bin;
}

type ApiCall = { method: string; url: string; auth?: string; workspace?: string; body: unknown };
let api: Server | undefined;
/**
 * A stand-in multica server for the chat API, and the login file that points at it. The reply is ready after
 * `polls` looks at the pending task. `fail`: status to answer on a route (matched by "METHOD path-suffix").
 */
async function fakeMulticaApi(opts: { polls?: number; messages?: object[]; fail?: Record<string, number>; created?: object } = {}) {
  const calls: ApiCall[] = [];
  let polls = 0;
  api = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      calls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, workspace: req.headers["x-workspace-id"] as string, body: raw ? JSON.parse(raw) : undefined });
      const send = (status: number, body?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
      const route = `${req.method} ${req.url!.replace("/api/chat/sessions", "")}`;
      const failed = Object.entries(opts.fail ?? {}).find(([key]) => route === key);
      if (failed) return send(failed[1], { error: "nope" });
      if (route === "POST ") return send(201, opts.created ?? { id: "session-1", agent_id: "agent-1" });
      if (route === "POST /session-1/messages") return send(201, { message_id: "m-1", task_id: "task-1" });
      if (route === "GET /session-1/pending-task") return send(200, ++polls > (opts.polls ?? 1) ? { supports_queue: true } : { task_id: "task-1", status: "running", supports_queue: true });
      if (route === "GET /session-1/messages") return send(200, opts.messages ?? [{ role: "user", content: PROMPT, task_id: "task-1" }, { role: "assistant", content: "The answer", task_id: "task-1", failure_reason: null }]);
      if (route === "DELETE /session-1") return send(204);
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => api!.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  writeFileSync(file("multica.json"), JSON.stringify({ server_url: serverUrl, app_url: "https://app.example", workspace_id: "ws-1", token: "mul_secret_token" }));
  vi.stubEnv("MULTICA_CONFIG", file("multica.json"));
  return { calls, routes: () => calls.map((c) => `${c.method} ${c.url}`) };
}

const job = (over: Partial<DaemonJob> = {}): DaemonJob => ({ id: "job-1", cli: "claude", via: "direct", prompt: PROMPT, timeoutMs: 20_000, ...over });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fake-daemon-"));
  // Nothing installed unless a test installs it: never the real CLIs or the real multica of this machine.
  for (const name of ["CLAUDE_CLI_BIN", "CODEX_CLI_BIN", "AGY_CLI_BIN", "MULTICA_BIN", "MULTICA_CONFIG"]) vi.stubEnv(name, path.join(dir, "missing", name));
  vi.stubEnv("ECHORANK_DEVICE_TOKEN", TOKEN);
});
afterEach(async () => {
  if (api) { await new Promise((resolve) => api!.close(resolve)); api = undefined; }
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("detection", () => {
  it("reports installed CLIs with version and models, tolerating failures, and caches the probes", async () => {
    fakeCli("claude", "", { version: "2.1.0 (Claude Code)" });
    // codex: no usable --version and a failing model listing. Still installed.
    fakeCli("codex", "boom", { code: 1 });
    const detect = createDetector({ multicaEnabled: false });
    const first = await detect();
    expect(first.multica).toBeNull();
    expect(first.clis.map((c) => c.cli)).toEqual(["claude", "codex"]);
    expect(first.clis[0].version).toBe("2.1.0 (Claude Code)");
    expect(first.clis[0].models.some((m) => m.id === "sonnet")).toBe(true);
    expect(first.clis[1]).toEqual({ cli: "codex", models: [] });
    expect(heartbeatInput.safeParse({ hostname: "h", platform: "darwin", daemonVersion: "1", ...first }).success).toBe(true);

    await detect();
    expect(lines("claude.argv")).toEqual(["--version"]);
    expect(lines("codex.argv").sort()).toEqual(["--version", "debug models"]);
  });

  it("probes again after the cache expires and notices a CLI that disappeared", async () => {
    fakeCli("claude", "", { version: "1.0.0" });
    let now = 0;
    const detect = createDetector({ multicaEnabled: false, ttlMs: 1_000, now: () => now });
    await detect();
    now = 2_000;
    await detect();
    expect(lines("claude.argv")).toHaveLength(2);
    vi.stubEnv("CLAUDE_CLI_BIN", file("gone"));
    expect((await detect()).clis).toEqual([]);
  });
});

describe("multica adapter", () => {
  it("builds the report: version, daemon state, and every agent of the workspace that is not archived", async () => {
    const bin = fakeMultica();
    expect(await multicaReport(bin, { enabled: false })).toEqual({
      version: "0.14.3",
      daemonRunning: true,
      enabled: false,
      // Wherever the runtime is and whatever it runs; a model that is not a plain id is left out.
      agents: [{ id: "agent-1", name: "Researcher", provider: "claude", model: "claude-opus-5-5" }, { id: "agent-2", name: "Gemini writer", provider: "agy" }, { id: "agent-3", name: "Unbound" }],
    });
    const viaDetector = await createDetector({ multicaEnabled: true })();
    expect(viaDetector.multica).toMatchObject({ enabled: true, daemonRunning: true });
    expect(lines("multica.argv")).toContain("daemon status --output json");
    expect(lines("multica.argv").some((l) => /create|comment|update|start|stop/.test(l))).toBe(false);
  });

  it("survives a stopped daemon and output it does not understand", async () => {
    const bin = fakeMultica({ daemon: "Daemon is not running" });
    const report = await multicaReport(bin, { enabled: true });
    // The agents run on their own runtimes: a stopped local daemon does not hide them.
    expect(report).toMatchObject({ daemonRunning: false, agents: [{ id: "agent-1" }, { id: "agent-2" }, { id: "agent-3" }] });
    expect(parseAgents("<html>bad gateway</html>")).toEqual([]);
    expect(parseAgents(JSON.stringify({ error: "x" }), "nope")).toEqual([]);
    expect(parseAgents(AGENTS, "not json").map((a) => a.provider)).toEqual([undefined, undefined, undefined]);
  });

  it("reads the multica login, and only one whose token would travel over https or to this machine", () => {
    const write = (config: object) => { writeFileSync(file("login.json"), JSON.stringify(config)); return readMulticaLogin(file("login.json")); };
    const login = { server_url: "https://api.multica.example/", workspace_id: "ws-1", token: "mul_secret_token" };
    expect(write(login)).toEqual({ serverUrl: "https://api.multica.example", workspaceId: "ws-1", token: "mul_secret_token" });
    expect(write({ ...login, server_url: "http://localhost:8080" })?.serverUrl).toBe("http://localhost:8080");
    expect(write({ ...login, server_url: "http://api.multica.example" })).toBeNull();
    expect(write({ ...login, server_url: "https://user:pw@api.multica.example" })).toBeNull();
    expect(write({ ...login, token: "" })).toBeNull();
    expect(write({ ...login, workspace_id: "../x" })).toBeNull();
    expect(readMulticaLogin(file("no-such-file"))).toBeNull();
    writeFileSync(file("login.json"), "not json");
    expect(readMulticaLogin(file("login.json"))).toBeNull();
  });

  it("sends the prompt as a private chat, returns the agent's reply and deletes the chat", async () => {
    const server = await fakeMulticaApi({ polls: 2 });
    const result = await runMulticaJob(job({ via: "multica", multicaAgentId: "agent-1" }), { pollMs: 10 });
    expect(result).toEqual({ kind: "text", text: "The answer" });
    expect(server.routes()).toEqual([
      "POST /api/chat/sessions",
      "POST /api/chat/sessions/session-1/messages",
      "GET /api/chat/sessions/session-1/pending-task",
      "GET /api/chat/sessions/session-1/pending-task",
      "GET /api/chat/sessions/session-1/pending-task",
      "GET /api/chat/sessions/session-1/messages",
      "DELETE /api/chat/sessions/session-1",
    ]);
    expect(server.calls[0].body).toEqual({ agent_id: "agent-1", title: "EchoRank job-1" });
    expect(server.calls[1].body).toEqual({ content: PROMPT });
    expect(server.calls.every((c) => c.auth === "Bearer mul_secret_token" && c.workspace === "ws-1")).toBe(true);
    // No issue anywhere, and the prompt is in the message body only.
    expect(server.routes().join("\n")).not.toMatch(/issue|secret-prompt/);
    expect(chatTitle("job; rm -rf $(x) 1")).toBe("EchoRank jobrm-rfx1");
  });

  it("picks the reply to its own task and reports a failed run", () => {
    const messages = [{ role: "assistant", content: "older", task_id: "task-0" }, { role: "user", content: "q", task_id: "task-1" }, { role: "assistant", content: " mine ", task_id: "task-1" }, { role: "assistant", content: "newer", task_id: "task-2" }];
    expect(pickReply(messages, "task-1")).toEqual({ text: "mine" });
    expect(pickReply(messages, "task-9")).toEqual({ text: "newer" });
    expect(pickReply([{ role: "assistant", content: "boom", task_id: "task-1", failure_reason: "agent_error" }], "task-1").failed).toContain("agent_error");
    expect(pickReply("garbage", "task-1")).toEqual({});
  });

  it("deletes the chat when the job's time is up", async () => {
    const server = await fakeMulticaApi({ polls: 1_000 });
    expect(await runMulticaJob(job({ via: "multica", multicaAgentId: "agent-1", timeoutMs: 1_000 }), { pollMs: 200 })).toEqual({ kind: "error", code: "timeout" });
    expect(server.routes().at(-1)).toBe("DELETE /api/chat/sessions/session-1");
  });

  it("maps failures to sanitized codes", async () => {
    const multicaJob = job({ via: "multica", multicaAgentId: "agent-1" });
    const run = async (opts: Parameters<typeof fakeMulticaApi>[0]) => {
      if (api) await new Promise((resolve) => api!.close(resolve));
      const server = await fakeMulticaApi(opts);
      return { result: await runMulticaJob(multicaJob, { pollMs: 10 }), routes: server.routes() };
    };
    const code = (c: string) => ({ kind: "error", code: c });
    expect((await run({ messages: [{ role: "assistant", content: "You've hit your usage limit", task_id: "task-1", failure_reason: "agent_error" }] })).result).toEqual(code("rate_limited"));
    expect((await run({ messages: [{ role: "assistant", content: "crashed", task_id: "task-1", failure_reason: "agent_error" }] })).result).toEqual(code("provider_error"));
    expect((await run({ messages: [{ role: "assistant", content: "  ", task_id: "task-1" }] })).result).toEqual(code("invalid_response"));
    // Not signed in, no permission to run the agent, agent gone: nothing was created, nothing to delete.
    const denied = await run({ fail: { "POST ": 403 } });
    expect(denied.result).toEqual(code("not_configured"));
    expect(denied.routes).toEqual(["POST /api/chat/sessions"]);
    expect((await run({ fail: { "POST ": 401 } })).result).toEqual(code("unauthorized"));
    expect((await run({ created: { id: "../x" } })).result).toEqual(code("invalid_response"));
    // The message is refused after the chat exists: the chat is still removed.
    const refused = await run({ fail: { "POST /session-1/messages": 429 } });
    expect(refused.result).toEqual(code("rate_limited"));
    expect(refused.routes.at(-1)).toBe("DELETE /api/chat/sessions/session-1");
    expect(await runMulticaJob(job({ via: "multica" }), { pollMs: 10 })).toEqual(code("not_configured"));
    vi.stubEnv("MULTICA_CONFIG", file("no-login.json"));
    expect(await runMulticaJob(multicaJob, { pollMs: 10 })).toEqual(code("not_configured"));
  });
});

describe("executeJob", () => {
  it("runs a direct job with the locked-down CLI and returns the raw output", async () => {
    fakeCli("claude", '{"is_error":false,"result":"hi"}');
    const result = await executeJob(job({ model: "sonnet" }), { multicaEnabled: false });
    expect(result).toMatchObject({ kind: "cli", code: 0 });
    expect(result.kind === "cli" && result.stdout).toContain('"result":"hi"');
    expect(readFileSync(file("claude.stdin"), "utf8")).toBe(PROMPT);
    expect(lines("claude.argv")[0]).toContain("--restricted");
    expect(lines("claude.argv")[0]).toContain("--model sonnet");
  });

  it("answers not_configured for a missing CLI and maps ProviderError codes", async () => {
    expect(await executeJob(job({ cli: "codex" }), { multicaEnabled: true })).toEqual({ kind: "error", code: "not_configured" });
    fakeCli("claude", "late", { sleep: 5 });
    expect(await executeJob(job({ timeoutMs: 1_000 }), { multicaEnabled: false })).toEqual({ kind: "error", code: "timeout" });
  });

  it("sends a multica job to the agent, and refuses it when multica is off or the agent is not one this device lists", async () => {
    fakeMultica();
    const server = await fakeMulticaApi();
    const multicaJob = job({ via: "multica", multicaAgentId: "agent-1" });
    const notConfigured = { kind: "error", code: "not_configured" };
    expect(await executeJob(multicaJob, { multicaEnabled: false, detect: createDetector({ multicaEnabled: false }) })).toEqual(notConfigured);
    expect(lines("multica.argv")).toEqual([]);
    expect((await createDetector({ multicaEnabled: false })()).multica?.enabled).toBe(false);

    const detect = createDetector({ multicaEnabled: true });
    expect(await executeJob(job({ via: "multica", multicaAgentId: "agent-4" }), { multicaEnabled: true, detect })).toEqual(notConfigured);
    expect(await executeJob(multicaJob, { multicaEnabled: true })).toEqual(notConfigured);
    expect(server.calls).toEqual([]);
    expect(await executeJob(multicaJob, { multicaEnabled: true, detect })).toEqual({ kind: "text", text: "The answer" });
    vi.stubEnv("MULTICA_BIN", file("missing-multica"));
    expect(await executeJob(multicaJob, { multicaEnabled: true, detect })).toEqual(notConfigured);
  });
});

type Call = { path: string; auth: string | null; body: unknown };
type Reply = { status?: number; body?: unknown; throws?: boolean; delayMs?: number };
/** A fake server: one handler per endpoint, every request recorded. Claims honour the abort signal like a long poll. */
function fakeServer(handlers: { heartbeat?: (n: number) => Reply; claim?: (n: number) => Reply; result?: (n: number, body: unknown) => Reply }) {
  const calls: Call[] = [];
  const counts = { heartbeat: 0, claim: 0, result: 0 };
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body: unknown = JSON.parse(String(init?.body));
    calls.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization"), body });
    const kind = url.pathname.endsWith("/heartbeat") ? "heartbeat" : url.pathname.endsWith("/claim") ? "claim" : "result";
    const n = ++counts[kind];
    const reply: Reply = kind === "heartbeat"
      ? handlers.heartbeat?.(n) ?? { body: { device: { id: "dev-1", name: "Laptop" }, heartbeatIntervalMs: 30_000 } }
      : kind === "claim" ? handlers.claim?.(n) ?? { body: { job: null }, delayMs: 20 } : handlers.result?.(n, body) ?? { body: { ok: true } };
    if (reply.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, reply.delayMs);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); }, { once: true });
      });
    }
    if (reply.throws) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, counts, client: createClient({ server: "http://localhost:3000/", token: TOKEN, fetch: doFetch }), of: (suffix: string) => calls.filter((c) => c.path.endsWith(suffix)) };
}

/** Starts the loop with recorded (and shortened) sleeps; `stop()` is the SIGTERM. */
function start(server: ReturnType<typeof fakeServer>, over: Partial<DaemonOptions> = {}) {
  const stop = new AbortController();
  const sleeps: number[] = [];
  const logs: string[] = [];
  const done = runDaemon({
    client: server.client,
    detect: async () => ({ clis: [{ cli: "claude", version: "1.0.0", models: [] }], multica: null }),
    runJob: async () => ({ kind: "text", text: "the answer text" }),
    signal: stop.signal,
    concurrency: 1,
    sleep: (ms, signal) => { sleeps.push(ms); return new Promise((resolve) => { const t = setTimeout(resolve, 5); signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true }); }); },
    log: (line) => logs.push(line),
    ...over,
  });
  return { done, stop: () => stop.abort(), sleeps, logs };
}
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error("not yet"); }, { timeout: 5_000, interval: 5 });

describe("daemon loop", () => {
  it("heartbeats, claims a job, runs it and posts the result", async () => {
    const server = fakeServer({ claim: (n) => (n === 1 ? { body: { job: job() } } : { body: { job: null }, delayMs: 20 }) });
    const ran: DaemonJob[] = [];
    const paired: string[] = [];
    const daemon = start(server, { runJob: async (j) => { ran.push(j); return { kind: "text", text: "the answer text" }; }, onPaired: (device) => paired.push(device.name) });
    await until(() => server.counts.result === 1);
    daemon.stop();
    expect(await daemon.done).toBe("stopped");

    expect(server.calls[0].path).toBe("/api/daemon/heartbeat");
    expect(server.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(server.calls[0].body).toMatchObject({ platform: process.platform, daemonVersion: DAEMON_VERSION, clis: [{ cli: "claude" }], multica: null });
    expect(paired).toEqual(["Laptop"]);
    expect(ran).toEqual([job()]);
    expect(server.of("/result")[0]).toMatchObject({ path: "/api/daemon/jobs/job-1/result", body: { kind: "text", text: "the answer text" } });
    // The interval comes from the server's answer.
    expect(daemon.sleeps).toContain(30_000);
    // One line per job, and nothing sensitive in any line.
    expect(daemon.logs.filter((l) => l.startsWith("job job-1 cli=claude via=direct"))).toHaveLength(1);
    expect(daemon.logs.find((l) => l.startsWith("job job-1"))).toMatch(/ok posted$/);
    expect(daemon.logs.join("\n")).not.toMatch(/secret-prompt|the answer text|erd_/);
  });

  it("keeps heartbeating while a job runs", async () => {
    const server = fakeServer({
      heartbeat: () => ({ body: { device: { id: "dev-1", name: "Laptop" }, heartbeatIntervalMs: 1_000 } }),
      claim: (n) => (n === 1 ? { body: { job: job() } } : { body: { job: null }, delayMs: 20 }),
    });
    let beatsAtStart = 0;
    const daemon = start(server, { runJob: async () => { beatsAtStart = server.counts.heartbeat; await until(() => server.counts.heartbeat >= beatsAtStart + 3); return { kind: "text", text: "x" }; } });
    await until(() => server.counts.result === 1);
    daemon.stop();
    await daemon.done;
    expect(server.counts.heartbeat).toBeGreaterThanOrEqual(beatsAtStart + 3);
  });

  it("reports an unexpected runner failure as provider_error", async () => {
    const server = fakeServer({ claim: (n) => (n === 1 ? { body: { job: job() } } : { body: { job: null }, delayMs: 20 }) });
    const daemon = start(server, { runJob: async () => { throw new Error("boom"); } });
    await until(() => server.counts.result === 1);
    daemon.stop();
    await daemon.done;
    expect(server.of("/result")[0].body).toEqual({ kind: "error", code: "provider_error" });
    expect(daemon.logs.find((l) => l.startsWith("job job-1"))).toContain("error:provider_error");
  });

  it("backs off 1 s, 2 s, 4 s after network errors and 5xx, then recovers", async () => {
    const server = fakeServer({ claim: (n) => (n <= 2 ? { throws: true } : n === 3 ? { status: 503 } : n === 4 ? { body: { job: job() } } : { body: { job: null }, delayMs: 20 }) });
    const daemon = start(server);
    await until(() => server.counts.result === 1);
    daemon.stop();
    expect(await daemon.done).toBe("stopped");
    expect(daemon.sleeps.filter((ms) => ms !== 30_000).slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
    expect(daemon.logs.filter((l) => l.startsWith("Claim failed"))).toEqual(["Claim failed (network error); retrying in 1s", "Claim failed (network error); retrying in 2s", "Claim failed (HTTP 503); retrying in 4s"]);
  });

  it("retries a failed first heartbeat and claims nothing before the device is paired", async () => {
    const server = fakeServer({ heartbeat: (n) => (n === 1 ? { throws: true } : n === 2 ? { status: 500 } : { body: { device: { id: "dev-1", name: "Laptop" }, heartbeatIntervalMs: 30_000 } }) });
    const daemon = start(server);
    await until(() => server.counts.claim >= 1);
    daemon.stop();
    await daemon.done;
    expect(server.calls.slice(0, 3).map((c) => c.path)).toEqual(Array(3).fill("/api/daemon/heartbeat"));
    expect(daemon.sleeps.slice(0, 2)).toEqual([1_000, 2_000]);
  });

  it("retries a result the server could not take, but drops it on 404 without backing off", async () => {
    const queue = [job({ id: "job-a" }), job({ id: "job-b" })];
    const slept = { current: [] as number[] };
    let backoffsBeforeNextClaim = -1;
    const server = fakeServer({
      // The third claim follows job-b directly: whatever was slept by then was caused by the two results.
      claim: (n) => { if (n === 3) backoffsBeforeNextClaim = slept.current.filter((ms) => ms !== 30_000).length; return queue.length ? { body: { job: queue.shift() } } : { body: { job: null }, delayMs: 20 }; },
      // job-a: 503, then accepted. job-b: 404 (the asker gave up).
      result: (n) => (n === 1 ? { status: 503 } : n === 2 ? { body: { ok: true } } : { status: 404 }),
    });
    const daemon = start(server);
    slept.current = daemon.sleeps;
    await until(() => server.counts.result === 3 && server.counts.claim >= 3);
    daemon.stop();
    expect(await daemon.done).toBe("stopped");
    expect(server.of("/result").map((c) => c.path.split("/")[4])).toEqual(["job-a", "job-a", "job-b"]);
    expect(daemon.logs.find((l) => l.startsWith("job job-b"))).toMatch(/dropped \(HTTP 404\)$/);
    // Exactly one backoff sleep (for the 503); the 404 caused none.
    expect(backoffsBeforeNextClaim).toBe(1);
  });

  it("exits with unauthorized on 401, from a heartbeat or from a claim", async () => {
    const first = start(fakeServer({ heartbeat: () => ({ status: 401 }) }));
    expect(await first.done).toBe("unauthorized");
    expect(first.logs.join("\n")).toContain("rejected the device token");

    const server = fakeServer({ claim: (n) => (n === 1 ? { body: { job: null }, delayMs: 10 } : { status: 401 }) });
    const second = start(server);
    expect(await second.done).toBe("unauthorized");
    expect(server.counts.claim).toBe(2);
  });

  it("stops gracefully: no new claims, the running job finishes and its result is posted", async () => {
    const server = fakeServer({ claim: () => ({ body: { job: job() } }) });
    let finish!: (result: JobResult) => void;
    let started = false;
    const daemon = start(server, { runJob: () => new Promise<JobResult>((resolve) => { started = true; finish = resolve; }) });
    await until(() => started);
    daemon.stop();
    const state = await Promise.race([daemon.done, new Promise((resolve) => setTimeout(() => resolve("still draining"), 50))]);
    expect(state).toBe("still draining");
    finish({ kind: "text", text: "late answer" });
    expect(await daemon.done).toBe("stopped");
    expect(server.counts.result).toBe(1);
    expect(server.counts.claim).toBe(1);
  });

  it("aborts an open claim on stop and bounds the wait for a job that never finishes", async () => {
    const idle = fakeServer({ claim: () => ({ body: { job: null }, delayMs: 60_000 }) });
    const first = start(idle);
    await until(() => idle.counts.claim === 1);
    first.stop();
    expect(await first.done).toBe("stopped");

    const server = fakeServer({ claim: () => ({ body: { job: job() } }) });
    let started = false;
    const second = start(server, { runJob: () => { started = true; return new Promise<JobResult>(() => {}); }, drainTimeoutMs: 40 });
    await until(() => started);
    second.stop();
    expect(await second.done).toBe("stopped");
    expect(second.logs.at(-1)).toBe("Stopped with 1 job(s) still running");
  });
});

describe("configuration", () => {
  it("accepts https and local http, refuses plain http elsewhere unless --insecure", () => {
    expect(checkServerUrl("https://echorank.example.com/")).toBe("https://echorank.example.com");
    expect(checkServerUrl("https://example.com/echorank/")).toBe("https://example.com/echorank");
    for (const local of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) expect(checkServerUrl(local)).toBe(local);
    for (const remote of ["http://echorank.example.com", "http://192.168.1.10:3000", "http://localhost.evil.test", "http://127.0.0.1.evil.test"]) expect(() => checkServerUrl(remote)).toThrow(/unencrypted/);
    expect(checkServerUrl("http://192.168.1.10:3000", true)).toBe("http://192.168.1.10:3000");
    expect(() => checkServerUrl("ftp://example.com")).toThrow();
    expect(() => checkServerUrl("example.com")).toThrow();
    expect(() => checkServerUrl("https://user:pass@example.com")).toThrow(/credentials/);
  });

  it("accepts device tokens only and a concurrency of 1 to 8", () => {
    expect(checkToken("  erd_abc123\n")).toBe("erd_abc123");
    expect(() => checkToken(undefined)).toThrow(/device token/);
    expect(() => checkToken("  ")).toThrow(/device token/);
    // A personal API token must never be stored as a device token, and the refused value is not echoed.
    expect(() => checkToken("ert_personal")).toThrow(/erd_/);
    try { checkToken("ert_personal_secret"); } catch (err) { expect(String(err)).not.toContain("personal_secret"); }
    // Characters that are illegal in a header would make fetch quote the token in its error.
    for (const bad of ["erd_a b", "erd_a\nb", "erd_\u00e9"]) expect(() => checkToken(bad)).toThrow(/erd_/);
    expect(checkConcurrency("4")).toBe(4);
    for (const bad of ["0", "9", "1.5", "x", ""]) expect(() => checkConcurrency(bad)).toThrow(/concurrency/);
  });
});
