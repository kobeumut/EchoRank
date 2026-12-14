import { handle, json, parseQuery } from "@/lib/http";
import { brandListQuery, listBrands } from "@/lib/manufacturer/brands";

type Ctx = { params: Promise<{ id: string }> };

/** Brands found in the site's products, with selection, discovered manufacturer site and open differences. */
export const GET = handle<Ctx>(async (request, { params }) => {
  const { id } = await params;
  return json(await listBrands(id, parseQuery(request, brandListQuery)));
});
