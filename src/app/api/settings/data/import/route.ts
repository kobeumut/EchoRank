import { createJob, currentJob, requireDataAdmin } from "@/lib/data-transfer/jobs";
import { handle, json } from "@/lib/http";

/** The import in progress, if any: the page picks it up again after a reload. */
export const GET = handle(async (request) => {
  await requireDataAdmin(request);
  return json({ job: await currentJob() });
});

/** Starts an upload. The file follows in chunks (PUT /api/settings/data/import/<id>). */
export const POST = handle(async (request) => {
  await requireDataAdmin(request);
  return json({ job: await createJob() }, 201);
});
