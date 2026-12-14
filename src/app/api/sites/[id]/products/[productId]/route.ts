import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { productDetail } from "@/lib/catalog/service";
import { productUpdateInput, updateProduct } from "@/lib/manufacturer/brands";

type Ctx = { params: Promise<{ id: string; productId: string }> };

export const GET = handle<Ctx>(async (_request, { params }) => {
  const { id, productId } = await params;
  return json(await productDetail(id, productId));
});

/** Body: { compareOptOut: boolean } excludes / includes the product in the manufacturer comparison. */
export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, productId } = await params;
  return json(await updateProduct(id, productId, await parseBody(request, productUpdateInput)));
});
