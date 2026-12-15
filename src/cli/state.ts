// Everything the `echorank` program keeps on the device, in ~/.echorank (or $ECHORANK_HOME):
//   config.json   server URL, device token and daemon preferences (0600 in a 0700 directory)
//   daemon.pid    pid of the running daemon
//   daemon.json   what the running daemon last said about itself (start time, paired device); never the token
//   daemon.log    the daemon's output when it runs in the background
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/** A problem with the state on this device (not logged in, daemon already running …): one line, exit code `exit`. */
export class CliError extends Error {
  constructor(message: string, public exit = 1) { super(message); }
}

/** An environment: `process.env`, or the handful of variables a test sets. */
export type Env = Record<string, string | undefined>;

export const homeDir = (env: Env, userHome = os.homedir()) => (env.ECHORANK_HOME?.trim() ? path.resolve(env.ECHORANK_HOME.trim()) : path.join(userHome, ".echorank"));
export const paths = (home: string) => ({ config: path.join(home, "config.json"), pid: path.join(home, "daemon.pid"), state: path.join(home, "daemon.json"), log: path.join(home, "daemon.log") });

const configSchema = z.object({
  serverUrl: z.string().min(1),
  token: z.string().min(1),
  /** `login --insecure` was used: a plain http:// server that is not localhost is accepted. */
  insecure: z.boolean().optional(),
  multica: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(8).optional(),
  /** The name the server answered at login; shown by `daemon status` while the daemon is not running. */
  deviceName: z.string().optional(),
});
export type CliConfig = z.infer<typeof configSchema>;

function readJson(file: string): unknown {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return undefined; }
  try { return JSON.parse(text); } catch { return null; }
}

/** `null` = not logged in. A file that is there but unreadable is an error: starting "logged out" would hide it. */
export function readConfig(home: string): CliConfig | null {
  const data = readJson(paths(home).config);
  if (data === undefined) return null;
  const parsed = configSchema.safeParse(data);
  if (!parsed.success) throw new CliError(`${paths(home).config} is damaged. Run "echorank login" again.`);
  return parsed.data;
}

/** Private files only: the directory is 0700 and the file is created 0600 before the token is written into it. */
function writePrivate(home: string, file: string, data: unknown) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
export function writeConfig(home: string, config: CliConfig) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  writePrivate(home, paths(home).config, configSchema.parse(config));
}
export const deleteConfig = (home: string) => rmSync(paths(home).config, { force: true });

const stateSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string(),
  version: z.string(),
  multica: z.boolean(),
  concurrency: z.number(),
  /** null until the server accepted the first heartbeat. */
  device: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type DaemonState = z.infer<typeof stateSchema>;
export function readState(home: string): DaemonState | null {
  const parsed = stateSchema.safeParse(readJson(paths(home).state));
  return parsed.success ? parsed.data : null;
}
export const writeState = (home: string, state: DaemonState) => writePrivate(home, paths(home).state, state);

/**
 * The command line of a daemon: the program file (echorank.mjs as installed, src/cli/main.ts from a checkout)
 * followed by `daemon start --foreground`. Other tools have a `daemon start --foreground` too (multica does).
 */
const DAEMON_ARGS = /(echorank[^/\s]*|cli\/main\.ts) daemon start --foreground\b/;

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}
/**
 * Is `pid` one of our daemons? Pids are reused (after a reboot above all), and `daemon stop` signals whatever
 * the pid file names, so being alive is not enough: the command line must be a foreground daemon.
 */
export function isDaemonProcess(pid: number): boolean {
  if (!isAlive(pid)) return false;
  try {
    return DAEMON_ARGS.test(execFileSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }));
  } catch (err) {
    // No `ps` on this machine (a minimal container): trust the pid. `ps` exiting non-zero means the pid is gone.
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function readPid(home: string): number | null {
  try {
    const pid = Number(readFileSync(paths(home).pid, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}
const clearDaemonFiles = (home: string) => { rmSync(paths(home).pid, { force: true }); rmSync(paths(home).state, { force: true }); };

export type RunningDaemon = { pid: number; state: DaemonState | null };
/** The daemon behind daemon.pid. A pid file left by a daemon that is gone is removed on the way. */
export function runningDaemon(home: string): RunningDaemon | null {
  const pid = readPid(home);
  if (pid === null) return null;
  if (!isDaemonProcess(pid)) { clearDaemonFiles(home); return null; }
  const state = readState(home);
  return { pid, state: state?.pid === pid ? state : null };
}

/** Takes daemon.pid for this process. Returns the pid of the daemon that already holds it, if one is alive. */
export function claimPid(home: string): number | null {
  const other = runningDaemon(home);
  if (other && other.pid !== process.pid) return other.pid;
  if (other) return null;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    // Exclusive: of two daemons starting at the same moment only one creates the file.
    writeFileSync(paths(home).pid, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const winner = runningDaemon(home);
    if (winner) return winner.pid === process.pid ? null : winner.pid;
    // The file was stale and runningDaemon removed it: one more try.
    writeFileSync(paths(home).pid, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
    return null;
  }
}
/** Removes the daemon files if `pid` (this process by default) still owns them. */
export function releasePid(home: string, pid = process.pid) {
  if (readPid(home) === pid) clearDaemonFiles(home);
}
