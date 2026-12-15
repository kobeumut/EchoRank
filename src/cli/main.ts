// Entry point of the `echorank` program (see cli.ts). Bundled to dist-cli/echorank.mjs by scripts/build-cli.ts;
// from a checkout: npm run cli -- <command>.
import { realpathSync } from "node:fs";
import os from "node:os";
import { exec } from "../lib/agent-daemon/exec";
import { BUNDLED } from "../lib/agent-daemon/loop";
import { run } from "./cli";
import { CliError } from "./state";

/** The device token from standard input: typed without echo on a terminal, or the first line of a pipe. */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = "";
    stdin.setEncoding("utf8");
    for await (const chunk of stdin) { data += chunk; if (data.length > 10_000) break; }
    return data.split("\n")[0].trim();
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (done: () => void) => { stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData); process.stderr.write("\n"); done(); };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || char === "\u0004") return finish(() => resolve(value.trim()));
        if (char === "\u0003") return finish(() => reject(new CliError("Cancelled", 130)));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
  });
}

// A launcher may reach the program through a symlink; `update` must replace the real file.
const script = realpathSync(process.argv[1]);

run(process.argv.slice(2), {
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  fetch,
  platform: process.platform,
  userHome: os.homedir(),
  uid: process.getuid?.() ?? 0,
  script,
  self: [process.execPath, ...process.execArgv, script],
  bundled: BUNDLED,
  readSecret,
  system: (bin, args) => exec(bin, args, { timeoutMs: 180_000 }),
}).catch(() => { console.error("echorank failed unexpectedly"); return 1; }).then((code) => {
  // Explicit exit (an abandoned job or an open request must not keep a stopped daemon alive), after the output is out.
  process.exitCode = code;
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
});
