import { handle, HttpError, json, requireDashboardOrToken } from "@/lib/http";
import { replan } from "@/lib/marketing/engine";
import { getRun, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };

/** Plans a run again whose planning failed (for example before a model was configured). */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, runId } = await params;
  await requireRun(id, runId);
  if (!(await replan(runId))) throw new HttpError(409, "Only a run whose planning failed can be planned again", { code: "not_replannable" });
  return json(await getRun(id, runId));
});
