import { handle, json } from "@/lib/http";
import { listRuns } from "@/lib/catalog/service";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_request, { params }) => {
  const { id } = await params;
  return json({ items: await listRuns(id) });
});
