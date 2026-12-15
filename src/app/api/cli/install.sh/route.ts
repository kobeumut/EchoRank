import { connection } from "next/server";
import { CLI_NOT_BUILT, failingInstallScript, installScript, publicOrigin, readCliBundle } from "@/lib/cli-distribution";

/**
 * `curl -fsSL <server>/api/cli/install.sh | sh`. Always 200 with a script: behind `curl -f` an error status would
 * hand `sh` an empty input, which "succeeds" silently, so problems are scripts that print the reason and exit 1.
 * `no-store` because the body names the origin this request came in on.
 */
export async function GET(request: Request) {
  await connection();
  const origin = publicOrigin(request);
  const script = !(await readCliBundle())
    ? failingInstallScript(CLI_NOT_BUILT)
    : origin
      ? installScript(origin)
      : failingInstallScript("this server could not work out its own address. Set ECHORANK_PUBLIC_URL on the server and try again.");
  return new Response(script, { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
}
