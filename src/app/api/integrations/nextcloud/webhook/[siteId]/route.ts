import { prisma } from "@/lib/db";
import { handle, HttpError, json } from "@/lib/http";
import { verifyWebhookSecret, WEBHOOK_SECRET_HEADER } from "@/lib/nextcloud/diagnose";
import { pullTasks, taskContext } from "@/lib/tasks/sync";

type Ctx = { params: Promise<{ siteId: string }> };

/**
 * Nextcloud webhook_listeners callback (public route, authenticated by the shared secret header). The payload is not
 * trusted: it only triggers a pull of the task states from Nextcloud itself; verification runs in the monitor worker.
 */
export const POST = handle<Ctx>(async (request, { params }) => {
  const { siteId } = await params;
  const site = await prisma.site.findUnique({ where: { id: siteId } });
  if (!site || !verifyWebhookSecret(site, request.headers.get(WEBHOOK_SECRET_HEADER))) throw new HttpError(401, "Unauthorized");
  await request.body?.cancel().catch(() => undefined);
  const ctx = await taskContext(site);
  if (!ctx) return json({ ok: true, synced: false });
  return json({ ok: true, synced: true, ...(await pullTasks(ctx)) });
});
