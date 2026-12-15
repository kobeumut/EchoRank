import { connection } from "next/server";
import { cliNotBuilt, readCliBundle } from "@/lib/cli-distribution";
import { handle } from "@/lib/http";

/**
 * The `echorank` program itself (public: open-source code, no secret). `connection()` keeps the route out of the
 * build-time prerender that `cacheComponents` would otherwise do, so it always serves the dist-cli/ of the moment.
 */
export const GET = handle(async (request) => {
  await connection();
  const bundle = await readCliBundle();
  if (!bundle) throw cliNotBuilt();
  // `no-cache` = revalidate every time: `echorank update` and re-runs of the installer see a rebuild at once.
  const headers = { etag: bundle.etag, "cache-control": "no-cache", "x-echorank-cli-version": bundle.version };
  if (request.headers.get("if-none-match") === bundle.etag) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(bundle.body), { headers: { ...headers, "content-type": "text/javascript; charset=utf-8" } });
});
