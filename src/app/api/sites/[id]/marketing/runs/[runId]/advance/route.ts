import { authorizeModelCalls, handle, json } from "@/lib/http";
import { drain } from "@/lib/marketing/engine";
import { getRun, liveDeps, paidForSite, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };
// One agent step may take two calls of MARKETING_LLM_TIMEOUT_MS (5 min by default); no new step starts after ~4 minutes.
export const maxDuration = 900;

/** Advances one run in the request ("run now" when no `marketing:worker` is running). */
export const POST = handle<Ctx>(async (request, { params }) => {
  const { id, runId } = await params;
  await requireRun(id, runId);
  const paid = await paidForSite(id);
  await authorizeModelCalls(request, () => paid, "running marketing agents");
  const steps = await drain(liveDeps, { runId, maxSteps: 8, deadline: Date.now() + 240_000 });
  return json({ steps: steps.length, ...(await getRun(id, runId)) });
});
