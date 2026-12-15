// The `echorank` program: pairs a device with an EchoRank server and runs the agent daemon on it.
// Bundled into one file by scripts/build-cli.ts; `run` takes everything it touches from `Ctx` so tests can drive it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { z } from "zod";
import type { DeviceCapabilities } from "../lib/agent-devices/protocol";
import { createClient, DaemonHttpError, UnauthorizedError } from "../lib/agent-daemon/client";
import { checkConcurrency, checkServerUrl, checkToken, DEFAULT_CONCURRENCY, UsageError } from "../lib/agent-daemon/config";
import { createDetector } from "../lib/agent-daemon/detect";
import { sleep } from "../lib/agent-daemon/exec";
import { buildHeartbeat, DAEMON_VERSION, executeJob, runDaemon } from "../lib/agent-daemon/loop";
import { killRunningClis } from "../lib/visibility-cli";
import { EXIT_CONFIG, LAUNCHD_LABEL, serviceManager, type ServiceManager, type System } from "./service";
import { claimPid, CliError, deleteConfig, homeDir, isAlive, paths, readConfig, readState, releasePid, runningDaemon, writeConfig, writeState, type CliConfig, type DaemonState, type Env } from "./state";

export type Ctx = {
  env: Env;
  out(line: string): void;
  err(line: string): void;
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  userHome: string;
  uid: number;
  /** The running program file: what `update` replaces. */
  script: string;
  /** How to start this program again: node, its flags, the program file. */
  self: string[];
  /** False when running from source: no `update`, no autostart. */
  bundled: boolean;
  /** One line from standard input, not echoed on a terminal. */
  readSecret(prompt: string): Promise<string>;
  /** Runs launchctl / systemctl. */
  system: System;
  /** Ends `daemon logs -f` (a terminal user presses Ctrl-C instead). */
  signal?: AbortSignal;
  /** How long `daemon start` waits for the daemon to pair before it reports "not paired yet". */
  startWaitMs?: number;
};

type Flags = Record<string, string | boolean | undefined>;
type Command = {
  usage: string;
  about: string;
  details?: string;
  options?: NonNullable<ParseArgsConfig["options"]>;
  /** How many positional arguments the command takes (default none). */
  positionals?: number;
  run(ctx: Ctx, flags: Flags, args: string[]): Promise<number>;
};

const START_WAIT_MS = 20_000;
/** The daemon drains running jobs for 2 minutes; a little more before `stop` gives up. */
const STOP_WAIT_MS = 135_000;
const MAX_LOG_BYTES = 5_000_000;
const text = (value: string | boolean | undefined) => (typeof value === "string" ? value.trim() : "");

const home = (ctx: Ctx) => homeDir(ctx.env, ctx.userHome);
const manager = (ctx: Ctx) => serviceManager(ctx);
function requireConfig(ctx: Ctx): CliConfig {
  const config = readConfig(home(ctx));
  if (!config) throw new CliError('Not logged in. Run "echorank login --server <url>" first.');
  return config;
}
function outputFormat(flags: Flags): "table" | "json" {
  const format = text(flags.output) || "table";
  if (format !== "table" && format !== "json") throw new UsageError("--output must be table or json");
  return format;
}
function table(rows: string[][]): string[] {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => row[col].length)));
  return rows.map((row) => row.map((cell, col) => (col === row.length - 1 ? cell : cell.padEnd(widths[col] + 2))).join(""));
}
function duration(seconds: number): string {
  const parts = [[Math.floor(seconds / 86_400), "d"], [Math.floor(seconds / 3_600) % 24, "h"], [Math.floor(seconds / 60) % 60, "m"]] as const;
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).slice(0, 2).join(" ") || `${Math.max(0, Math.floor(seconds))}s`;
}

/** What this device has, as lines. Model lists and agent instructions stay out: only names, versions and counts. */
function describeCapabilities({ clis, multica }: DeviceCapabilities): string[] {
  const lines = clis.length
    ? table([["CLI", "VERSION", "MODELS"], ...clis.map((c) => [c.cli, c.version ?? "installed", String(c.models.length)])])
    : ["No claude / codex / agy CLI found on PATH"];
  lines.push("");
  if (!multica) return [...lines, "multica: not installed"];
  lines.push(`multica: ${multica.version ?? "installed"}, daemon ${multica.daemonRunning ? "running" : "not running"}, prompts ${multica.enabled ? "enabled" : 'disabled (allow with "echorank daemon start --multica")'}`);
  if (multica.agents.length) lines.push(...table([["AGENT", "NAME", "CLI"], ...multica.agents.map((a) => [a.id, a.name, a.provider ?? "-"])]));
  return lines;
}

