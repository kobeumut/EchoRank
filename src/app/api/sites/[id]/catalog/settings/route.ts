import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { catalogSettingsInput, catalogSettingsView, updateCatalogSettings } from "@/lib/catalog/service";

type Ctx = { params: Promise<{ id: string }> };

/** Catalog Guard settings, which secrets are set (never their values), capacity estimate, next window and last run. */
export const GET = handle<Ctx>(async (_request, { params }) => {
  const { id } = await params;
  return json(await catalogSettingsView(id));
});

/** Body: { settings?: partial settings (merged per section), secrets?: { nextcloudAppPassword?, difyApiKey?, ... } } */
export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  return json(await updateCatalogSettings(id, await parseBody(request, catalogSettingsInput)));
});
