import { deleteApiToken, requireTokenManagement } from "@/lib/api-tokens";
import { handle, notFound } from "@/lib/http";

/** Revokes a token immediately. */
export const DELETE = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireTokenManagement(request);
  const { id } = await params;
  if (!(await deleteApiToken(id))) throw notFound("Token");
  return new Response(null, { status: 204 });
});
