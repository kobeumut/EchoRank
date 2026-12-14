import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { brandUpdateInput, updateBrand } from "@/lib/manufacturer/brands";

type Ctx = { params: Promise<{ id: string; brandKey: string }> };

/** Body: { selected?, compareEvery?: window|daily|weekly|monthly, officialDomain?: "https://..." | null } */
export const PATCH = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id, brandKey } = await params;
  return json(await updateBrand(id, decodeURIComponent(brandKey), await parseBody(request, brandUpdateInput)));
});
