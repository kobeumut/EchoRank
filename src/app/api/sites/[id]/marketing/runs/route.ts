import { authorizeModelCalls, handle, json, parseBody, parseQuery } from "@/lib/http";
import { createRunInput, listRuns, paidForSite, runListQuery, startRun } from "@/lib/marketing/service";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (request, { params }) => json(await listRuns((await params).id, parseQuery(request, runListQuery))));

/** Starts a run: the worker (or "run now") plans and executes it. Same model-call rule as the site assistant. */
export const POST = handle<Ctx>(async (request, { params }) => {
  const { id } = await params;
  const input = await parseBody(request, createRunInput);
  const paid = await paidForSite(id);
  await authorizeModelCalls(request, () => paid, "starting marketing agents");
  return json(await startRun(id, input), 201);
});
