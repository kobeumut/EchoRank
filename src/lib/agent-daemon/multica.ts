// Adapter for a multica (https://github.com/multica-ai/multica) installation on the device. multica has no
// "answer this prompt" command, so a job becomes an issue assigned to the chosen agent: create it, poll the
// issue's runs until one is terminal, read the run's output. Every prompt therefore leaves one issue behind
// in the multica workspace. multica agents run with full permissions, hence the `--multica` gate in the daemon.
import { z } from "zod";
import { MULTICA_AGENT_ID_PATTERN, type DaemonJob, type DeviceCapabilities, type JobResult } from "../agent-devices/protocol";
import { exec, ExecError, findExecutable, sleep as realSleep, type ExecResult } from "./exec";

type MulticaReport = NonNullable<DeviceCapabilities["multica"]>;
type Cached = <T>(key: string, load: () => Promise<T>) => Promise<T>;
type ErrorCode = Extract<JobResult, { kind: "error" }>["code"];

export const resolveMultica = () => findExecutable(process.env.MULTICA_BIN?.trim() || "multica");

// ---- argv builders (pure; the prompt is never one of the values, it travels on stdin) ----
export const versionArgs = () => ["version"];
export const daemonStatusArgs = () => ["daemon", "status", "--output", "json"];
export const agentListArgs = () => ["agent", "list", "--output", "json"];
export const runtimeListArgs = () => ["runtime", "list", "--output", "json"];
/** `--status todo`: a backlog issue would not start a run. `--allow-duplicate`: the same prompt is asked again on every check. */
export const issueCreateArgs = (title: string, agentId: string) => ["issue", "create", "--title", title, "--description-stdin", "--assignee-id", agentId, "--status", "todo", "--allow-duplicate", "--output", "json"];
export const issueRunsArgs = (issueId: string) => ["issue", "runs", issueId, "--output", "json"];
export const runMessagesArgs = (runId: string, issueId: string) => ["issue", "run-messages", runId, "--issue", issueId, "--output", "json"];
export const cancelTaskArgs = (runId: string, issueId: string) => ["issue", "cancel-task", runId, "--issue", issueId, "--output", "json"];
/** Built from the job id only: issue titles show up in multica's UI, notifications and process lists. */
export const issueTitle = (jobId: string) => `EchoRank prompt ${jobId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "job"}`;

// ---- output shapes (multica 0.14; unknown fields are ignored, missing ones tolerated) ----
const daemonStatus = z.object({ status: z.string().optional(), workspaces: z.array(z.object({ runtimes: z.array(z.string()).optional() })).optional() });
const agentRow = z.object({ id: z.string(), name: z.string().optional(), runtime_id: z.string().nullish(), archived_at: z.string().nullish() });
const runtimeRow = z.object({ id: z.string(), provider: z.string().nullish() });
const createdIssue = z.object({ id: z.string().regex(MULTICA_AGENT_ID_PATTERN), run_outcome: z.object({ status: z.string().optional(), reason_code: z.string().optional() }).nullish() });
const runRow = z.object({
  id: z.string().regex(MULTICA_AGENT_ID_PATTERN),
  agent_id: z.string().nullish(),
  status: z.string(),
  error: z.string().nullish(),
  /** The daemon's completion report; `output` is the agent's final message. */
  result: z.unknown().optional(),
});
const runResult = z.object({ output: z.string().optional() });
const runMessage = z.object({ seq: z.number().optional(), type: z.string(), content: z.string().nullish() });
type Run = z.infer<typeof runRow>;

