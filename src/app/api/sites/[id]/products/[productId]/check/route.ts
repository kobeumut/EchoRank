import { handle, json, requireDashboardOrToken } from "@/lib/http";
import { checkProductNow } from "@/lib/catalog/service";

type Ctx = { params: Promise<{ id: string; productId: string }> };

export const maxDuration = 180;

/** Fetches and checks this product page now. */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, productId } = await params;
  return json(await checkProductNow(id, productId));
});
