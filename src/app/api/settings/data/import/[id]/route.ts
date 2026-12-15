import { z } from "zod";
import { appendChunk, cancelJob, MAX_CHUNK_BYTES, requireDataAdmin } from "@/lib/data-transfer/jobs";
import { handle, HttpError, json, parseQuery } from "@/lib/http";

const chunkQuery = z.object({ offset: z.coerce.number().int().min(0), length: z.coerce.number().int().min(1).max(MAX_CHUNK_BYTES) });

/** One chunk of the file, `?offset=<bytes already sent>&length=<bytes in this chunk>`. */
export const PUT = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireDataAdmin(request);
  const { id } = await params;
  const { offset, length } = parseQuery(request, chunkQuery);
  const bytes = Buffer.from(await request.arrayBuffer());
  // A body larger than the proxy buffers arrives cut short, without an error: never append such a chunk.
  if (bytes.length !== length) throw new HttpError(400, "Chunk arrived incomplete", { code: "chunk_size" });
  return json({ job: await appendChunk(id, offset, bytes) });
});

/** Cancels the import and removes the uploaded file. */
export const DELETE = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  await requireDataAdmin(request);
  await cancelJob((await params).id);
  return new Response(null, { status: 204 });
});