// ---- login / logout ----

async function login(ctx: Ctx, flags: Flags): Promise<number> {
  const server = text(flags.server) || ctx.env.ECHORANK_SERVER_URL?.trim();
  if (!server) throw new UsageError("Missing the server URL (--server <url>)");
  const insecure = Boolean(flags.insecure);
  const serverUrl = checkServerUrl(server, insecure);
  const token = checkToken(text(flags.token) || ctx.env.ECHORANK_DEVICE_TOKEN?.trim() || (await ctx.readSecret("Device token (erd_...): ")));
  // Daemon preferences survive a new login; a damaged file is simply replaced.
  let previous: CliConfig | null = null;
  try { previous = readConfig(home(ctx)); } catch { /* replaced below */ }
  const prefs = { ...(previous?.multica !== undefined ? { multica: previous.multica } : {}), ...(previous?.concurrency ? { concurrency: previous.concurrency } : {}) };

  const capabilities = await createDetector({ multicaEnabled: prefs.multica ?? false })();
  // The proof that URL and token belong together; a 401 throws before anything is saved.
  const { device } = await createClient({ server: serverUrl, token, fetch: ctx.fetch }).heartbeat(buildHeartbeat(capabilities));
  writeConfig(home(ctx), { serverUrl, token, ...(insecure ? { insecure: true } : {}), ...prefs, deviceName: device.name });

  ctx.out(`Paired with ${serverUrl} as "${device.name}"`);
  ctx.out("");
  for (const line of describeCapabilities(capabilities)) ctx.out(line);
  ctx.out("");
  ctx.out(runningDaemon(home(ctx)) || manager(ctx)?.installed() ? 'The daemon still runs with the previous login: run "echorank daemon restart".' : 'Start the daemon with "echorank daemon start".');
  return 0;
}

async function logout(ctx: Ctx): Promise<number> {
  const service = manager(ctx);
  await stopDaemon(ctx);
  // A service left behind would start a daemon that has no login, at every login of the user.
  if (service?.installed()) { await service.uninstall(); ctx.out("Autostart disabled"); }
  let had = true;
  try { had = readConfig(home(ctx)) !== null; } catch { /* damaged: delete it */ }
  deleteConfig(home(ctx));
  ctx.out(had ? "Logged out: the server URL and device token were removed from this device. Revoke the device in Settings -> Agent devices if it should not pair again." : "Not logged in");
  return 0;
}

// ---- daemon ----

const startOptions = {
  foreground: { type: "boolean" },
  multica: { type: "boolean" },
  "no-multica": { type: "boolean" },
  concurrency: { type: "string" },
} satisfies ParseArgsConfig["options"];

/** `--multica` / `--no-multica` / `--concurrency` are preferences: saved, so restart and autostart keep them. */
function savePreferences(ctx: Ctx, config: CliConfig, flags: Flags): CliConfig {
  if (flags.multica && flags["no-multica"]) throw new UsageError("Use either --multica or --no-multica");
  const next = { ...config };
  if (flags.multica) next.multica = true;
  if (flags["no-multica"]) next.multica = false;
  if (flags.concurrency !== undefined) next.concurrency = checkConcurrency(text(flags.concurrency));
  if (next.multica !== config.multica || next.concurrency !== config.concurrency) writeConfig(home(ctx), next);
  return next;
}

