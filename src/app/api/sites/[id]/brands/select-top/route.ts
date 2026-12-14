import { z } from "zod";
import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { selectTopBrands } from "@/lib/manufacturer/brands";

type Ctx = { params: Promise<{ id: string }> };

const input = z.object({ count: z.number().int().min(1).max(100) }).strict();

export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  await getSite(id);
  return json(await selectTopBrands(id, (await parseBody(request, input)).count));
});
