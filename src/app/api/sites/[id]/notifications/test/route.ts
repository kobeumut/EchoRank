import { isSameOrigin } from "@/lib/auth";
import { readCatalogSettings } from "@/lib/catalog/settings";
import { getSite, saveCatalogSettings } from "@/lib/catalog/store";
import { handle, json, requireDashboardOrToken } from "@/lib/http";
import { sendTestNotification } from "@/lib/notifications";

type Ctx = { params: Promise<{ id: string }> };

/** Sends one test message through every configured external channel; returns per-channel outcomes. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  let site = await getSite(id);
  // No address configured yet: the one this dashboard is being used from is the one links should carry.
  if (!readCatalogSettings(site.settings).notify.publicUrl && !process.env.ECHORANK_PUBLIC_URL?.trim() && isSameOrigin(request)) {
    const origin = new URL(request.headers.get("origin") ?? request.headers.get("referer")!).origin;
    await saveCatalogSettings(id, { notify: { publicUrl: origin } });
    site = await getSite(id);
  }
  return json({ deliveries: await sendTestNotification(site) });
});
