import { decisionsInput, requireDataAdmin, startImport } from "@/lib/data-transfer/jobs";
import { handle, json, parseBody } from "@/lib/http";

/** Writes the analysed file into the database, with the choice made for each site and server-wide model. */
export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireDataAdmin(request);
  const decisions = await parseBody(request, decisionsInput);
  return json({ job: startImport((await params).id, decisions) }, 202);
});
