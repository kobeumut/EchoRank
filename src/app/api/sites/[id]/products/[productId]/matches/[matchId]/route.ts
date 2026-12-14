import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { matchUpdateInput, updateMatch } from "@/lib/manufacturer/brands";

type Ctx = { params: Promise<{ id: string; productId: string; matchId: string }> };

/** Body: { status: "confirmed" | "rejected" } */
export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, productId, matchId } = await params;
  return json(await updateMatch(id, productId, matchId, await parseBody(request, matchUpdateInput)));
});
