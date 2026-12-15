// Adapter for a multica (https://github.com/multica-ai/multica) installation on the device. EchoRank does not hand
// prompts to multica (that would open an issue per prompt and run with the agent's full permissions). It only
// reads which agents live on this machine and how each is defined, and the daemon then runs the agent's own CLI
// itself, locked down like any other job, with the agent's model and instructions. Nothing is written to multica.
import { z } from "zod";
import { MULTICA_AGENT_ID_PATTERN, type DeviceCapabilities } from "../agent-devices/protocol";
import { CLI_MODEL_PATTERN, CLI_NAMES, type CliName } from "../visibility-cli";
import { exec, findExecutable } from "./exec";

type MulticaReport = NonNullable<DeviceCapabilities["multica"]>;
type Cached = <T>(key: string, load: () => Promise<T>) => Promise<T>;

export const resolveMultica = () => findExecutable(process.env.MULTICA_BIN?.trim() || "multica");

// ---- argv builders (pure, read-only commands) ----
export const versionArgs = () => ["version"];
export const daemonStatusArgs = () => ["daemon", "status", "--output", "json"];
export const agentListArgs = () => ["agent", "list", "--output", "json"];
export const runtimeListArgs = () => ["runtime", "list", "--output", "json"];
export const agentGetArgs = (agentId: string) => ["agent", "get", agentId, "--output", "json"];

// ---- output shapes (multica 0.14; unknown fields are ignored, missing ones tolerated) ----
const daemonStatus = z.object({ status: z.string().optional(), workspaces: z.array(z.object({ runtimes: z.array(z.string()).optional() })).optional() });
const agentRow = z.object({ id: z.string(), name: z.string().optional(), runtime_id: z.string().nullish(), archived_at: z.string().nullish() });
const runtimeRow = z.object({ id: z.string(), provider: z.string().nullish() });
const agentDetail = z.object({ id: z.string(), model: z.string().nullish(), instructions: z.string().nullish(), archived_at: z.string().nullish() });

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
/** The CLI EchoRank can run for an agent reported with `provider`, if it is one of ours. */
export const agentCli = (provider: string | undefined): CliName | undefined => CLI_NAMES.find((cli) => cli === provider);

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
 * Agents EchoRank can run (not archived, and built on `claude`, `codex` or `agy`), each with that CLI as `provider`.
 * `localRuntimes`: only agents whose runtime is on this device; `agent list` covers the whole workspace, and an
 * agent set up for someone else's machine says nothing about the CLIs here.
 */
export function parseAgents(agentsStdout: string, runtimesStdout = "", localRuntimes?: Set<string>): MulticaReport["agents"] {
  const providers = new Map(rows(runtimeRow, runtimesStdout).map((r) => [r.id, r.provider?.trim().toLowerCase()]));
  return rows(agentRow, agentsStdout)
    .filter((a) => !a.archived_at && MULTICA_AGENT_ID_PATTERN.test(a.id) && (!localRuntimes || (!!a.runtime_id && localRuntimes.has(a.runtime_id))))
    .flatMap((a) => {
      const provider = a.runtime_id ? providers.get(a.runtime_id) : undefined;
      const cli = agentCli(provider && (PROVIDER_CLI[provider] ?? provider));
      return cli ? [{ id: a.id, name: (a.name ?? a.id).slice(0, 200), provider: cli }] : [];
    })
    .slice(0, 200);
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

const MAX_INSTRUCTIONS = 20_000;
export type AgentDefinition = { model?: string; instructions?: string };

/** What EchoRank takes over from `multica agent get`: the model (when it is a plain model id) and the instructions. */
export function parseAgentDefinition(stdout: string, agentId: string): AgentDefinition | null {
  const parsed = agentDetail.safeParse(json(stdout));
  if (!parsed.success || parsed.data.id !== agentId || parsed.data.archived_at) return null;
  const model = parsed.data.model?.trim();
  const instructions = parsed.data.instructions?.trim().slice(0, MAX_INSTRUCTIONS);
  return { ...(model && CLI_MODEL_PATTERN.test(model) ? { model } : {}), ...(instructions ? { instructions } : {}) };
}

/** The agent's current definition, or null when multica does not return it (signed out, agent gone, server down). */
export async function readAgent(bin: string, agentId: string, timeoutMs = READ_TIMEOUT_MS): Promise<AgentDefinition | null> {
  if (!MULTICA_AGENT_ID_PATTERN.test(agentId)) return null;
  try {
    const { stdout, code } = await exec(bin, agentGetArgs(agentId), { timeoutMs });
    return code === 0 ? parseAgentDefinition(stdout, agentId) : null;
  } catch { return null; }
}

/** The agent's instructions go in front of the prompt: the one place all three CLIs read. */
export const withInstructions = (instructions: string | undefined, prompt: string) => (instructions ? `${instructions}\n\n---\n\n${prompt}` : prompt);
