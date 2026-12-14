import { handle, json, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { testNextcloud } from "@/lib/nextcloud/diagnose";

type Ctx = { params: Promise<{ id: string }> };

export const maxDuration = 60;

/** Connection test: Nextcloud version, Workhub/Deck detection, chosen task provider, Talk conversation, project. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  return json(await testNextcloud(await getSite(id)));
});
