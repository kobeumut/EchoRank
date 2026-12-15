import type { DeviceCapabilities } from "../agent-devices/protocol";
import { CLI_MODEL_PATTERN, CLI_NAMES, listCliModels, resolveCli, type CliName } from "../visibility-cli";
import { exec } from "./exec";
import { multicaReport, resolveMultica } from "./multica";

type CliReport = DeviceCapabilities["clis"][number];

/** First line of `<bin> --version`. Best effort: a CLI that cannot say its version is still installed. */
export async function cliVersion(bin: string): Promise<string | undefined> {
  try {
    const { stdout, code } = await exec(bin, ["--version"], { timeoutMs: 5_000 });
    const line = code === 0 ? stdout.split("\n").map((l) => l.trim()).find(Boolean) : undefined;
    return line?.slice(0, 100);
  } catch { return undefined; }
}

async function cliModels(cli: CliName, bin: string): Promise<CliReport["models"]> {
  try {
    const models = await listCliModels(cli, bin);
    return models.filter((m) => CLI_MODEL_PATTERN.test(m.id)).slice(0, 500).map((m) => ({ id: m.id, label: m.label.slice(0, 200) }));
  } catch { return []; }
}

/**
 * What this device can run, for the heartbeat. Versions, model lists and multica's agent list are cached for
 * `ttlMs` (a heartbeat goes out every 30 s; `codex debug models` and the multica API are too slow for that),
 * keyed by binary path so a CLI installed, removed or moved later is noticed on the next heartbeat.
 */
export function createDetector({ multicaEnabled, ttlMs = 600_000, now = Date.now }: { multicaEnabled: boolean; ttlMs?: number; now?: () => number }) {
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: now(), value });
    return value;
  };
  return async function detect(): Promise<DeviceCapabilities> {
    const clis = await Promise.all(CLI_NAMES.map(async (cli): Promise<CliReport | null> => {
      const bin = resolveCli(cli);
      if (!bin) return null;
      const [version, models] = await Promise.all([cached(`version:${bin}`, () => cliVersion(bin)), cached(`models:${cli}:${bin}`, () => cliModels(cli, bin))]);
      return { cli, ...(version ? { version } : {}), models };
    }));
    const multicaBin = resolveMultica();
    return {
      clis: clis.filter((c): c is CliReport => c !== null),
      multica: multicaBin ? await multicaReport(multicaBin, { enabled: multicaEnabled, cached }) : null,
    };
  };
}
