import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { marketingSettingsPatch } from "@/lib/marketing/settings";
import { marketingSettingsView, updateMarketingSettings } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string }> };

/** Brand book, limits, model routing per agent and whether a marketing worker is running. */
export const GET = handle<Ctx>(async (_req, { params }) => json(await marketingSettingsView((await params).id)));

export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  return json(await updateMarketingSettings((await params).id, await parseBody(request, marketingSettingsPatch)));
});
