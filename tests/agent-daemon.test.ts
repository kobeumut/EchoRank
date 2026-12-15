import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/agent-daemon/client";
import { checkConcurrency, checkServerUrl, checkToken } from "@/lib/agent-daemon/config";
import { createDetector } from "@/lib/agent-daemon/detect";
import { DAEMON_VERSION, executeJob, runDaemon, type DaemonOptions } from "@/lib/agent-daemon/loop";
import { cancelTaskArgs, issueCreateArgs, issueRunsArgs, issueTitle, lastTextMessage, multicaReport, parseAgents, runMessagesArgs, runMulticaJob } from "@/lib/agent-daemon/multica";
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
  { id: "agent-1", name: "Researcher", runtime_id: "rt-claude", archived_at: null, instructions: "ignored" },
  { id: "agent-2", name: "Gemini writer", runtime_id: "rt-agy", archived_at: null },
  { id: "agent-3", name: "Unbound", runtime_id: "", archived_at: null },
  { id: "agent-4", name: "Old", runtime_id: "rt-claude", archived_at: "2026-01-01T00:00:00Z" },
  { id: "-rf", name: "Bad id", runtime_id: "rt-claude" },
  { name: "No id" },
]);
const RUNTIMES = JSON.stringify([{ id: "rt-claude", provider: "claude", status: "online" }, { id: "rt-agy", provider: "antigravity" }]);
const run = (status: string, extra: object = {}) => JSON.stringify([{ id: "run-1", agent_id: "agent-1", issue_id: "issue-1", status, result: null, error: null, ...extra }]);

/** A stand-in `multica`: logs argv, records the stdin of `issue create`, reports `running` for the first `polls` run listings. */
function fakeMultica(opts: { polls?: number; final?: string; messages?: string; created?: string; daemon?: string } = {}) {
  const bin = script("multica", [
    `echo "$*" >> "${dir}/multica.argv"`,
    'case "$1 $2" in',
    '"version ") echo "multica 0.14.3 (commit: abc, built: 2026-12-09)"; echo "go: go1.27";;',
    `"daemon status") ${heredoc(opts.daemon ?? JSON.stringify({ status: "running", agents: ["opencode", "claude"], device_name: "mac", workspaces: [{ id: "ws-1", runtimes: ["rt-claude"] }] })).join("\n")}\n;;`,
    `"agent list") ${heredoc(AGENTS).join("\n")}\n;;`,
    `"runtime list") ${heredoc(RUNTIMES).join("\n")}\n;;`,
    `"issue create") cat > "${dir}/multica.stdin"; ${heredoc(opts.created ?? JSON.stringify({ id: "issue-1", identifier: "ECH-1", run_outcome: { status: "queued" } })).join("\n")}\n;;`,
    `"issue runs") n=$(cat "${dir}/polls" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/polls"`,
    `if [ $n -le ${opts.polls ?? 1} ]; then ${heredoc(run("running")).join("\n")}\nelse ${heredoc(opts.final ?? run("completed", { result: { output: "The answer", pr_url: "" } })).join("\n")}\nfi;;`,
    `"issue run-messages") ${heredoc(opts.messages ?? "[]").join("\n")}\n;;`,
    `"issue cancel-task") echo '{"status":"cancelled"}';;`,
    "*) exit 3;;",
    "esac",
  ]);
  vi.stubEnv("MULTICA_BIN", bin);
  return bin;
}

