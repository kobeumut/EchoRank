// Wire protocol between the EchoRank server and the agent daemon (the `echorank` CLI, src/cli) that runs on a
// user's device. Pure (zod only, no database): imported by the server routes and by the daemon alike.
//
// The daemon authenticates with `Authorization: Bearer erd_…` (a device token created in Settings) and only
// ever calls out to the server; the server never connects to the device:
//   POST /api/daemon/heartbeat           heartbeatInput  -> heartbeatResponse   (every HEARTBEAT_INTERVAL_MS)
//   POST /api/daemon/jobs/claim          {}              -> claimResponse       (long poll, up to CLAIM_WAIT_MS)
//   POST /api/daemon/jobs/<id>/result    jobResult       -> { ok: true }
import { z } from "zod";
import { CLI_MODEL_PATTERN, CLI_NAMES } from "../visibility-cli";

export const DEVICE_TOKEN_PREFIX = "erd_";
export const DAEMON_API_PATH = "/api/daemon";
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A device is online while its last heartbeat is younger than this. */
export const ONLINE_WINDOW_MS = 90_000;
/** How long the server holds a claim request open when no job is queued. */
export const CLAIM_WAIT_MS = 25_000;

const modelOption = z.object({ id: z.string().regex(CLI_MODEL_PATTERN), label: z.string().max(200) });
export const cliReport = z.object({
  cli: z.enum(CLI_NAMES),
  version: z.string().max(100).optional(),
  /** Models the CLI offers on that device (may be empty when it cannot list them). */
  models: z.array(modelOption).max(500),
});

/** Becomes a `multica` CLI argument on the device: no leading "-". */
export const MULTICA_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
export const multicaAgent = z.object({
  id: z.string().regex(MULTICA_AGENT_ID_PATTERN),
  name: z.string().max(200),
  /** The agent CLI behind the multica agent when multica reports it (e.g. "claude", "codex", "opencode"). */
  provider: z.string().max(50).optional(),
  /** The model set on the agent in multica, when it is a plain model id. Shown in Settings; multica decides it. */
  model: z.string().regex(CLI_MODEL_PATTERN).optional(),
});
export const multicaReport = z.object({
  version: z.string().max(100).optional(),
  daemonRunning: z.boolean(),
  /** True only when the daemon was started with `--multica`: multica agents run with full permissions. */
  enabled: z.boolean(),
  agents: z.array(multicaAgent).max(200),
});

export const heartbeatInput = z.object({
  hostname: z.string().max(200),
  platform: z.string().max(50),
  daemonVersion: z.string().max(50),
  clis: z.array(cliReport).max(CLI_NAMES.length),
  /** null = multica is not installed on the device. */
  multica: multicaReport.nullable(),
});
export type HeartbeatInput = z.infer<typeof heartbeatInput>;

/** What a device can run, as stored on AgentDevice.capabilities. */
export const deviceCapabilities = heartbeatInput.pick({ clis: true, multica: true });
export type DeviceCapabilities = z.infer<typeof deviceCapabilities>;

export const heartbeatResponse = z.object({
  device: z.object({ id: z.string(), name: z.string() }),
  heartbeatIntervalMs: z.number().int().positive(),
});

export const JOB_VIAS = ["direct", "multica"] as const;
export type JobVia = (typeof JOB_VIAS)[number];

/**
 * One prompt for the device. `direct`: the daemon runs `cli` itself with the same locked-down invocation the
 * server uses. `multica`: it sends the prompt to multica agent `multicaAgentId` as a private chat message
 * (no issue is opened; the chat is deleted afterwards) and returns the agent's reply.
 */
export const daemonJob = z.object({
  id: z.string(),
  cli: z.enum(CLI_NAMES),
  via: z.enum(JOB_VIAS),
  model: z.string().regex(CLI_MODEL_PATTERN).optional(),
  multicaAgentId: z.string().regex(MULTICA_AGENT_ID_PATTERN).optional(),
  prompt: z.string(),
  timeoutMs: z.number().int().min(1_000).max(900_000),
});
export type DaemonJob = z.infer<typeof daemonJob>;
export const claimResponse = z.object({ job: daemonJob.nullable() });

const ERROR_CODES = ["not_configured", "unauthorized", "rate_limited", "timeout", "provider_error", "invalid_response"] as const;
/**
 * `cli`: the raw output of a run, parsed on the server (`parseCliRun`); it may name the CLI when that is not the
 * job's. `text`: a finished answer (a multica agent's reply). `error`: a sanitized code only, never CLI output.
 */
export const jobResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cli"), cli: z.enum(CLI_NAMES).optional(), stdout: z.string().max(4_000_000), stderr: z.string().max(8_000), code: z.number().int().nullable() }),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(1_000_000) }),
  z.object({ kind: z.literal("error"), code: z.enum(ERROR_CODES) }),
]);
export type JobResult = z.infer<typeof jobResult>;
