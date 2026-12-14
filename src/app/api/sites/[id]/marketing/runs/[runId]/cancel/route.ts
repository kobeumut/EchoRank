import { handle, json, requireDashboardOrToken } from "@/lib/http";
import { cancelRun } from "@/lib/marketing/engine";
import { getRun, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };

export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, runId } = await params;
  await requireRun(id, runId);
  await cancelRun(runId);
  return json(await getRun(id, runId));
});
