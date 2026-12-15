import { z } from "zod";
import { requireDataAdmin, startAnalysis } from "@/lib/data-transfer/jobs";
import { handle, json, parseBody } from "@/lib/http";

const input = z.object({ size: z.number().int().min(1) });

/** Compares the uploaded file with the database, without writing. The result arrives on the job (GET …/import). */
export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireDataAdmin(request);
  const { size } = await parseBody(request, input);
  return json({ job: startAnalysis((await params).id, size) }, 202);
});
