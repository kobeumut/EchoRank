// Server-wide dashboard settings (AppSetting rows). `llm` holds the model each agent CLI runs with; it wins over
// `<NAME>_CLI_MODEL` from the environment, and an empty value falls back to that env var, then the CLI's default.
// It also holds where each CLI runs: on this server (no entry) or on a paired agent device (`cliTargets`).
import { z } from "zod";
import { listDevices, type DeviceView } from "../agent-devices/devices";
import { JOB_VIAS, MULTICA_AGENT_ID_PATTERN } from "../agent-devices/protocol";
import { prisma } from "../db";
import { CLI_MODEL_PATTERN, CLI_NAMES, cliModelFromEnv, listCliModels, resolveCli, type CliModelOption, type CliModels, type CliName, type CliTarget } from "../visibility-cli";

const LLM_KEY = "llm";
const cliModel = z.union([z.literal(""), z.string().trim().regex(CLI_MODEL_PATTERN, "Invalid model name")]);

/** Device ids are cuids; the pattern only keeps a stored value from being anything else. */
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const cliTarget = z.object({
  deviceId: z.string().regex(DEVICE_ID_PATTERN, "Invalid device id"),
  via: z.enum(JOB_VIAS),
  multicaAgentId: z.string().regex(MULTICA_AGENT_ID_PATTERN, "Invalid multica agent id").optional(),
}).strict().refine((t) => (t.via === "multica") === (t.multicaAgentId !== undefined), { message: "multicaAgentId is required for multica targets, and only for them", path: ["multicaAgentId"] });
type StoredTarget = z.infer<typeof cliTarget>;
/** `null` = this server; a CLI left out keeps its stored target. */
const targetInput = cliTarget.nullable().optional();

export const llmSettingsInput = z.object({
  cliModels: z.object({ claude: cliModel.optional(), codex: cliModel.optional(), agy: cliModel.optional() }).strict(),
  /** Omitted = stored targets stay as they are. */
  cliTargets: z.object({ claude: targetInput, codex: targetInput, agy: targetInput }).strict().optional(),
}).strict();

const stored = z.object({ cliModels: z.record(z.string(), z.unknown()).optional(), cliTargets: z.record(z.string(), z.unknown()).optional() }).passthrough();

/** Models and targets as saved; malformed or unsafe values are ignored rather than passed to a CLI or a device. */
async function readStored() {
  const row = await prisma.appSetting.findUnique({ where: { key: LLM_KEY } });
  const parsed = stored.safeParse(row?.value);
  const models: Partial<Record<CliName, string>> = {};
  const targets: Partial<Record<CliName, StoredTarget>> = {};
  for (const cli of CLI_NAMES) {
    const value = parsed.success ? parsed.data.cliModels?.[cli] : undefined;
    if (typeof value === "string" && CLI_MODEL_PATTERN.test(value)) models[cli] = value;
    const target = cliTarget.safeParse(parsed.success ? parsed.data.cliTargets?.[cli] : undefined);
    if (target.success) targets[cli] = target.data;
  }
  return { models, targets };
}

/**
 * A stored target against the current device list. A deleted or offline device, or one that no longer reports
 * the CLI / agent, gives `available: false`: the CLI is then not configured, it never falls back to this server.
 */
function resolveTarget(cli: CliName, target: StoredTarget, devices: DeviceView[]): CliTarget {
  const device = devices.find((d) => d.id === target.deviceId);
  const multica = device?.capabilities.multica;
  const offered = target.via === "direct"
    ? !!device?.capabilities.clis.some((c) => c.cli === cli)
    : !!multica?.enabled && multica.daemonRunning && multica.agents.some((a) => a.id === target.multicaAgentId);
  return { ...target, deviceName: device?.name ?? "", available: !!device?.online && offered };
}

function resolveTargets(targets: Partial<Record<CliName, StoredTarget>>, devices: DeviceView[]) {
  return Object.fromEntries(CLI_NAMES.flatMap((cli) => (targets[cli] ? [[cli, resolveTarget(cli, targets[cli], devices)]] : []))) as Partial<Record<CliName, CliTarget>>;
}

/** Saved per-CLI models, plus `targets` for the CLIs that run on a device. No device query when none is targeted. */
export async function getCliModels(): Promise<CliModels> {
  const { models, targets } = await readStored();
  if (!Object.keys(targets).length) return models;
  return { ...models, targets: resolveTargets(targets, await listDevices()) };
}

export async function saveLlmSettings(input: z.infer<typeof llmSettingsInput>) {
  const cliModels = Object.fromEntries(Object.entries(input.cliModels).filter(([, v]) => v)) as Partial<Record<CliName, string>>;
  const cliTargets = (await readStored()).targets;
  for (const cli of CLI_NAMES) {
    const target = input.cliTargets?.[cli];
    if (target === null) delete cliTargets[cli];
    else if (target) cliTargets[cli] = target;
  }
  const value = { cliModels, cliTargets };
  await prisma.appSetting.upsert({ where: { key: LLM_KEY }, create: { key: LLM_KEY, value }, update: { value } });
  return getLlmSettings();
}

// Listing spawns the CLI (codex prints ~600 KB), so lists are cached per binary for a while.
const LIST_TTL_MS = 10 * 60 * 1000;
const listCache = new Map<string, { at: number; options: Promise<CliModelOption[]> }>();
function cachedModels(cli: CliName, bin: string, refresh: boolean) {
  const key = `${cli}:${bin}`;
  const hit = listCache.get(key);
  if (hit && !refresh && Date.now() - hit.at < LIST_TTL_MS) return hit.options;
  const options = listCliModels(cli, bin);
  listCache.set(key, { at: Date.now(), options });
  options.catch(() => listCache.delete(key));
  return options;
}

/**
 * Per CLI: where it runs (`target`, null = this server), whether that place can run it (`installed`), the saved
 * model, the env fallback and the models offered there (`options`: from the device's report for a direct target,
 * none for a multica target, whose agent decides the model). `server*` always describe this server, so the UI
 * can offer switching back. `devices`: the paired devices to choose from. Names only, no paths.
 */
export async function getLlmSettings({ refresh = false } = {}) {
  const [{ models, targets: storedTargets }, devices] = await Promise.all([readStored(), listDevices()]);
  const targets = resolveTargets(storedTargets, devices);
  const clis = await Promise.all(CLI_NAMES.map(async (cli) => {
    const bin = resolveCli(cli);
    let serverOptions: CliModelOption[] = [];
    let serverListError = false;
    if (bin) {
      try { serverOptions = await cachedModels(cli, bin, refresh); } catch { serverListError = true; }
    }
    const target = targets[cli] ?? null;
    const reported = target?.via === "direct" ? devices.find((d) => d.id === target.deviceId)?.capabilities.clis.find((c) => c.cli === cli)?.models ?? [] : [];
    return {
      cli,
      installed: target ? target.available : !!bin,
      model: models[cli] ?? "",
      envModel: cliModelFromEnv(cli) ?? null,
      options: target ? reported : serverOptions,
      listError: target ? false : serverListError,
      target,
      serverInstalled: !!bin,
      serverOptions,
      serverListError,
    };
  }));
  return { clis, devices };
}
