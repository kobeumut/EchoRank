import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

export type ExecResult = { stdout: string; stderr: string; code: number | null };
/** `timeout`: killed after `timeoutMs`. `spawn`: the binary could not be started. `output`: more than MAX_OUTPUT. */
export class ExecError extends Error {
  constructor(public reason: "timeout" | "spawn" | "output") { super(reason); }
}

const MAX_OUTPUT = 4_000_000;
/** The device token is for the EchoRank server only: no helper process (multica, `--version` probes) inherits it. */
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "ECHORANK_DEVICE_TOKEN")) as NodeJS.ProcessEnv;

/** `name` on PATH, or `name` itself when it is a path. Never runs it. */
export function findExecutable(name: string): string | null {
  const candidates = name.includes(path.sep)
    ? [name]
    : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name));
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next candidate */ }
  }
  return null;
}

/** Runs a helper command (no shell) and captures its output. A non-zero exit resolves; only timeouts and spawn failures reject. */
export function exec(bin: string, args: string[], { stdin, timeoutMs }: { stdin?: string; timeoutMs: number }): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (done: () => void) => { if (settled) return; settled = true; clearTimeout(timer); done(); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(() => reject(new ExecError("timeout"))); }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT) { child.kill("SIGKILL"); finish(() => reject(new ExecError("output"))); }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 8_000) stderr += chunk; });
    child.stdin.on("error", () => { /* the command exited before reading stdin: reported through its exit */ });
    child.on("error", () => finish(() => reject(new ExecError("spawn"))));
    child.on("close", (code) => finish(() => resolve({ stdout, stderr, code })));
    child.stdin.end(stdin ?? "");
  });
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
