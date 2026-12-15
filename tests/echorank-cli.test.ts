import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, run, type Ctx } from "@/cli/cli";
import { launchdPlist, launchdPlistPath, systemdUnit, systemdUnitPath, type ServiceSpec } from "@/cli/service";
import { homeDir, isAlive, paths, readConfig, runningDaemon, writeConfig } from "@/cli/state";
import { buildCli } from "../scripts/build-cli";
import pkg from "../package.json";

const TOKEN = "erd_cli_test_token_value";
const DEVICE = { id: "dev-1", name: "Test laptop" };
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const mode = (file: string) => statSync(file).mode & 0o777;

let buildDir: string;
/** Per test: `home` is ECHORANK_HOME, `user` stands in for the user's home directory (never the real one). */
let dir: string;
let home: string;
let user: string;
/** A copy of the built program inside `dir`, so everything a test starts carries `dir` on its command line. */
let program: string;
const cleanups: (() => void | Promise<void>)[] = [];

beforeAll(async () => {
  buildDir = mkdtempSync(path.join(tmpdir(), "echorank-build-"));
  await buildCli(buildDir);
});
afterAll(() => rmSync(buildDir, { recursive: true, force: true }));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "echorank-cli-"));
  home = path.join(dir, "home");
  user = path.join(dir, "user");
  mkdirSync(user);
  program = path.join(dir, "bin", "echorank.mjs");
  mkdirSync(path.dirname(program));
  copyFileSync(path.join(buildDir, "echorank.mjs"), program);
  chmodSync(program, 0o755);
  // Nothing installed unless a test installs it: never the real CLIs or the real multica of this machine.
  for (const name of ["CLAUDE_CLI_BIN", "CODEX_CLI_BIN", "AGY_CLI_BIN", "MULTICA_BIN"]) vi.stubEnv(name, path.join(dir, "missing", name));
  vi.stubEnv("ECHORANK_DEVICE_TOKEN", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  // Whatever a test started and did not stop, also when it failed half way: every such process has `dir` in its arguments.
  spawnSync("pkill", ["-KILL", "-f", dir]);
  rmSync(dir, { recursive: true, force: true });
});

function fakeClaude() {
  const bin = path.join(dir, "claude");
  writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "9.9.9 (Fake Claude)"; exit 0; fi\nexit 1\n');
  chmodSync(bin, 0o755);
  vi.stubEnv("CLAUDE_CLI_BIN", bin);
  return bin;
}

type Recorded = { path: string; auth?: string; body: string };
/** A throw-away EchoRank server on a free port: the daemon endpoints (for TOKEN only) and the CLI download. */
async function startServer(release?: { version: string; sha256: string; body: string }) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = req.url ?? "";
      requests.push({ path: url, auth: req.headers.authorization, body });
      const json = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (url === "/api/cli/version" && release) return json(200, { version: release.version, sha256: release.sha256 });
      if (url === "/api/cli/echorank.mjs" && release) { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(release.body); }
      if (url.startsWith("/api/cli/")) return json(404, {});
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: "unauthorized" });
      if (url === "/api/daemon/heartbeat") return json(200, { device: DEVICE, heartbeatIntervalMs: 30_000 });
      if (url === "/api/daemon/jobs/claim") { const timer = setTimeout(() => json(200, { job: null }), 300); res.on("close", () => clearTimeout(timer)); return; }
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, of: (suffix: string) => requests.filter((r) => r.path.endsWith(suffix)) };
}

type Calls = string[];
/** In-process context: output is collected, launchctl / systemctl are a recording fake that tracks "loaded". */
function context(over: Partial<Ctx> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Calls = [];
  let loaded = false;
  const ctx: Ctx = {
    env: { ECHORANK_HOME: home, PATH: "/opt/tools/bin:/usr/bin" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch,
    platform: "darwin",
    userHome: user,
    uid: 501,
    script: program,
    self: ["/usr/local/bin/node", program],
    bundled: true,
    readSecret: async () => "",
    system: async (bin, args) => {
      calls.push([bin, ...args].join(" "));
      if (args[0] === "print") return { stdout: "", stderr: "", code: loaded ? 0 : 113 };
      if (args[0] === "bootstrap") loaded = true;
      if (args[0] === "bootout") loaded = false;
      return { stdout: "", stderr: "", code: 0 };
    },
    startWaitMs: 50,
    ...over,
  };
  return { ctx, out, err, calls, all: () => [...out, ...err].join("\n") };
}
const exec = async (argv: string[], over: Partial<Ctx> = {}) => { const c = context(over); return { code: await run(argv, c.ctx), ...c }; };

/** Runs the built program as its own process. HOME is redirected too: the real ~/.echorank and ~/Library are out of reach. */
function cli(args: string[], { input = "", env = {} }: { input?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [program, ...args], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: user, ECHORANK_HOME: home, CLAUDE_CLI_BIN: process.env.CLAUDE_CLI_BIN, CODEX_CLI_BIN: process.env.CODEX_CLI_BIN, AGY_CLI_BIN: process.env.AGY_CLI_BIN, MULTICA_BIN: process.env.MULTICA_BIN, ...env } as unknown as NodeJS.ProcessEnv,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`echorank ${args.join(" ")} timed out\n${stdout}\n${stderr}`)); }, 40_000);
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin!.end(input);
  });
}

