import { handle, json, parseQuery } from "@/lib/http";
import { listProducts, productListQuery } from "@/lib/catalog/service";

type Ctx = { params: Promise<{ id: string }> };

/** ?q= &kind= &brand= &status=active|removed|unreachable|all &issues=any|critical|major|none &sort=score|name|checked &limit &offset */
export const GET = handle<Ctx>(async (request, { params }) => {
  const { id } = await params;
  return json(await listProducts(id, parseQuery(request, productListQuery)));
});
