import { z } from "zod";
import { handle, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { setupNextcloudWebhook } from "@/lib/nextcloud/diagnose";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Registers a Deck card webhook in Nextcloud (webhook_listeners, admin rights). `callbackBase` is the address of this
 * server as Nextcloud sees it, e.g. http://host.docker.internal:3000 when Nextcloud runs in Docker on the same host.
 */
const input = z.object({ callbackBase: z.url().optional() }).strict().default({});

export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  const { callbackBase } = await parseBody(request, input);
  return json(await setupNextcloudWebhook(await getSite(id), { callbackBase }));
});