function json(stdout: string): unknown {
  try { return JSON.parse(stdout); } catch { return undefined; }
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
/** Runtimes the multica daemon on this device serves, from `daemon status`. */
export function parseLocalRuntimes(stdout: string): Set<string> {
  const parsed = daemonStatus.safeParse(json(stdout));
  return new Set(parsed.success ? (parsed.data.workspaces ?? []).flatMap((w) => w.runtimes ?? []) : []);
}
/**
 * Agents that can be assigned (not archived), each with the CLI behind its runtime when `runtime list` knows it.
 * `localRuntimes`: only agents that run on this device. `agent list` covers the whole workspace, and an agent on
 * someone else's machine would run the prompt there, with full permissions.
 */
export function parseAgents(agentsStdout: string, runtimesStdout = "", localRuntimes?: Set<string>): MulticaReport["agents"] {
  const providers = new Map(rows(runtimeRow, runtimesStdout).map((r) => [r.id, r.provider?.trim().toLowerCase()]));
  return rows(agentRow, agentsStdout)
    .filter((a) => !a.archived_at && MULTICA_AGENT_ID_PATTERN.test(a.id) && (!localRuntimes || (!!a.runtime_id && localRuntimes.has(a.runtime_id))))
    .slice(0, 200)
    .map((a) => {
      const provider = a.runtime_id ? providers.get(a.runtime_id) : undefined;
      return { id: a.id, name: (a.name ?? a.id).slice(0, 200), ...(provider ? { provider: (PROVIDER_CLI[provider] ?? provider).slice(0, 50) } : {}) };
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
  return { ...(version ? { version } : {}), daemonRunning: parseDaemonRunning(status), enabled, agents: parseAgents(lists[0], lists[1], parseLocalRuntimes(status)) };
}

const ACTIVE = new Set(["queued", "dispatched", "running", "waiting_local_directory"]);
const LIMIT = /rate.?limit|usage limit|quota|too many requests|\b429\b|overloaded/i;
const AUTH = /not logged in|log ?in|sign ?in|unauthori[sz]ed|authenticat|\b401\b/i;
const failure = (text: string): ErrorCode => (LIMIT.test(text) ? "rate_limited" : AUTH.test(text) ? "unauthorized" : "provider_error");
const error = (code: ErrorCode): JobResult => ({ kind: "error", code });

/** The run of the agent the issue was assigned to; `issue runs` lists newest first. */
export function pickRun(stdout: string, agentId: string): Run | undefined {
  const runs = rows(runRow, stdout);
  return runs.find((r) => r.agent_id === agentId) ?? runs[0];
}
/** The answer inside a completed run row (`result.output`), if the server stored one. */
export function runOutput(run: Run): string | undefined {
  const parsed = runResult.safeParse(run.result);
  return (parsed.success && parsed.data.output?.trim()) || undefined;
}
/** Fallback: the last text message of the transcript (earlier ones are progress narration between tool calls). */
export function lastTextMessage(stdout: string): string | undefined {
  const texts = rows(runMessage, stdout).filter((m) => m.type === "text" && m.content?.trim()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return texts.at(-1)?.content?.trim() || undefined;
}

export type MulticaJobDeps = { pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> };

/** Hands the job's prompt to multica agent `job.multicaAgentId` and waits for its answer, within `job.timeoutMs`. */
export async function runMulticaJob(bin: string, job: DaemonJob, { pollMs = 3_000, now = Date.now, sleep = realSleep }: MulticaJobDeps = {}): Promise<JobResult> {
  const agentId = job.multicaAgentId;
  if (!agentId || !MULTICA_AGENT_ID_PATTERN.test(agentId)) return error("not_configured");
  const deadline = now() + job.timeoutMs;
  const call = (args: string[], stdin?: string): Promise<ExecResult> => exec(bin, args, { stdin, timeoutMs: Math.max(1_000, Math.min(60_000, deadline - now())) });
  try {
    const created = await call(issueCreateArgs(issueTitle(job.id), agentId), job.prompt);
    if (created.code !== 0) return error(failure(created.stderr));
    const issue = createdIssue.safeParse(json(created.stdout));
    if (!issue.success) return error("invalid_response");
    // Anything but queued / coalesced means no run will start (runtime offline, agent archived, not allowed …).
    const outcome = issue.data.run_outcome?.status;
    if (outcome && outcome !== "queued" && outcome !== "coalesced") return error("not_configured");
    const issueId = issue.data.id;

    let run: Run | undefined;
    for (;;) {
      // A failed poll (multica server hiccup) is not the run failing: keep the last known state and poll again.
      const listed = await call(issueRunsArgs(issueId)).catch(() => null);
      if (listed?.code === 0) run = pickRun(listed.stdout, agentId) ?? run;
      if (run && !ACTIVE.has(run.status)) break;
      if (now() + pollMs >= deadline) {
        if (run) await exec(bin, cancelTaskArgs(run.id, issueId), { timeoutMs: 15_000 }).catch(() => null);
        return error("timeout");
      }
      await sleep(pollMs);
    }
    if (run.status !== "completed") return error(run.status === "failed" ? failure(run.error ?? "") : "provider_error");
    let text = runOutput(run);
    if (!text) {
      const messages = await call(runMessagesArgs(run.id, issueId));
      text = messages.code === 0 ? lastTextMessage(messages.stdout) : undefined;
    }
    return text ? { kind: "text", text: text.slice(0, 1_000_000) } : error("invalid_response");
  } catch (err) {
    return error(err instanceof ExecError ? (err.reason === "timeout" ? "timeout" : err.reason === "spawn" ? "not_configured" : "invalid_response") : "provider_error");
  }
}