describe("commands and help", () => {
  it("prints help for no command, help and --help, and the version", async () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      const res = await exec(argv);
      expect(res.code).toBe(0);
      for (const command of Object.values(COMMANDS)) expect(res.out.join("\n")).toContain(command.usage);
      expect(res.err).toEqual([]);
    }
    expect((await exec(["version"])).out).toEqual(["0.0.0-dev"]);
    expect((await exec(["--version"])).out).toEqual(["0.0.0-dev"]);
  });

  it("documents every command of the contract", () => {
    expect(Object.keys(COMMANDS)).toEqual(["login", "logout", "daemon start", "daemon stop", "daemon restart", "daemon status", "daemon logs", "daemon autostart", "agents", "update", "version", "help"]);
  });

  it("shows the options of one command and the commands of a group", async () => {
    const start = await exec(["daemon", "start", "--help"]);
    expect(start.code).toBe(0);
    expect(start.out.join("\n")).toMatch(/Usage: echorank daemon start[\s\S]*--foreground[\s\S]*--multica[\s\S]*--concurrency/);
    expect((await exec(["help", "daemon", "start"])).out).toEqual(start.out);
    expect((await exec(["login", "-h"])).out.join("\n")).toContain("ECHORANK_DEVICE_TOKEN");
    for (const argv of [["daemon"], ["daemon", "--help"], ["help", "daemon"]]) {
      const group = await exec(argv);
      expect(group.code).toBe(0);
      expect(group.out.join("\n")).toMatch(/daemon start[\s\S]*daemon stop[\s\S]*daemon autostart/);
      expect(group.out.join("\n")).not.toContain("agents");
    }
  });

  it("exits 2 with help for unknown commands and bad arguments, before doing anything", async () => {
    const unknown = await exec(["deploy"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err.join("\n")).toMatch(/Unknown command: deploy[\s\S]*Usage: echorank <command>/);
    const sub = await exec(["daemon", "explode"]);
    expect(sub.code).toBe(2);
    expect(sub.err.join("\n")).toMatch(/Unknown command: daemon explode[\s\S]*daemon start/);
    for (const argv of [["daemon", "start", "--frobnicate"], ["daemon", "status", "extra"], ["daemon", "status", "--output", "xml"], ["agents", "--output", "yaml"], ["daemon", "logs", "-n", "many"], ["daemon", "autostart", "sometimes"], ["login"]]) {
      const res = await exec(argv);
      expect([argv.join(" "), res.code]).toEqual([argv.join(" "), 2]);
      expect(res.out).toEqual([]);
    }
    expect(existsSync(home)).toBe(false);
  });

  it("refuses to run on Windows with a clear message", async () => {
    const res = await exec(["daemon", "start"], { platform: "win32" });
    expect(res.code).toBe(1);
    expect(res.err.join("\n")).toMatch(/macOS and Linux only/);
  });
});

describe("config file", () => {
  it("lives in ECHORANK_HOME, or ~/.echorank", () => {
    expect(homeDir({ ECHORANK_HOME: home }, user)).toBe(home);
    expect(homeDir({}, user)).toBe(path.join(user, ".echorank"));
    expect(homeDir({ ECHORANK_HOME: "  " }, user)).toBe(path.join(user, ".echorank"));
  });

  it("is written 0600 inside a 0700 directory and reads back unchanged", () => {
    expect(readConfig(home)).toBeNull();
    const config = { serverUrl: "https://echorank.example.com", token: TOKEN, multica: true, concurrency: 4, deviceName: "Laptop" };
    writeConfig(home, config);
    expect(mode(home)).toBe(0o700);
    expect(mode(paths(home).config)).toBe(0o600);
    expect(readConfig(home)).toEqual(config);
    // Rewriting keeps the permissions and leaves no temporary file behind.
    writeConfig(home, { ...config, multica: false });
    expect(mode(paths(home).config)).toBe(0o600);
    expect(readdirSync(home)).toEqual(["config.json"]);
    // A directory that existed with looser permissions is tightened.
    chmodSync(home, 0o755);
    writeConfig(home, config);
    expect(mode(home)).toBe(0o700);
  });

  it("reports a damaged file instead of acting logged out", async () => {
    mkdirSync(home);
    writeFileSync(paths(home).config, "{ not json");
    expect(() => readConfig(home)).toThrow(/damaged/);
    const res = await exec(["daemon", "status"]);
    expect(res.code).toBe(1);
    expect(res.err.join("\n")).toMatch(/damaged.*echorank login/);
    writeFileSync(paths(home).config, JSON.stringify({ serverUrl: "https://a.test" }));
    expect(() => readConfig(home)).toThrow(/damaged/);
  });
});

