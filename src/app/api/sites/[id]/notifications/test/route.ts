import { handle, json, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { sendTestNotification } from "@/lib/notifications";

type Ctx = { params: Promise<{ id: string }> };

/** Sends one test message through every configured external channel; returns per-channel outcomes. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  return json({ deliveries: await sendTestNotification(await getSite(id)) });
});
