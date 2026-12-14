import { z } from "zod";
import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { runNow } from "@/lib/monitor/runner";

type Ctx = { params: Promise<{ id: string }> };

const input = z.object({ minutes: z.number().int().min(5).max(240).default(60) }).strict().default({ minutes: 60 });

/** "Run now": one discovery + product check sequence in the background, ignoring the monitoring window. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  await getSite(id);
  const { minutes } = await parseBody(request, input);
  const result = await runNow(id, minutes);
  return json(result, result.started ? 202 : 409);
});