describe("login", () => {
  it("verifies with one heartbeat, prints the device name and what was detected, then saves", async () => {
    fakeClaude();
    const server = await startServer();
    const res = await exec(["login", "--server", `${server.url}/`, "--token", TOKEN]);
    expect(res.err).toEqual([]);
    expect(res.code).toBe(0);
    expect(res.out[0]).toBe(`Paired with ${server.url} as "Test laptop"`);
    expect(res.out.join("\n")).toMatch(/claude\s+9\.9\.9 \(Fake Claude\)\s+\d+/);
    expect(res.out.join("\n")).toContain("multica: not installed");
    expect(res.out.at(-1)).toContain("echorank daemon start");
    expect(res.all()).not.toContain(TOKEN);
    expect(server.requests.map((r) => [r.path, r.auth])).toEqual([["/api/daemon/heartbeat", `Bearer ${TOKEN}`]]);
    expect(JSON.parse(server.requests[0].body)).toMatchObject({ platform: process.platform, daemonVersion: "0.0.0-dev", clis: [{ cli: "claude", version: "9.9.9 (Fake Claude)" }], multica: null });
    expect(readConfig(home)).toEqual({ serverUrl: server.url, token: TOKEN, deviceName: "Test laptop" });
    expect(mode(paths(home).config)).toBe(0o600);
    expect(mode(home)).toBe(0o700);
  });

  it("takes the token from the environment, then from standard input, and keeps daemon preferences", async () => {
    const server = await startServer();
    const fromEnv = await exec(["login", "--server", server.url], { env: { ECHORANK_HOME: home, ECHORANK_DEVICE_TOKEN: TOKEN }, readSecret: async () => { throw new Error("must not prompt"); } });
    expect(fromEnv.code).toBe(0);
    writeConfig(home, { ...readConfig(home)!, multica: true, concurrency: 5 });

    const prompts: string[] = [];
    const fromStdin = await exec(["login", "--server", server.url], { readSecret: async (prompt) => { prompts.push(prompt); return `${TOKEN}\n`; } });
    expect(fromStdin.code).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(fromStdin.all()).not.toContain(TOKEN);
    expect(readConfig(home)).toEqual({ serverUrl: server.url, token: TOKEN, multica: true, concurrency: 5, deviceName: "Test laptop" });

    const empty = await exec(["login", "--server", server.url], { readSecret: async () => "" });
    expect(empty.code).toBe(2);
    expect(empty.err.join("\n")).toMatch(/Missing the device token/);
  });

  it("saves nothing and exits 1 when the server answers 401", async () => {
    const server = await startServer();
    const wrong = "erd_wrong_token_value";
    const res = await exec(["login", "--server", server.url, "--token", wrong]);
    expect(res.code).toBe(1);
    expect(res.err.join("\n")).toMatch(/rejected the device token \(401\)/);
    expect(res.all()).not.toContain(wrong);
    expect(server.requests).toHaveLength(1);
    expect(existsSync(paths(home).config)).toBe(false);

    // A previous login survives a failed one.
    writeConfig(home, { serverUrl: "https://old.example.com", token: TOKEN });
    expect((await exec(["login", "--server", server.url, "--token", wrong])).code).toBe(1);
    expect(readConfig(home)).toEqual({ serverUrl: "https://old.example.com", token: TOKEN });
  });

  it("refuses an unsafe URL or a token of the wrong kind without contacting anything", async () => {
    const fetched: string[] = [];
    const noFetch = (async (input: string | URL | Request) => { fetched.push(String(input)); throw new TypeError("fetch failed"); }) as typeof fetch;
    const plain = await exec(["login", "--server", "http://echorank.example.com", "--token", TOKEN], { fetch: noFetch });
    expect(plain.code).toBe(2);
    expect(plain.err.join("\n")).toMatch(/unencrypted/);
    for (const argv of [["--server", "https://user:pw@example.com", "--token", TOKEN], ["--server", "ftp://example.com", "--token", TOKEN], ["--server", "https://example.com", "--token", "ert_personal_token"], ["--token", TOKEN]]) {
      const res = await exec(["login", ...argv], { fetch: noFetch });
      expect([argv.join(" "), res.code]).toEqual([argv.join(" "), 2]);
      expect(res.all()).not.toContain("ert_personal_token");
    }
    expect(fetched).toEqual([]);
    expect(existsSync(home)).toBe(false);
  });

  it("remembers --insecure, and reports an unreachable server without quoting the URL or the token", async () => {
    const seen: string[] = [];
    const fake = (async (input: string | URL | Request) => { seen.push(String(input)); return new Response(JSON.stringify({ device: DEVICE, heartbeatIntervalMs: 30_000 }), { status: 200 }); }) as typeof fetch;
    const res = await exec(["login", "--server", "http://192.168.1.10:3000", "--insecure", "--token", TOKEN], { fetch: fake });
    expect(res.code).toBe(0);
    expect(seen).toEqual(["http://192.168.1.10:3000/api/daemon/heartbeat"]);
    expect(readConfig(home)).toEqual({ serverUrl: "http://192.168.1.10:3000", token: TOKEN, insecure: true, deviceName: "Test laptop" });

    const down = await exec(["login", "--server", "https://down.example.com", "--token", "erd_other"], { fetch: (async () => { throw new TypeError("fetch failed: https://down.example.com erd_other"); }) as typeof fetch });
    expect(down.code).toBe(1);
    expect(down.err).toEqual(["Could not reach the server"]);
    const odd = await exec(["login", "--server", "https://odd.example.com", "--token", TOKEN], { fetch: (async () => new Response("<html>", { status: 200 })) as typeof fetch });
    expect(odd.code).toBe(1);
    expect(odd.err.join("\n")).toMatch(/unexpected response/);
    expect(readConfig(home)?.serverUrl).toBe("http://192.168.1.10:3000");
  });
});

