import { handle, json } from "@/lib/http";
import { getRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string; runId: string }> };

/** Run with its task graph, approvals and the latest 200 events (handoff log). */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const { id, runId } = await params;
  return json(await getRun(id, runId));
});
