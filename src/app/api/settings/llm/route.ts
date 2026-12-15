import { z } from "zod";
import { apiToken, isSameOrigin } from "@/lib/auth";
import { handle, HttpError, json, parseBody, parseQuery } from "@/lib/http";
import { canSeeDevices, requireDeviceManagement } from "@/lib/agent-devices/devices";
import { getLlmSettings, llmSettingsInput, saveLlmSettings } from "@/lib/services/app-settings";

// Listing codex / agy models spawns the CLI.
export const maxDuration = 60;

/** Per-CLI model choice plus the models each installed CLI offers. `?refresh=1` re-asks the CLIs. */
export const GET = handle(async (request) => {
  const { refresh } = parseQuery(request, z.object({ refresh: z.enum(["0", "1"]).optional() }));
  const settings = await getLlmSettings({ refresh: refresh === "1" });
  // Hostnames, token prefixes and multica agents are device management, which a personal token is kept out of.
  return json((await canSeeDevices(request)) ? settings : { ...settings, devices: [] });
});

/** The proxy guards this with API_TOKEN; without one, only the dashboard itself may change what a CLI runs. */
export const PUT = handle(async (request) => {
  if (!apiToken() && !isSameOrigin(request)) throw new HttpError(403, "Without API_TOKEN, settings can only be changed from the dashboard");
  const input = await parseBody(request, llmSettingsInput);
  // Choosing where a CLI runs can move prompts to a full-permission multica agent: same rule as managing devices.
  if (input.cliTargets) await requireDeviceManagement(request);
  return json(await saveLlmSettings(input));
});