describe("agents", () => {
  it("lists what the device has without a login or a server", async () => {
    fakeClaude();
    const noFetch = (async () => { throw new Error("no server needed"); }) as typeof fetch;
    const tableOut = await exec(["agents"], { fetch: noFetch });
    expect(tableOut.code).toBe(0);
    expect(tableOut.out[0]).toMatch(/^CLI\s+VERSION\s+MODELS$/);
    expect(tableOut.out[1]).toMatch(/^claude\s+9\.9\.9 \(Fake Claude\)\s+\d+$/);
    const json = await exec(["agents", "--output", "json"], { fetch: noFetch });
    const parsed = JSON.parse(json.out.join("\n"));
    expect(parsed.multica).toBeNull();
    expect(parsed.clis).toHaveLength(1);
    expect(parsed.clis[0]).toMatchObject({ cli: "claude", version: "9.9.9 (Fake Claude)" });
    expect(parsed.clis[0].models.length).toBeGreaterThan(0);

    vi.stubEnv("CLAUDE_CLI_BIN", path.join(dir, "gone"));
    expect((await exec(["agents"])).out[0]).toBe("No claude / codex / agy CLI found on PATH");
  });
});

describe("daemon in the background", () => {
  it("starts detached, reports status, shows logs, refuses a second start, stops, restarts and logs out", async () => {
    fakeClaude();
    const server = await startServer();
    // The token arrives on a pipe, as `echo $TOKEN | echorank login --server …` would send it.
    const login = await cli(["login", "--server", server.url], { input: `${TOKEN}\n` });
    expect(login.stderr).toBe("");
    expect(login.code).toBe(0);
    expect(login.stdout).toContain(`Paired with ${server.url} as "Test laptop"`);
    expect(JSON.parse(server.requests[0].body).daemonVersion).toBe(pkg.version);

    const start = await cli(["daemon", "start", "--concurrency", "3"]);
    expect(start.stderr).toBe("");
    expect(start.code).toBe(0);
    const pid = Number(start.stdout.match(/^Daemon started \(pid (\d+)\), paired as "Test laptop"$/m)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(isAlive(pid)).toBe(true);
    expect(readFileSync(paths(home).pid, "utf8").trim()).toBe(String(pid));
    expect(runningDaemon(home)).toMatchObject({ pid, state: { device: DEVICE, concurrency: 3, multica: false } });
    // The token is not on the daemon's command line, and --concurrency was saved for the next start.
    const args = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout;
    expect(args).toContain("daemon start --foreground");
    expect(args).not.toContain("erd_");
    expect(readConfig(home)).toMatchObject({ concurrency: 3, token: TOKEN });

    const again = await cli(["daemon", "start"]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(`already running (pid ${pid})`);
    const direct = await cli(["daemon", "start", "--foreground"]);
    expect(direct.code).toBe(1);
    expect(direct.stderr).toContain(`already running (pid ${pid})`);
    expect(isAlive(pid)).toBe(true);
    expect(readFileSync(paths(home).pid, "utf8").trim()).toBe(String(pid));

    const status = await cli(["daemon", "status", "--output", "json"]);
    expect(status.code).toBe(0);
    const info = JSON.parse(status.stdout);
    expect(info).toMatchObject({
      version: pkg.version, running: true, pid, paired: true, loggedIn: true, serverUrl: server.url, deviceName: "Test laptop",
      multicaEnabled: false, concurrency: 3, autostart: { enabled: false }, multica: null, clis: [{ cli: "claude", version: "9.9.9 (Fake Claude)" }],
    });
    expect(info.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(status.stdout).not.toMatch(/erd_|token/i);
    const statusTable = await cli(["daemon", "status"]);
    expect(statusTable.stdout).toMatch(new RegExp(`^Daemon:\\s+running \\(pid ${pid}, up \\d+s\\)$`, "m"));
    expect(statusTable.stdout).toMatch(/^Device:\s+"Test laptop"$/m);
    expect(statusTable.stdout).toMatch(/^Autostart:\s+disabled$/m);
    expect(statusTable.stdout).not.toContain("erd_");

    const logs = await cli(["daemon", "logs", "-n", "20"]);
    expect(logs.stdout).toMatch(new RegExp(`EchoRank daemon ${pkg.version.replace(/\./g, "\\.")} -> ${server.url} \\(concurrency 3, multica disabled\\)`));
    expect(logs.stdout).toContain('Paired as "Test laptop" (dev-1)');
    expect((await cli(["daemon", "logs", "-n", "1"])).stdout.trim().split("\n")).toHaveLength(1);
    await vi.waitFor(() => expect(server.of("/jobs/claim").length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(server.requests.every((r) => r.auth === `Bearer ${TOKEN}`)).toBe(true);

    const stop = await cli(["daemon", "stop"]);
    expect(stop.code).toBe(0);
    expect(stop.stdout).toContain(`Daemon stopped (pid ${pid})`);
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(paths(home).pid)).toBe(false);
    expect(existsSync(paths(home).state)).toBe(false);
    expect((await cli(["daemon", "stop"])).stdout).toContain("not running");
    const stopped = JSON.parse((await cli(["daemon", "status", "--output", "json"])).stdout);
    expect(stopped).toMatchObject({ running: false, pid: null, paired: false, uptimeSeconds: null, deviceName: "Test laptop", concurrency: 3 });

    const restart = await cli(["daemon", "restart", "--multica"]);
    expect(restart.code).toBe(0);
    const second = Number(restart.stdout.match(/Daemon started \(pid (\d+)\)/)?.[1]);
    expect(second).not.toBe(pid);
    expect(JSON.parse((await cli(["daemon", "status", "--output", "json"])).stdout)).toMatchObject({ running: true, pid: second, multicaEnabled: true, concurrency: 3 });
    const restarted = await cli(["daemon", "restart", "--no-multica"]);
    const third = Number(restarted.stdout.match(/Daemon started \(pid (\d+)\)/)?.[1]);
    expect(restarted.stdout).toContain(`Daemon stopped (pid ${second})`);
    expect(isAlive(second)).toBe(false);
    expect(isAlive(third)).toBe(true);
    expect(readConfig(home)?.multica).toBe(false);

    const logout = await cli(["logout"]);
    expect(logout.code).toBe(0);
    expect(logout.stdout).toContain(`Daemon stopped (pid ${third})`);
    expect(isAlive(third)).toBe(false);
    expect(existsSync(paths(home).config)).toBe(false);
    expect((await cli(["logout"])).stdout).toContain("Not logged in");

    // Nothing the daemon or the commands wrote names the token.
    const log = readFileSync(paths(home).log, "utf8");
    expect(log).toContain("Stopping");
    expect(log).not.toMatch(/erd_/);
    for (const output of [login, start, again, status, statusTable, logs, stop, restart, logout]) expect(output.stdout + output.stderr).not.toContain(TOKEN);
    // HOME was redirected: nothing was written outside the test directory's stand-ins.
    expect(readdirSync(user)).toEqual([]);
  }, 90_000);

  it("reports why a daemon that exits at once did not start, and leaves no pid file", async () => {
    const server = await startServer();
    const none = await cli(["daemon", "start"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("Not logged in");
    // Under a service manager "no login" must not look like a crash to restart.
    expect((await cli(["daemon", "start", "--foreground"])).code).toBe(78);

    const revoked = "erd_revoked_token_value";
    writeConfig(home, { serverUrl: server.url, token: revoked });
    const start = await cli(["daemon", "start"]);
    expect(start.code).toBe(1);
    expect(start.stderr).toMatch(/The daemon did not start: The server rejected the device token \(401\)/);
    expect(existsSync(paths(home).pid)).toBe(false);
    expect(existsSync(paths(home).state)).toBe(false);
    const foreground = await cli(["daemon", "start", "--foreground"]);
    expect(foreground.code).toBe(78);
    expect(start.stdout + start.stderr + foreground.stdout + foreground.stderr + readFileSync(paths(home).log, "utf8")).not.toContain(revoked);
    expect(server.requests.every((r) => r.path === "/api/daemon/heartbeat")).toBe(true);
  }, 60_000);

  it("stops gracefully on SIGTERM when run in the foreground", async () => {
    const server = await startServer();
    writeConfig(home, { serverUrl: server.url, token: TOKEN });
    const running = cli(["daemon", "start", "--foreground"]);
    await vi.waitFor(() => expect(runningDaemon(home)?.state?.device).toEqual(DEVICE), { timeout: 20_000, interval: 50 });
    const { pid } = runningDaemon(home)!;
    process.kill(pid, "SIGTERM");
    const done = await running;
    expect(done.code).toBe(0);
    expect(done.stdout).toMatch(/Paired as "Test laptop"[\s\S]*Stopping/);
    expect(done.stdout).not.toContain(TOKEN);
    expect(existsSync(paths(home).pid)).toBe(false);
  }, 60_000);
});

describe("pid file", () => {
  it("treats the pid of a dead process as stale and cleans up", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    mkdirSync(home);
    writeFileSync(paths(home).pid, `${dead}\n`);
    writeFileSync(paths(home).state, JSON.stringify({ pid: dead, startedAt: new Date().toISOString(), version: "1", multica: false, concurrency: 2, device: DEVICE }));
    const status = await exec(["daemon", "status", "--output", "json"]);
    expect(JSON.parse(status.out.join("\n"))).toMatchObject({ running: false, pid: null, paired: false, loggedIn: false, serverUrl: null });
    expect(existsSync(paths(home).pid)).toBe(false);
    expect(existsSync(paths(home).state)).toBe(false);
    writeFileSync(paths(home).pid, "not a pid\n");
    expect(runningDaemon(home)).toBeNull();
  });

  it("never signals a live process that is not a daemon (a reused pid)", async () => {
    const bystander = spawn("sleep", ["30", dir], { stdio: "ignore" });
    cleanups.push(() => { bystander.kill("SIGKILL"); });
    mkdirSync(home);
    writeFileSync(paths(home).pid, `${bystander.pid}\n`);
    const stop = await exec(["daemon", "stop"]);
    expect(stop.code).toBe(0);
    expect(stop.out).toEqual(["The daemon is not running"]);
    expect(isAlive(bystander.pid!)).toBe(true);
    expect(bystander.signalCode).toBeNull();
    expect(existsSync(paths(home).pid)).toBe(false);
  });

  it("starts over a stale pid file", async () => {
    const server = await startServer();
    writeConfig(home, { serverUrl: server.url, token: TOKEN });
    writeFileSync(paths(home).pid, `${spawnSync(process.execPath, ["-e", ""]).pid}\n`);
    const start = await cli(["daemon", "start"]);
    expect(start.code).toBe(0);
    expect(start.stdout).toMatch(/Daemon started \(pid \d+\), paired as "Test laptop"/);
    expect((await cli(["daemon", "stop"])).stdout).toContain("Daemon stopped");
  }, 60_000);
});

describe("daemon logs", () => {
  it("prints the last lines and follows the file", async () => {
    expect((await exec(["daemon", "logs"])).out).toEqual([`No log yet (${paths(home).log})`]);
    mkdirSync(home);
    writeFileSync(paths(home).log, Array.from({ length: 120 }, (_, i) => `line ${i + 1}\n`).join(""));
    expect((await exec(["daemon", "logs"])).out).toEqual(Array.from({ length: 50 }, (_, i) => `line ${i + 71}`));
    expect((await exec(["daemon", "logs", "-n", "2"])).out).toEqual(["line 119", "line 120"]);
    expect((await exec(["daemon", "logs", "--lines", "500"])).out).toHaveLength(120);

    const stop = new AbortController();
    const c = context({ signal: stop.signal });
    const following = run(["daemon", "logs", "-f", "-n", "1"], c.ctx);
    await vi.waitFor(() => expect(c.out).toEqual(["line 120"]));
    appendFileSync(paths(home).log, "line 121\nline 1");
    await vi.waitFor(() => expect(c.out).toEqual(["line 120", "line 121"]), { timeout: 5_000 });
    appendFileSync(paths(home).log, "22\n");
    await vi.waitFor(() => expect(c.out).toEqual(["line 120", "line 121", "line 122"]), { timeout: 5_000 });
    stop.abort();
    expect(await following).toBe(0);
  });
});

describe("autostart", () => {
  const spec: ServiceSpec = { program: ["/usr/local/bin/node", "/Users/me/.echorank/bin/echorank.mjs", "daemon", "start", "--foreground"], logFile: "/Users/me/.echorank/daemon.log", path: "/opt/homebrew/bin:/usr/bin:/bin" };

  it("writes a launchd agent that keeps the daemon alive, with the caller's PATH and no token", () => {
    expect(launchdPlistPath("/Users/me")).toBe("/Users/me/Library/LaunchAgents/tr.echorank.daemon.plist");
    expect(launchdPlist(spec)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>tr.echorank.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/me/.echorank/bin/echorank.mjs</string>
    <string>daemon</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>130</integer>
  <key>StandardOutPath</key>
  <string>/Users/me/.echorank/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/me/.echorank/daemon.log</string>
</dict>
</plist>
`);
    const odd = launchdPlist({ ...spec, program: ["/opt/a&b/node", "/tmp/<x>.mjs"], home: "/srv/echo & rank" });
    expect(odd).toContain("<string>/opt/a&amp;b/node</string>");
    expect(odd).toContain("<string>/tmp/&lt;x&gt;.mjs</string>");
    expect(odd).toContain("<key>ECHORANK_HOME</key>\n    <string>/srv/echo &amp; rank</string>");
  });

  it("writes a systemd user unit that restarts the daemon, except when it has no usable login", () => {
    expect(systemdUnitPath("/home/me")).toBe("/home/me/.config/systemd/user/echorank-daemon.service");
    expect(systemdUnitPath("/home/me", { XDG_CONFIG_HOME: "/home/me/.xdg" })).toBe("/home/me/.xdg/systemd/user/echorank-daemon.service");
    expect(systemdUnit({ ...spec, program: ["/usr/bin/node", "/home/me/.echorank/bin/echorank.mjs", "daemon", "start", "--foreground"], logFile: "/home/me/.echorank/daemon.log", path: "/home/me/.local/bin:/usr/bin" })).toBe(`[Unit]
Description=EchoRank agent daemon

[Service]
Type=simple
ExecStart="/usr/bin/node" "/home/me/.echorank/bin/echorank.mjs" "daemon" "start" "--foreground"
Environment="PATH=/home/me/.local/bin:/usr/bin"
Restart=always
RestartSec=10
RestartPreventExitStatus=78
TimeoutStopSec=130
KillMode=mixed
StandardOutput=append:/home/me/.echorank/daemon.log
StandardError=append:/home/me/.echorank/daemon.log

[Install]
WantedBy=default.target
`);
    const odd = systemdUnit({ ...spec, program: ["/opt/my node/node", '/tmp/100%/"$x".mjs'], home: "/srv/50%" });
    expect(odd).toContain('ExecStart="/opt/my node/node" "/tmp/100%%/\\"$$x\\".mjs"');
    expect(odd).toContain('Environment="ECHORANK_HOME=/srv/50%%"\nRestart=always');
  });

  it("installs, starts through and removes the launchd agent, and leaves a daemon it does not own alone", async () => {
    const plist = launchdPlistPath(user);
    expect((await exec(["daemon", "autostart", "status"])).out).toEqual(["Autostart is disabled"]);
    expect((await exec(["daemon", "autostart"])).out).toEqual(["Autostart is disabled"]);
    expect((await exec(["daemon", "autostart", "disable"])).out).toEqual(["Autostart is not enabled"]);

    const loggedOut = await exec(["daemon", "autostart", "enable"]);
    expect(loggedOut.code).toBe(1);
    expect(loggedOut.err.join("\n")).toContain("Not logged in");
    writeConfig(home, { serverUrl: "https://echorank.example.com", token: TOKEN });
    const fromSource = await exec(["daemon", "autostart", "enable"], { bundled: false });
    expect(fromSource.code).toBe(1);
    expect(fromSource.calls).toEqual([]);
    expect(existsSync(plist)).toBe(false);

    const c = context();
    expect(await run(["daemon", "autostart", "enable"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["launchctl print gui/501/tr.echorank.daemon", `launchctl bootstrap gui/501 ${plist}`]);
    expect(readFileSync(plist, "utf8")).toBe(launchdPlist({ program: ["/usr/local/bin/node", program, "daemon", "start", "--foreground"], logFile: paths(home).log, path: "/opt/tools/bin:/usr/bin", home }));
    expect(readFileSync(plist, "utf8")).not.toContain("erd_");
    expect(c.out[0]).toBe(`Autostart enabled (launchd: ${plist})`);
    // No daemon exists in this test: the wait ends with "not paired yet" instead of hanging.
    expect(c.out.at(-1)).toMatch(/not paired yet/);

    expect(await run(["daemon", "autostart", "status"], c.ctx)).toBe(0);
    expect(c.out.at(-1)).toBe(`Autostart is enabled (launchd: ${plist})`);
    c.out.length = 0;
    expect(await run(["daemon", "status", "--output", "json"], c.ctx)).toBe(0);
    expect(JSON.parse(c.out.join("\n")).autostart).toEqual({ supported: true, enabled: true, manager: "launchd" });

    // start / stop / restart go through launchd while autostart is on (KeepAlive would undo a plain kill).
    c.calls.length = 0;
    expect(await run(["daemon", "stop"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["launchctl print gui/501/tr.echorank.daemon", "launchctl bootout gui/501/tr.echorank.daemon", "launchctl print gui/501/tr.echorank.daemon"]);
    c.calls.length = 0;
    expect(await run(["daemon", "start"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["launchctl print gui/501/tr.echorank.daemon", `launchctl bootstrap gui/501 ${plist}`]);
    c.calls.length = 0;
    expect(await run(["daemon", "start"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["launchctl print gui/501/tr.echorank.daemon", "launchctl kickstart gui/501/tr.echorank.daemon"]);
    expect(existsSync(paths(home).pid)).toBe(false);

    c.calls.length = 0;
    expect(await run(["daemon", "autostart", "disable"], c.ctx)).toBe(0);
    expect(c.calls).toContain("launchctl bootout gui/501/tr.echorank.daemon");
    expect(existsSync(plist)).toBe(false);

    const failing = await exec(["daemon", "autostart", "enable"], { system: async (_bin, args) => ({ stdout: "", stderr: args[0] === "bootstrap" ? "Bootstrap failed: 5: Input/output error\nmore" : "", code: args[0] === "print" ? 113 : 5 }) });
    expect(failing.code).toBe(1);
    expect(failing.err).toEqual([`launchctl bootstrap gui/501 ${plist} failed: Bootstrap failed: 5: Input/output error`]);
  });

  it("installs a systemd user unit on Linux, hints at lingering, and logout removes it", async () => {
    const unit = systemdUnitPath(user);
    writeConfig(home, { serverUrl: "https://echorank.example.com", token: TOKEN });
    const c = context({ platform: "linux" });
    expect(await run(["daemon", "autostart", "enable"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now echorank-daemon.service"]);
    expect(readFileSync(unit, "utf8")).toBe(systemdUnit({ program: ["/usr/local/bin/node", program, "daemon", "start", "--foreground"], logFile: paths(home).log, path: "/opt/tools/bin:/usr/bin", home }));
    expect(c.out.join("\n")).toContain("loginctl enable-linger");

    c.calls.length = 0;
    expect(await run(["daemon", "restart"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["systemctl --user stop echorank-daemon.service", "systemctl --user start echorank-daemon.service"]);

    c.calls.length = 0;
    expect(await run(["logout"], c.ctx)).toBe(0);
    expect(c.calls).toEqual(["systemctl --user stop echorank-daemon.service", "systemctl --user disable --now echorank-daemon.service", "systemctl --user daemon-reload"]);
    expect(existsSync(unit)).toBe(false);
    expect(existsSync(paths(home).config)).toBe(false);

    const unsupported = await exec(["daemon", "autostart", "enable"], { platform: "freebsd" });
    expect(unsupported.code).toBe(1);
    expect((await exec(["daemon", "autostart", "status"], { platform: "freebsd" })).out).toEqual(["Autostart is not supported on this system"]);
  });
});

describe("update", () => {
  const NEW = "#!/usr/bin/env node\nconsole.log('new version');\n";
  const login = (url: string) => writeConfig(home, { serverUrl: url, token: TOKEN });

  it("downloads, verifies and atomically replaces the running program", async () => {
    const server = await startServer({ version: "9.9.9", sha256: sha256(NEW), body: NEW });
    login(server.url);
    chmodSync(program, 0o700);
    const res = await exec(["update"]);
    expect(res.err).toEqual([]);
    expect(res.code).toBe(0);
    expect(res.out).toEqual(["Updated echorank 0.0.0-dev -> 9.9.9", 'Run "echorank daemon restart" so the daemon uses the new version.']);
    expect(readFileSync(program, "utf8")).toBe(NEW);
    expect(mode(program)).toBe(0o755);
    expect(readdirSync(path.dirname(program))).toEqual(["echorank.mjs"]);
    // The program is public: the device token is not sent for it.
    expect(server.requests.map((r) => [r.path, r.auth])).toEqual([["/api/cli/version", undefined], ["/api/cli/echorank.mjs", undefined]]);
    // The replaced file is what runs next.
    expect((await cli(["version"])).stdout).toBe("new version\n");
  });

  it("does nothing when the checksum already matches", async () => {
    const current = readFileSync(program);
    const server = await startServer({ version: pkg.version, sha256: sha256(current), body: "never downloaded" });
    login(server.url);
    const res = await exec(["update"]);
    expect(res.code).toBe(0);
    expect(res.out).toEqual(["Already up to date (0.0.0-dev)"]);
    expect(server.requests.map((r) => r.path)).toEqual(["/api/cli/version"]);
    expect(readFileSync(program).equals(current)).toBe(true);
  });

  it("keeps the program when the download does not match the announced checksum", async () => {
    const current = readFileSync(program);
    const server = await startServer({ version: "9.9.9", sha256: sha256("what the server meant to ship"), body: NEW });
    login(server.url);
    const res = await exec(["update"]);
    expect(res.code).toBe(1);
    expect(res.err.join("\n")).toMatch(/does not match the checksum/);
    expect(readFileSync(program).equals(current)).toBe(true);
    expect(readdirSync(path.dirname(program))).toEqual(["echorank.mjs"]);
  });

  it("refuses from source, without a login, and with a server that has no CLI to ship", async () => {
    const fetched: string[] = [];
    const noFetch = (async (input: string | URL | Request) => { fetched.push(String(input)); throw new TypeError("fetch failed"); }) as typeof fetch;
    const loggedOut = await exec(["update"], { fetch: noFetch });
    expect(loggedOut.code).toBe(1);
    expect(loggedOut.err.join("\n")).toContain("Not logged in");
    const server = await startServer();
    login(server.url);
    const dev = await exec(["update"], { bundled: false, fetch: noFetch });
    expect(dev.code).toBe(1);
    expect(dev.err.join("\n")).toMatch(/runs from source/);
    expect(fetched).toEqual([]);

    const current = readFileSync(program);
    const missing = await exec(["update"]);
    expect(missing.code).toBe(1);
    expect(missing.err.join("\n")).toContain("HTTP 404");
    for (const body of [{ version: "1.0.0", sha256: "abc" }, { sha256: sha256("x") }, "<html>"]) {
      const bad = await exec(["update"], { fetch: (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 })) as typeof fetch });
      expect(bad.code).toBe(1);
      expect(bad.err.join("\n")).toMatch(/unexpected response/);
    }
    expect(readFileSync(program).equals(current)).toBe(true);
  });
});

describe("the built program", () => {
  it("is one executable file with a shebang, the package version and a matching version.json", () => {
    const built = readFileSync(path.join(buildDir, "echorank.mjs"));
    expect(readdirSync(buildDir).sort()).toEqual(["echorank.mjs", "version.json"]);
    expect(built.subarray(0, 20).toString()).toBe("#!/usr/bin/env node\n");
    expect(mode(path.join(buildDir, "echorank.mjs"))).toBe(0o755);
    expect(JSON.parse(readFileSync(path.join(buildDir, "version.json"), "utf8"))).toEqual({ version: pkg.version, sha256: sha256(built) });
    // Self-contained: nothing left to resolve from node_modules.
    const imports = [...built.toString().matchAll(/\bfrom\s*"([^"]+)"|\bimport\s*"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((name) => !name.startsWith("node:"))).toEqual([]);
  });

  it("runs from a directory without node_modules, by its own path", async () => {
    const version = await cli(["version"]);
    expect([version.code, version.stdout, version.stderr]).toEqual([0, `${pkg.version}\n`, ""]);
    const help = await cli(["help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain(`echorank ${pkg.version}`);
    const unknown = await cli(["deploy"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("Unknown command: deploy");
    // Executable directly through its shebang.
    expect(spawnSync(program, ["version"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: user, ECHORANK_HOME: home } as unknown as NodeJS.ProcessEnv }).stdout).toBe(`${pkg.version}\n`);
  });
});
