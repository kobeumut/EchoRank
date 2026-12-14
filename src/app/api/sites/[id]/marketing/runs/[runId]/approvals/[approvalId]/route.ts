import { handle, HttpError, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { decideApproval } from "@/lib/marketing/engine";
import { decideInput, getRun, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string; approvalId: string }> };

/** Body: { decision: "approve" | "reject" | "changes", comment? }. The parked task or run resumes on the next step. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, runId, approvalId } = await params;
  await requireRun(id, runId);
  const result = await decideApproval(runId, approvalId, await parseBody(request, decideInput));
  if ("error" in result) throw result.error === "not_found" ? new HttpError(404, "Approval not found") : new HttpError(409, "This approval was already decided", { code: "already_decided" });
  return json(await getRun(id, runId));
});
