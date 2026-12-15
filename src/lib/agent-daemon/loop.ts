import os from "node:os";
import type { DaemonJob, DeviceCapabilities, HeartbeatInput, JobResult } from "../agent-devices/protocol";
import { cliModelFromEnv, resolveCli, runCli } from "../visibility-cli";
import { ProviderError } from "../visibility-errors";
import { DaemonHttpError, UnauthorizedError, type DaemonClient } from "./client";
import { sleep as realSleep } from "./exec";
import { resolveMultica, runMulticaJob } from "./multica";

/** Replaced with the package.json version when the `echorank` CLI is bundled (scripts/build-cli.ts). */
declare const __ECHORANK_VERSION__: string | undefined;
/** False when running from source (`npm run cli`, tests): there is no single file to update or install as a service. */
export const BUNDLED = typeof __ECHORANK_VERSION__ === "string";
export const DAEMON_VERSION = typeof __ECHORANK_VERSION__ === "string" ? __ECHORANK_VERSION__ : "0.0.0-dev";

const error = (code: Extract<JobResult, { kind: "error" }>["code"]): JobResult => ({ kind: "error", code });

/**
 * Runs one claimed job on this device. `direct`: the CLI the job names, with the same locked-down invocation as
 * the server; the raw output goes back (the server parses it). `multica`: the prompt goes to multica agent
 * `job.multicaAgentId` as a private chat message and the agent's reply comes back; only when multica was enabled
 * for the daemon, and only for an agent this device reports. `job.timeoutMs` is the hard budget either way.
 */
export async function executeJob(job: DaemonJob, { multicaEnabled, detect }: { multicaEnabled: boolean; detect?: () => Promise<DeviceCapabilities> }): Promise<JobResult> {
  try {
    if (job.via === "multica") {
      if (!multicaEnabled || !resolveMultica() || !detect) return error("not_configured");
      // Not only the server's word for it: the agent must be one this device lists.
      if (!(await detect()).multica?.agents.some((agent) => agent.id === job.multicaAgentId)) return error("not_configured");
      return await runMulticaJob(job);
    }
    const bin = resolveCli(job.cli);
    if (!bin) return error("not_configured");
    const { stdout, stderr, code } = await runCli(job.prompt, { cli: job.cli, bin, model: job.model ?? cliModelFromEnv(job.cli) }, job.timeoutMs);
    // runCli stops collecting stderr at 8 000 characters but the last chunk may overshoot the protocol's limit.
    return { kind: "cli", stdout, stderr: stderr.slice(0, 8_000), code };
  } catch (err) {
    return error(err instanceof ProviderError ? err.code : "provider_error");
  }
}

export type DaemonOptions = {
  client: DaemonClient;
  detect: () => Promise<DeviceCapabilities>;
  runJob: (job: DaemonJob) => Promise<JobResult>;
  /** Aborting it stops the daemon gracefully. */
  signal: AbortSignal;
  concurrency?: number;
  /** How long running jobs may take to finish after `signal` aborts. */
  drainTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** Called with the device the server knows this token as: after the first accepted heartbeat, and again if it is renamed. */
  onPaired?: (device: { id: string; name: string }) => void;
};

export const buildHeartbeat = (capabilities: DeviceCapabilities): HeartbeatInput => ({
  hostname: os.hostname().slice(0, 200),
  platform: process.platform,
  daemonVersion: DAEMON_VERSION,
  ...capabilities,
});

/** 1 s doubling to 30 s, reset by the next success. */
function backoff() {
  let ms = 1_000;
  return { next: () => { const current = ms; ms = Math.min(ms * 2, 30_000); return current; }, reset: () => { ms = 1_000; } };
}
// Only a status: fetch errors can quote the URL, and nothing from a response body belongs in a log.
const describe = (err: unknown) => (err instanceof DaemonHttpError ? (err.status ? `HTTP ${err.status}` : "unexpected response") : "network error");
const outcome = (result: JobResult) => (result.kind === "error" ? `error:${result.code}` : result.kind === "cli" && result.code !== 0 ? `exit:${result.code}` : "ok");

