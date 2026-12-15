import { Readable } from "node:stream";
import { exportFilename, exportStream } from "@/lib/data-transfer/export";
import { requireDataAdmin } from "@/lib/data-transfer/jobs";
import { handle } from "@/lib/http";

/** Everything this server stores, as one compressed file (see src/lib/data-transfer/export.ts). */
export const GET = handle(async (request) => {
  await requireDataAdmin(request);
  return new Response(Readable.toWeb(exportStream()) as ReadableStream<Uint8Array>, {
    headers: {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="${exportFilename()}"`,
      "cache-control": "no-store",
    },
  });
});
