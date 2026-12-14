import { handle, json, parseBody, parseQuery, requireDashboardOrToken } from "@/lib/http";
import { listNotifications, markNotificationsRead, markReadInput, notificationQuery } from "@/lib/catalog/service";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (request, { params }) => {
  const { id } = await params;
  return json(await listNotifications(id, parseQuery(request, notificationQuery)));
});

/** Body: { ids?: string[], all?: true } marks notifications read. */
export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  return json(await markNotificationsRead(id, await parseBody(request, markReadInput)));
});