/**
 * The daemon: one heartbeat loop (the only thing that keeps the device online, so it never waits for jobs or
 * claims) and `concurrency` claim loops that start after the first accepted heartbeat. Resolves `"stopped"`
 * after a graceful stop, `"unauthorized"` as soon as the server answers 401.
 */
export async function runDaemon({ client, detect, runJob, signal, concurrency = 2, drainTimeoutMs = 120_000, sleep = realSleep, now = Date.now, log = () => {}, onPaired }: DaemonOptions): Promise<"stopped" | "unauthorized"> {
  const fatal = new AbortController();
  const halt = AbortSignal.any([signal, fatal.signal]);
  let unauthorized = false;
  let active = 0;
  const isUnauthorized = (err: unknown) => {
    if (!(err instanceof UnauthorizedError)) return false;
    if (!unauthorized) log("The server rejected the device token (401): it was revoked or is wrong. Create a new one in Settings.");
    unauthorized = true;
    fatal.abort();
    return true;
  };

  const stopped = new Promise<void>((resolve) => halt.addEventListener("abort", () => resolve(), { once: true }));
  let paired!: () => void;
  const ready = new Promise<void>((resolve) => { paired = resolve; });

  async function heartbeats() {
    const wait = backoff();
    let announced: string | undefined;
    while (!halt.aborted) {
      try {
        const res = await client.heartbeat(buildHeartbeat(await detect()));
        wait.reset();
        if (announced === undefined) log(`Paired as "${res.device.name}" (${res.device.id})`);
        if (announced !== res.device.name) { announced = res.device.name; onPaired?.(res.device); }
        paired();
        await sleep(Math.min(300_000, Math.max(1_000, res.heartbeatIntervalMs)), halt);
      } catch (err) {
        if (isUnauthorized(err)) return;
        const ms = wait.next();
        log(`Heartbeat failed (${describe(err)}); retrying in ${ms / 1000}s`);
        await sleep(ms, halt);
      }
    }
  }

  async function handle(job: DaemonJob) {
    const started = now();
    const result = await runJob(job).catch(() => error("provider_error"));
    let sent = "";
    const wait = backoff();
    // Network errors and 5xx are retried while the asker may still be waiting; the stop signal does not cut this short.
    for (let attempt = 0; attempt < 5 && !fatal.signal.aborted; attempt++) {
      try { await client.result(job.id, result); sent = "posted"; break; } catch (err) {
        if (isUnauthorized(err)) break;
        // 404: the asker gave up or the result was already reported. Other 4xx will not improve either. Drop it.
        if (err instanceof DaemonHttpError && err.status >= 400 && err.status < 500) { sent = `dropped (HTTP ${err.status})`; break; }
        await sleep(wait.next(), fatal.signal);
      }
    }
    log(`job ${job.id} cli=${job.cli} via=${job.via} ${((now() - started) / 1000).toFixed(1)}s ${outcome(result)} ${sent || "not delivered"}`);
  }

  async function claims() {
    await Promise.race([ready, stopped]);
    const wait = backoff();
    while (!halt.aborted) {
      const asked = now();
      let job: DaemonJob | null;
      try {
        job = await client.claim(halt);
        wait.reset();
      } catch (err) {
        if (halt.aborted || isUnauthorized(err)) return;
        const ms = wait.next();
        log(`Claim failed (${describe(err)}); retrying in ${ms / 1000}s`);
        await sleep(ms, halt);
        continue;
      }
      if (!job) {
        // The server holds an empty claim open; one that returns at once must not turn into a busy loop.
        if (now() - asked < 1_000) await sleep(1_000, halt);
        continue;
      }
      active++;
      try { await handle(job); } finally { active--; }
    }
  }

  const loops = Promise.all([heartbeats(), ...Array.from({ length: Math.max(1, concurrency) }, claims)]);
  await Promise.race([loops, stopped]);
  if (unauthorized) return "unauthorized";
  if (active) log(`Stopping: waiting for ${active} running job(s)`);
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([loops.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), drainTimeoutMs); })]);
  clearTimeout(timer);
  if (unauthorized) return "unauthorized";
  if (!drained) log(`Stopped with ${active} job(s) still running`);
  return "stopped";
}
