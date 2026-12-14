import { handle, HttpError, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { completeManually, retryTask } from "@/lib/marketing/engine";
import { getRun, requireRun, taskActionInput } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string; taskId: string }> };

/** Body: { action: "retry" } or { action: "complete", output } (a human does or replaces the agent's work). */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, runId, taskId } = await params;
  await requireRun(id, runId);
  const input = await parseBody(request, taskActionInput);
  const ok = input.action === "retry" ? await retryTask(runId, taskId) : await completeManually(runId, taskId, input.output);
  if (!ok) throw new HttpError(409, "The task is not in a state that allows this", { code: "task_state" });
  return json(await getRun(id, runId));
});