const job = (over: Partial<DaemonJob> = {}): DaemonJob => ({ id: "job-1", cli: "claude", via: "direct", prompt: PROMPT, timeoutMs: 20_000, ...over });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "fake-daemon-"));
  // Nothing installed unless a test installs it: never the real CLIs or the real multica of this machine.
  for (const name of ["CLAUDE_CLI_BIN", "CODEX_CLI_BIN", "AGY_CLI_BIN", "MULTICA_BIN"]) vi.stubEnv(name, path.join(dir, "missing", name));
  vi.stubEnv("ECHORANK_DEVICE_TOKEN", TOKEN);
});
afterEach(() => {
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
  it("builds the report: version, daemon state, and only the assignable agents that run on this device", async () => {
    const bin = fakeMultica();
    expect(await multicaReport(bin, { enabled: false })).toEqual({
      version: "0.14.3",
      daemonRunning: true,
      enabled: false,
      agents: [{ id: "agent-1", name: "Researcher", provider: "claude" }],
    });
    // Without the device filter the whole workspace is listed (agent-2 runs on someone else's machine).
    expect(parseAgents(AGENTS, RUNTIMES).map((x) => [x.id, x.provider])).toEqual([["agent-1", "claude"], ["agent-2", "agy"], ["agent-3", undefined]]);
    const viaDetector = await createDetector({ multicaEnabled: true })();
    expect(viaDetector.multica).toMatchObject({ enabled: true, daemonRunning: true });
    expect(lines("multica.argv")).toContain("daemon status --output json");
    expect(lines("multica.argv").some((l) => /create|comment|update|start|stop/.test(l))).toBe(false);
  });

  it("survives a stopped daemon and output it does not understand", async () => {
    const bin = fakeMultica({ daemon: "Daemon is not running" });
    expect((await multicaReport(bin, { enabled: true })).daemonRunning).toBe(false);
    expect(parseAgents("<html>bad gateway</html>")).toEqual([]);
    expect(parseAgents(JSON.stringify({ error: "x" }), "nope")).toEqual([]);
    expect(parseAgents(AGENTS, "not json").map((a) => a.provider)).toEqual([undefined, undefined, undefined]);
  });

  it("keeps the prompt out of every argv", () => {
    expect(issueCreateArgs("EchoRank prompt job-1", "agent-1")).toEqual(["issue", "create", "--title", "EchoRank prompt job-1", "--description-stdin", "--assignee-id", "agent-1", "--status", "todo", "--allow-duplicate", "--output", "json"]);
    expect(issueRunsArgs("issue-1")).toEqual(["issue", "runs", "issue-1", "--output", "json"]);
    expect(runMessagesArgs("run-1", "issue-1")).toEqual(["issue", "run-messages", "run-1", "--issue", "issue-1", "--output", "json"]);
    expect(cancelTaskArgs("run-1", "issue-1")).toEqual(["issue", "cancel-task", "run-1", "--issue", "issue-1", "--output", "json"]);
    expect(issueTitle("job; rm -rf $(x) 1")).toBe("EchoRank prompt jobrm-rfx1");
  });

  it("creates an issue, polls the run and returns its output; the prompt travels on stdin only", async () => {
    const bin = fakeMultica({ polls: 2 });
    const result = await runMulticaJob(bin, job({ via: "multica", multicaAgentId: "agent-1" }), { pollMs: 10 });
    expect(result).toEqual({ kind: "text", text: "The answer" });
    expect(readFileSync(file("multica.stdin"), "utf8")).toBe(PROMPT);
    const argv = lines("multica.argv");
    expect(argv[0]).toBe("issue create --title EchoRank prompt job-1 --description-stdin --assignee-id agent-1 --status todo --allow-duplicate --output json");
    expect(argv.filter((l) => l === "issue runs issue-1 --output json")).toHaveLength(3);
    expect(argv.join("\n")).not.toContain("secret-prompt");
    expect(argv.some((l) => l.startsWith("issue cancel-task"))).toBe(false);
  });

  it("falls back to the last text message of the transcript when the run row carries no output", async () => {
    const messages = JSON.stringify([
      { seq: 3, type: "text", content: "Final answer with https://example.com" },
      { seq: 1, type: "text", content: "I'll search the web." },
      { seq: 2, type: "tool_use", tool: "WebSearch", input: { query: "q" } },
      { seq: 4, type: "tool_result", output: "ignored" },
    ]);
    const bin = fakeMultica({ final: run("completed"), messages });
    expect(await runMulticaJob(bin, job({ via: "multica", multicaAgentId: "agent-1" }), { pollMs: 10 })).toEqual({ kind: "text", text: "Final answer with https://example.com" });
    expect(lines("multica.argv").at(-1)).toBe("issue run-messages run-1 --issue issue-1 --output json");
    expect(lastTextMessage("garbage")).toBeUndefined();
  });

  it("cancels the run when the job's time is up", async () => {
    const bin = fakeMultica({ polls: 1_000 });
    const result = await runMulticaJob(bin, job({ via: "multica", multicaAgentId: "agent-1", timeoutMs: 1_000 }), { pollMs: 200 });
    expect(result).toEqual({ kind: "error", code: "timeout" });
    expect(lines("multica.argv").at(-1)).toBe("issue cancel-task run-1 --issue issue-1 --output json");
  });

  it("maps failures to sanitized codes", async () => {
    const multicaJob = job({ via: "multica", multicaAgentId: "agent-1" });
    let bin = fakeMultica({ final: run("failed", { error: "You've hit your usage limit" }) });
    expect(await runMulticaJob(bin, multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "rate_limited" });
    rmSync(file("polls"));
    bin = fakeMultica({ final: run("cancelled") });
    expect(await runMulticaJob(bin, multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "provider_error" });
    rmSync(file("polls"));
    bin = fakeMultica({ final: run("completed", { result: { output: "  " } }) });
    expect(await runMulticaJob(bin, multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "invalid_response" });
    bin = fakeMultica({ created: JSON.stringify({ id: "issue-1", run_outcome: { status: "blocked", reason_code: "runtime_offline" } }) });
    expect(await runMulticaJob(bin, multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "not_configured" });
    bin = fakeMultica({ created: "Error: not logged in" });
    expect(await runMulticaJob(bin, multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "invalid_response" });
    expect(await runMulticaJob(bin, job({ via: "multica" }), { pollMs: 10 })).toEqual({ kind: "error", code: "not_configured" });
    expect(await runMulticaJob(file("missing-multica"), multicaJob, { pollMs: 10 })).toEqual({ kind: "error", code: "not_configured" });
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

  it("refuses multica jobs unless multica was enabled for the daemon", async () => {
    fakeMultica({ polls: 0 });
    const multicaJob = job({ via: "multica", multicaAgentId: "agent-1" });
    expect(await executeJob(multicaJob, { multicaEnabled: false })).toEqual({ kind: "error", code: "not_configured" });
    expect(lines("multica.argv")).toEqual([]);
    expect((await createDetector({ multicaEnabled: false })()).multica?.enabled).toBe(false);
    vi.stubEnv("MULTICA_BIN", file("missing-multica"));
    expect(await executeJob(multicaJob, { multicaEnabled: true })).toEqual({ kind: "error", code: "not_configured" });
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
