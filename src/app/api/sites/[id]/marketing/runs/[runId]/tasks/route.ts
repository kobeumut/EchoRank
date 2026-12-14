import { handle, HttpError, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { addTask } from "@/lib/marketing/engine";
import { addTaskInput, getRun, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };

/** A human assigns extra work to an agent inside a run. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, runId } = await params;
  await requireRun(id, runId);
  const task = await addTask(runId, await parseBody(request, addTaskInput));
  if (!task) throw new HttpError(409, "Tasks can be added once the plan exists and the run is not cancelled", { code: "run_not_open" });
  return json(await getRun(id, runId), 201);
});
