import { authorizeModelCalls, handle, HttpError, json } from "@/lib/http";
import { generateVisualReport } from "@/lib/marketing/engine";
import { getRun, liveDeps, paidForSite, requireRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };
// One orchestrator call plus a possible repair round at MARKETING_LLM_TIMEOUT_MS each.
export const maxDuration = 900;

/** (Re)builds the visual report of a finished run with the visual report skill. */
export const POST = handle<Ctx>(async (request, { params }) => {
  const { id, runId } = await params;
  await requireRun(id, runId);
  const paid = await paidForSite(id, ["orchestrator"]);
  await authorizeModelCalls(request, () => paid, "building a visual marketing report");
  if (!(await generateVisualReport(runId, liveDeps))) throw new HttpError(409, "The run has no final report yet", { code: "no_final_report" });
  return json(await getRun(id, runId));
});