/** The daemon itself, in this process. Service managers and the detached `daemon start` both end up here. */
async function foreground(ctx: Ctx, config: CliConfig): Promise<number> {
  const dir = home(ctx);
  const server = checkServerUrl(config.serverUrl, config.insecure);
  const multica = config.multica ?? false;
  const concurrency = config.concurrency ?? DEFAULT_CONCURRENCY;
  const other = claimPid(dir);
  if (other) throw new CliError(`The daemon is already running (pid ${other})`);
  const state: DaemonState = { pid: process.pid, startedAt: new Date().toISOString(), version: DAEMON_VERSION, multica, concurrency, device: null };
  writeState(dir, state);
  const release = () => releasePid(dir);
  process.once("exit", release);

  const log = (line: string) => ctx.out(`${new Date().toISOString()} ${line}`);
  const stop = new AbortController();
  const onSignal = () => {
    // A second signal does not wait for running jobs.
    if (stop.signal.aborted) process.exit(130);
    log("Stopping (send the signal again to quit without waiting for running jobs)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const detect = createDetector({ multicaEnabled: multica });
  // Also on the forced exit (second signal) and after the drain timeout: nothing keeps running without its timeout.
  process.once("exit", killRunningClis);
  log(`EchoRank daemon ${DAEMON_VERSION} -> ${server} (concurrency ${concurrency}, multica ${multica ? "enabled" : "disabled"})`);
  try {
    const reason = await runDaemon({
      client: createClient({ server, token: config.token, fetch: ctx.fetch }),
      detect,
      runJob: (job) => executeJob(job, { multicaEnabled: multica, detect }),
      signal: stop.signal,
      concurrency,
      log,
      onPaired: (device) => writeState(dir, { ...state, device }),
    });
    if (reason !== "unauthorized") return 0;
    if (ctx.env.XPC_SERVICE_NAME === LAUNCHD_LABEL && !stop.signal.aborted) {
      // launchd has no "do not restart on this exit status": exiting would start us again every 30 s, forever.
      log('Idle until "echorank login" and "echorank daemon restart" (or "echorank logout")');
      await new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return EXIT_CONFIG;
  } finally {
    release();
    process.off("exit", release);
    process.off("exit", killRunningClis);
    killRunningClis();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

const fileSize = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
/** The last thing the daemon logged after `offset`, without its timestamp: why it exited, or what it is waiting for. */
function lastLogLine(file: string, offset: number): string | undefined {
  try {
    const line = readFileSync(file, "utf8").slice(offset).split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
    return line?.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
  } catch { return undefined; }
}

/** Waits for a daemon started at or after `since` to pair. `exited` is known for our own child only. */
async function awaitPaired(ctx: Ctx, since: number, logOffset: number, exited: () => boolean = () => false): Promise<number> {
  const dir = home(ctx);
  const deadline = Date.now() + (ctx.startWaitMs ?? START_WAIT_MS);
  const fresh = () => { const state = readState(dir); return state && Date.parse(state.startedAt) >= since ? state : null; };
  for (;;) {
    const state = fresh();
    if (state?.device) { ctx.out(`Daemon started (pid ${state.pid}), paired as "${state.device.name}"`); return 0; }
    if (exited()) { ctx.err(`The daemon did not start: ${lastLogLine(paths(dir).log, logOffset) ?? 'see "echorank daemon logs"'}`); return 1; }
    if (Date.now() >= deadline) {
      const reason = lastLogLine(paths(dir).log, logOffset);
      ctx.out(`Daemon ${state ? `started (pid ${state.pid})` : "starting"}, not paired yet${reason ? `: ${reason}` : ""}. Check "echorank daemon status" and "echorank daemon logs".`);
      return 0;
    }
    await sleep(100);
  }
}

async function daemonStart(ctx: Ctx, flags: Flags): Promise<number> {
  const dir = home(ctx);
  let config: CliConfig;
  // No login is the one failure a service manager must not answer with a restart.
  try { config = requireConfig(ctx); } catch (err) { if (flags.foreground && err instanceof CliError) err.exit = EXIT_CONFIG; throw err; }
  config = savePreferences(ctx, config, flags);
  if (flags.foreground) return foreground(ctx, config);

  checkServerUrl(config.serverUrl, config.insecure);
  const running = runningDaemon(dir);
  if (running) throw new CliError(`The daemon is already running (pid ${running.pid}). "echorank daemon restart" applies a new login or new options.`);
  const { log } = paths(dir);
  const since = Date.now();
  const service = manager(ctx);
  if (service?.installed()) {
    // Autostart owns the daemon: a second one started here would fight it for the pid file.
    const offset = fileSize(log);
    await service.start();
    return awaitPaired(ctx, since, offset);
  }
  if (fileSize(log) > MAX_LOG_BYTES) renameSync(log, `${log}.1`);
  const offset = fileSize(log);
  const fd = openSync(log, "a", 0o600);
  let exited = false;
  // The token is not on the command line (visible in `ps`): the child reads config.json.
  const child = spawn(ctx.self[0], [...ctx.self.slice(1), "daemon", "start", "--foreground"], { detached: true, stdio: ["ignore", fd, fd], env: ctx.env as NodeJS.ProcessEnv });
  child.on("exit", () => { exited = true; });
  child.on("error", () => { exited = true; });
  child.unref();
  closeSync(fd);
  return awaitPaired(ctx, since, offset, () => exited);
}

/** Stops the daemon and waits until it is gone. False when there was nothing to stop. */
async function stopDaemon(ctx: Ctx): Promise<boolean> {
  const dir = home(ctx);
  const running = runningDaemon(dir);
  const service = manager(ctx);
  const managed = service?.installed() ?? false;
  if (!running && !managed) return false;
  // Under autostart the service manager must do it: launchd and systemd restart a daemon that is only killed.
  let serviceDone = !managed;
  const stopping = managed ? service!.stop().finally(() => { serviceDone = true; }) : Promise.resolve();
  if (!running) { await stopping; return false; }
  let signalled = false;
  let started = Date.now();
  let told = false;
  while (isAlive(running.pid)) {
    // Once the service manager is done, a daemon that is still there was started by hand and is ours to stop.
    if (serviceDone && !signalled) { signalled = true; started = Date.now(); try { process.kill(running.pid, "SIGTERM"); } catch { /* gone in between */ } }
    if (Date.now() - started > STOP_WAIT_MS) throw new CliError(`The daemon (pid ${running.pid}) did not stop. End it with: kill -9 ${running.pid}`);
    if (!told && Date.now() - started > 1_500) { told = true; ctx.out("Waiting for running prompts to finish (the daemon gives them up to 2 minutes) ..."); }
    await sleep(100);
  }
  await stopping;
  releasePid(dir, running.pid);
  ctx.out(`Daemon stopped (pid ${running.pid})`);
  return true;
}

async function daemonStop(ctx: Ctx): Promise<number> {
  if (!(await stopDaemon(ctx))) ctx.out("The daemon is not running");
  return 0;
}

async function daemonRestart(ctx: Ctx, flags: Flags): Promise<number> {
  requireConfig(ctx);
  await stopDaemon(ctx);
  return daemonStart(ctx, flags);
}

async function daemonStatus(ctx: Ctx, flags: Flags): Promise<number> {
  const format = outputFormat(flags);
  const dir = home(ctx);
  const config = readConfig(dir);
  const running = runningDaemon(dir);
  const service = manager(ctx);
  const state = running?.state ?? null;
  // What the running daemon was started with wins over a preference saved since.
  const multicaEnabled = state?.multica ?? config?.multica ?? false;
  const capabilities = await createDetector({ multicaEnabled })();
  const uptimeSeconds = state ? Math.max(0, Math.round((Date.now() - Date.parse(state.startedAt)) / 1000)) : null;
  // Built field by field: the token must never be one of them.
  const status = {
    version: DAEMON_VERSION,
    running: Boolean(running),
    pid: running?.pid ?? null,
    startedAt: state?.startedAt ?? null,
    uptimeSeconds,
    paired: Boolean(state?.device),
    loggedIn: Boolean(config),
    serverUrl: config?.serverUrl ?? null,
    deviceName: state?.device?.name ?? config?.deviceName ?? null,
    multicaEnabled,
    concurrency: state?.concurrency ?? config?.concurrency ?? DEFAULT_CONCURRENCY,
    autostart: { supported: Boolean(service), enabled: service?.installed() ?? false, manager: service?.kind ?? null },
    home: dir,
    logFile: paths(dir).log,
    clis: capabilities.clis,
    multica: capabilities.multica,
  };
  if (format === "json") { ctx.out(JSON.stringify(status, null, 2)); return 0; }
  const rows = [
    ["Daemon", running ? `running (pid ${running.pid}${uptimeSeconds !== null ? `, up ${duration(uptimeSeconds)}` : ""})` : "not running"],
    ["Server", status.serverUrl ?? 'not logged in (run "echorank login --server <url>")'],
    ["Device", status.deviceName ? `"${status.deviceName}"${running && !status.paired ? ' (not paired yet, see "echorank daemon logs")' : ""}` : "-"],
    ["Multica", multicaEnabled ? "enabled" : "disabled"],
    ["Concurrency", String(status.concurrency)],
    ["Autostart", service ? (status.autostart.enabled ? `enabled (${service.kind})` : "disabled") : "not supported on this system"],
    ["Version", status.version],
    ["Log", status.logFile],
  ];
  for (const line of table(rows.map(([key, value]) => [`${key}:`, value]))) ctx.out(line);
  ctx.out("");
  for (const line of describeCapabilities(capabilities)) ctx.out(line);
  return 0;
}

async function daemonLogs(ctx: Ctx, flags: Flags): Promise<number> {
  const count = flags.lines === undefined ? 50 : Number(text(flags.lines));
  if (!Number.isInteger(count) || count < 0) throw new UsageError("-n must be a whole number");
  const { log } = paths(home(ctx));
  let position = fileSize(log);
  if (!position && !flags.follow) { ctx.out(`No log yet (${log})`); return 0; }
  /** Bytes [from, to) of the log; a file that is gone reads as empty. */
  const read = (from: number, to: number): string => {
    if (to <= from) return "";
    let fd: number;
    try { fd = openSync(log, "r"); } catch { return ""; }
    try { const buffer = Buffer.alloc(to - from); return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, from)); } finally { closeSync(fd); }
  };
  // The tail of a long log: the last 2 MB hold far more than any sensible -n.
  const tail = read(Math.max(0, position - 2_000_000), position).split("\n");
  if (tail.at(-1) === "") tail.pop();
  for (const line of count ? tail.slice(-count) : []) ctx.out(line);
  if (!flags.follow) return 0;
  let pending = "";
  while (!ctx.signal?.aborted) {
    await sleep(300, ctx.signal);
    const size = fileSize(log);
    // Shorter than before: rotated or deleted, start over.
    if (size < position) position = 0;
    const complete = (pending + read(position, size)).split("\n");
    pending = complete.pop() ?? "";
    for (const line of complete) ctx.out(line);
    position = size;
  }
  return 0;
}

async function autostart(ctx: Ctx, _flags: Flags, [action = "status"]: string[]): Promise<number> {
  const service = manager(ctx);
  if (action === "status") {
    ctx.out(!service ? "Autostart is not supported on this system" : service.installed() ? `Autostart is enabled (${service.kind}: ${service.file})` : "Autostart is disabled");
    return 0;
  }
  if (action !== "enable" && action !== "disable") throw new UsageError(`Unknown autostart action: ${action}`);
  if (!service) throw new CliError("Autostart needs launchd (macOS) or systemd (Linux)");
  if (action === "disable") {
    if (!service.installed()) { ctx.out("Autostart is not enabled"); return 0; }
    await stopDaemon(ctx);
    await service.uninstall();
    ctx.out(`Autostart disabled (${service.file} removed). The daemon is stopped; "echorank daemon start" runs it until the next reboot.`);
    return 0;
  }
  if (!ctx.bundled) throw new CliError("Autostart needs the installed echorank program; this one runs from source.");
  requireConfig(ctx);
  // A daemon started by hand holds the pid file: the service's daemon would refuse to start next to it.
  await stopDaemon(ctx);
  const dir = home(ctx);
  const since = Date.now();
  const offset = fileSize(paths(dir).log);
  await service.install({ program: [...ctx.self, "daemon", "start", "--foreground"], logFile: paths(dir).log, path: ctx.env.PATH ?? "", ...(ctx.env.ECHORANK_HOME?.trim() ? { home: dir } : {}) });
  ctx.out(`Autostart enabled (${service.kind}: ${service.file})`);
  if (service.hint) ctx.out(service.hint);
  return awaitPaired(ctx, since, offset);
}

// ---- agents / update / version ----

async function agents(ctx: Ctx, flags: Flags): Promise<number> {
  const format = outputFormat(flags);
  let multicaEnabled = false;
  try { multicaEnabled = readConfig(home(ctx))?.multica ?? false; } catch { /* no usable config: report multica as disabled */ }
  const capabilities = await createDetector({ multicaEnabled })();
  if (format === "json") ctx.out(JSON.stringify(capabilities, null, 2));
  else for (const line of describeCapabilities(capabilities)) ctx.out(line);
  return 0;
}

const release = z.object({ version: z.string().min(1).max(50), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function update(ctx: Ctx): Promise<number> {
  if (!ctx.bundled) throw new CliError("update replaces the installed echorank program; this one runs from source (update the checkout instead).");
  const config = requireConfig(ctx);
  const server = checkServerUrl(config.serverUrl, config.insecure);
  // No token: the program is public. No redirects: the file must come from the server this device trusts.
  const get = async (name: string) => {
    const res = await ctx.fetch(`${server}/api/cli/${name}`, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new DaemonHttpError(res.status);
    return res;
  };
  const latest = release.safeParse(await (await get("version")).json().catch(() => undefined));
  if (!latest.success) throw new DaemonHttpError(0);
  if (latest.data.sha256 === sha256(readFileSync(ctx.script))) { ctx.out(`Already up to date (${DAEMON_VERSION})`); return 0; }
  const program = Buffer.from(await (await get("echorank.mjs")).arrayBuffer());
  if (sha256(program) !== latest.data.sha256) throw new CliError("The download does not match the checksum the server announced. Nothing was changed; try again.");
  // Written next to the program and renamed over it: a running daemon keeps its old file, nobody sees half of a new one.
  const tmp = `${ctx.script}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, program, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    renameSync(tmp, ctx.script);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new CliError(`Could not replace ${ctx.script} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  ctx.out(`Updated echorank ${DAEMON_VERSION} -> ${latest.data.version}`);
  ctx.out('Run "echorank daemon restart" so the daemon uses the new version.');
  return 0;
}

// ---- dispatch ----

const output = { output: { type: "string" } } satisfies ParseArgsConfig["options"];
const START_DETAILS = `  --foreground        Run in this terminal instead of the background (service managers use this)
  --multica           Allow prompts to be sent to the multica agents of this device's multica login
                      (as private chats; no issue is opened). Off by default: multica agents run
                      with full permissions. Saved until --no-multica.
  --no-multica        Turn that off again
  --concurrency <n>   Prompts run at the same time, 1-8 (default ${DEFAULT_CONCURRENCY}). Saved.`;

export const COMMANDS: Record<string, Command> = {
  login: {
    usage: "login --server <url> [--token <erd_...>] [--insecure]",
    about: "Pair this device with an EchoRank server",
    details: `  --server <url>      EchoRank server URL (https, or http for localhost)
  --token <erd_...>   Device token from Settings -> Agent devices. Without the flag it is read from
                      ECHORANK_DEVICE_TOKEN, then from standard input (flags are visible in the process list)
  --insecure          Allow a plain http:// server that is not localhost (remembered)`,
    options: { server: { type: "string" }, token: { type: "string" }, insecure: { type: "boolean" } },
    run: login,
  },
  logout: { usage: "logout", about: "Stop the daemon and remove the server URL and token from this device", run: logout },
  "daemon start": { usage: "daemon start [--foreground] [--multica | --no-multica] [--concurrency <n>]", about: "Start the daemon in the background", details: START_DETAILS, options: startOptions, run: daemonStart },
  "daemon stop": { usage: "daemon stop", about: "Stop the daemon; running prompts get up to 2 minutes to finish", run: daemonStop },
  "daemon restart": { usage: "daemon restart [--multica | --no-multica] [--concurrency <n>]", about: "Stop, then start: applies a new login, new options or an update", details: START_DETAILS.split("\n").slice(1).join("\n"), options: { multica: startOptions.multica, "no-multica": startOptions["no-multica"], concurrency: startOptions.concurrency }, run: daemonRestart },
  "daemon status": { usage: "daemon status [--output table|json]", about: "Daemon state, server, autostart and what this device can run", options: output, run: daemonStatus },
  "daemon logs": { usage: "daemon logs [-f] [-n <lines>]", about: "Show the daemon log (-f follows it, -n defaults to 50)", options: { follow: { type: "boolean", short: "f" }, lines: { type: "string", short: "n" } }, run: daemonLogs },
  "daemon autostart": { usage: "daemon autostart enable | disable | status", about: "Start the daemon at login (launchd on macOS, systemd on Linux)", positionals: 1, run: autostart },
  agents: { usage: "agents [--output table|json]", about: "List the agent CLIs and multica agents on this device", options: output, run: agents },
  update: { usage: "update", about: "Replace this program with the version your EchoRank server ships", run: update },
  version: { usage: "version", about: "Print the version", run: async (ctx) => { ctx.out(DAEMON_VERSION); return 0; } },
  help: { usage: "help [command]", about: "Show this text, or the options of one command", positionals: 2, run: async (ctx, _flags, args) => { ctx.out(helpFor(args)); return 0; } },
};

const commandList = (commands: Command[]) => commands.map((c) => `  ${c.usage}\n      ${c.about}`).join("\n");
export function helpText(): string {
  return `echorank ${DAEMON_VERSION}: pairs this device with an EchoRank server and runs the prompts it queues
with the agent CLIs installed here (claude, codex, agy) or with multica agents.

Usage: echorank <command> [options]

${commandList(Object.values(COMMANDS))}

State (config.json, daemon.pid, daemon.log) lives in ~/.echorank; set ECHORANK_HOME to move it.
"echorank <command> --help" shows the options of one command.`;
}
const commandHelp = (command: Command) => `Usage: echorank ${command.usage}\n\n${command.about}${command.details ? `\n\n${command.details}` : ""}`;
/** Help for `login`, `daemon` (the group) or `daemon start`; the general text for anything else. */
function helpFor(words: string[]): string {
  const name = words.join(" ");
  if (COMMANDS[name]) return commandHelp(COMMANDS[name]);
  const group = Object.entries(COMMANDS).filter(([key]) => key.startsWith(`${name} `));
  return name && group.length ? `Usage: echorank ${name} <command>\n\n${commandList(group.map(([, c]) => c))}` : helpText();
}

const HELP_FLAGS = new Set(["--help", "-h"]);

async function dispatch(argv: string[], ctx: Ctx): Promise<number> {
  const [first, second] = argv;
  if (!first || HELP_FLAGS.has(first)) { ctx.out(helpText()); return 0; }
  if (first === "--version" || first === "-v") return COMMANDS.version.run(ctx, {}, []);
  const name = second !== undefined && COMMANDS[`${first} ${second}`] ? `${first} ${second}` : COMMANDS[first] ? first : null;
  if (!name) {
    // `echorank daemon` and `echorank daemon --help` list the daemon commands.
    const isGroup = Object.keys(COMMANDS).some((key) => key.startsWith(`${first} `));
    if (isGroup && (second === undefined || HELP_FLAGS.has(second))) { ctx.out(helpFor([first])); return 0; }
    ctx.err(`Unknown command: ${isGroup ? `${first} ${second}` : first}\n\n${helpFor(isGroup ? [first] : [])}`);
    return 2;
  }
  const command = COMMANDS[name];
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(name.split(" ").length), options: { ...command.options, help: { type: "boolean", short: "h" } }, allowPositionals: true, strict: true });
    const extra = parsed.positionals[command.positionals ?? 0];
    if (extra !== undefined) throw new UsageError(`Unexpected argument: ${extra}`);
  } catch (err) {
    ctx.err(`${err instanceof Error ? err.message.split("\n")[0] : "Invalid arguments"}\n\n${commandHelp(command)}`);
    return 2;
  }
  if (parsed.values.help) { ctx.out(commandHelp(command)); return 0; }
  return command.run(ctx, parsed.values as Flags, parsed.positionals);
}

/** Runs one command line and returns the exit code. Errors become one line on stderr; the token is in none of them. */
export async function run(argv: string[], ctx: Ctx): Promise<number> {
  // The CLI runner stops an agent CLI and everything it started through its process group, which Windows lacks.
  if (ctx.platform === "win32") { ctx.err("echorank runs on macOS and Linux only. On Windows, use it inside WSL."); return 1; }
  try {
    return await dispatch(argv, ctx);
  } catch (err) {
    if (err instanceof UsageError) { ctx.err(err.message); return 2; }
    if (err instanceof CliError) { ctx.err(err.message); return err.exit; }
    if (err instanceof UnauthorizedError) ctx.err("The server rejected the device token (401): it was revoked or is wrong. Create a new one in Settings -> Agent devices.");
    else if (err instanceof DaemonHttpError) ctx.err(`The server answered ${err.status ? `HTTP ${err.status}` : "with an unexpected response"}. Is this an EchoRank server with agent devices?`);
    // Anything else on the way to the server is the network; fetch errors can quote the URL, so they are not printed.
    else ctx.err("Could not reach the server");
    return 1;
  }
}

export type { ServiceManager };
