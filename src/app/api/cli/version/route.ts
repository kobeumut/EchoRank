import { connection } from "next/server";
import { cliNotBuilt, readCliBundle } from "@/lib/cli-distribution";
import { handle } from "@/lib/http";

/** dist-cli/version.json: what the installer and `echorank update` compare and verify the bundle against. */
export const GET = handle(async () => {
  await connection();
  // Reads the bundle too: a version without the file it describes is "not built".
  const bundle = await readCliBundle();
  if (!bundle) throw cliNotBuilt();
  return Response.json({ version: bundle.version, sha256: bundle.sha256 }, { headers: { "cache-control": "no-cache" } });
});
