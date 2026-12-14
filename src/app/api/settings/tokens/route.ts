import { z } from "zod";
import { apiToken } from "@/lib/auth";
import { createApiToken, listApiTokens, requireTokenManagement } from "@/lib/api-tokens";
import { handle, json, parseBody } from "@/lib/http";

const createInput = z.object({ name: z.string().trim().min(1).max(60) });

/** `required`: API_TOKEN is set, so API/MCP clients need a token. Secrets are never listed. */
export const GET = handle(async (request) => {
  await requireTokenManagement(request);
  return json({ required: !!apiToken(), tokens: await listApiTokens() });
});

/** Returns the new token's secret once; only its hash is stored. */
export const POST = handle(async (request) => {
  await requireTokenManagement(request, { create: true });
  const { name } = await parseBody(request, createInput);
  return json(await createApiToken(name), 201);
});
