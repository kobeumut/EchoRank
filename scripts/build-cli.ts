import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

// Bundles the `echorank` program (src/cli/main.ts) into one dependency-free file that runs on any machine with
// Node >= 20, plus version.json with its checksum. The server ships both (/api/cli/echorank.mjs, /api/cli/version);
// `echorank update` compares the checksum with the file it runs from.
//   npm run build:cli        (also runs before `next dev` and `next build`)
const ROOT = path.resolve(__dirname, "..");

export async function buildCli(outDir = path.join(ROOT, "dist-cli")) {
  const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
  const outfile = path.join(outDir, "echorank.mjs");
  mkdirSync(outDir, { recursive: true });
  await build({
    absWorkingDir: ROOT,
    entryPoints: ["src/cli/main.ts"],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    minify: true,
    legalComments: "none",
    banner: { js: "#!/usr/bin/env node" },
    define: { __ECHORANK_VERSION__: JSON.stringify(version) },
    logLevel: "warning",
  });
  chmodSync(outfile, 0o755);
  const program = readFileSync(outfile);
  const sha256 = createHash("sha256").update(program).digest("hex");
  writeFileSync(path.join(outDir, "version.json"), `${JSON.stringify({ version, sha256 })}\n`);
  return { outfile, version, sha256, bytes: program.length };
}

/**
 * `npm run release:cli`: the copy that is committed, so the CLI installs straight from GitHub (install.sh at the
 * repository root downloads cli/echorank.mjs). Run it after changing the CLI; tests/cli-distribution.test.ts fails
 * while the committed copy is behind the source.
 */
export async function releaseCli() {
  const built = await buildCli(path.join(ROOT, "cli"));
  const { githubInstallScript } = await import("../src/lib/cli-distribution");
  writeFileSync(path.join(ROOT, "install.sh"), githubInstallScript());
  return built;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  (process.argv.includes("--release") ? releaseCli() : buildCli()).then(({ outfile, version, sha256, bytes }) => console.log(`${path.relative(ROOT, outfile)} ${version} ${(bytes / 1024).toFixed(0)} kB sha256 ${sha256}`), (err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
}
