import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getBundle } from "@/app/api/cli/echorank.mjs/route";
import { GET as getInstall } from "@/app/api/cli/install.sh/route";
import { GET as getVersion } from "@/app/api/cli/version/route";
import { CLI_NOT_BUILT, failingInstallScript, installScript, publicOrigin, readCliBundle, safeOrigin, shQuote } from "@/lib/cli-distribution";
import { proxy } from "@/proxy";

// The routes call `connection()` only to stay out of the build-time prerender; outside Next's request scope it throws.
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), connection: async () => {} }));

/** A stand-in for dist-cli/echorank.mjs: prints its version and arguments, so a test can tell which one ran. */
const standIn = (version: string) => `#!/usr/bin/env node\nconsole.log("echorank-standin ${version} " + process.argv.slice(2).join(" "));\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let root: string;
const noCallback = undefined as never;
const get = (pathname: string, headers: Record<string, string> = {}) => new Request(`http://localhost:3000${pathname}`, { headers });

function build(version: string, dir = path.join(root, "dist-cli")) {
  mkdirSync(dir, { recursive: true });
  const bundle = standIn(version);
  writeFileSync(path.join(dir, "echorank.mjs"), bundle);
  writeFileSync(path.join(dir, "version.json"), JSON.stringify({ version, sha256: sha256(bundle) }, null, 2));
  return bundle;
}

/** Runs a script with `sh` (asynchronously: the stand-in server lives in this process). */
function sh(args: string[], options: { input?: string; env?: Record<string, string>; shell?: string } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(options.shell ?? "sh", args, { env: (options.env ?? { PATH: process.env.PATH ?? "" }) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "echorank-dist-"));
  // The routes read process.cwd()/dist-cli; the real one (built or not) must not leak into the tests.
  vi.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.API_TOKEN;
  delete process.env.ECHORANK_PUBLIC_URL;
  rmSync(root, { recursive: true, force: true });
});

describe("GET /api/cli/* routes", () => {
  it("answer 503 with the build hint, and a failing script, when the bundle has not been built", async () => {
    for (const route of [getBundle, getVersion]) {
      const res = await route(get("/api/cli/x"), noCallback);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: CLI_NOT_BUILT, details: { code: "cli_not_built" } });
    }
    expect(CLI_NOT_BUILT).toContain("npm run build:cli");

    const res = await getInstall(get("/api/cli/install.sh"));
    // 200 on purpose: behind `curl -f` an error status would give `sh` nothing to run.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    const script = await res.text();
    expect((await sh(["-n"], { input: script })).code).toBe(0);
    const run = await sh([], { input: script });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("npm run build:cli");
  });

  it("treats a half-written or malformed build as not built", async () => {
    const dir = path.join(root, "dist-cli");
    build("1.0.0");
    rmSync(path.join(dir, "echorank.mjs"));
    expect((await getVersion(get("/api/cli/version"), noCallback)).status).toBe(503);
    build("1.0.0");
    for (const bad of ["not json", JSON.stringify({ version: "1.0.0" }), JSON.stringify({ version: "1.0.0", sha256: "abc" }), JSON.stringify({ version: "1'; id #", sha256: "a".repeat(64) })]) {
      writeFileSync(path.join(dir, "version.json"), bad);
      expect((await getVersion(get("/api/cli/version"), noCallback)).status).toBe(503);
      expect((await getBundle(get("/api/cli/echorank.mjs"), noCallback)).status).toBe(503);
    }
  });

  it("serve the bundle and its version, and see a rebuild without a restart", async () => {
    const first = build("1.2.3");
    const version = await getVersion(get("/api/cli/version"), noCallback);
    expect(version.status).toBe(200);
    expect(version.headers.get("cache-control")).toBe("no-cache");
    expect(await version.json()).toEqual({ version: "1.2.3", sha256: sha256(first) });

    const bundle = await getBundle(get("/api/cli/echorank.mjs"), noCallback);
    expect(bundle.status).toBe(200);
    expect(bundle.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(bundle.headers.get("cache-control")).toBe("no-cache");
    const etag = bundle.headers.get("etag")!;
    expect(etag).toBe(`"${sha256(first)}"`);
    expect(await bundle.text()).toBe(first);

    const cached = await getBundle(get("/api/cli/echorank.mjs", { "if-none-match": etag }), noCallback);
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");

    const second = build("1.2.4");
    const fresh = await getBundle(get("/api/cli/echorank.mjs", { "if-none-match": etag }), noCallback);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toBe(second);
    expect(await (await getVersion(get("/api/cli/version"), noCallback)).json()).toEqual({ version: "1.2.4", sha256: sha256(second) });
  });

  it("serves an install script that names the origin the request came in on", async () => {
    build("1.2.3");
    const res = await getInstall(get("/api/cli/install.sh", { "x-forwarded-proto": "https", "x-forwarded-host": "echorank.example.com" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const script = await res.text();
    expect(script).toBe(installScript("https://echorank.example.com"));
    expect(script).toContain("server='https://echorank.example.com'\n");
  });
});

describe("proxy", () => {
  const request = (pathname: string) => new NextRequest(`http://localhost:3000${pathname}`, { headers: { host: "localhost:3000" } });

  it("lets /api/cli/* through without credentials when API_TOKEN is set, and nothing else", async () => {
    process.env.API_TOKEN = "s3cret-token";
    for (const open of ["/api/cli/install.sh", "/api/cli/version", "/api/cli/echorank.mjs"]) expect((await proxy(request(open))).status, open).toBe(200);
    for (const guarded of ["/api/cli", "/api/client/x", "/api/clients", "/api/sites", "/api/settings/devices", "/api/settings/tokens", "/api/sites/api/cli/x"]) {
      expect((await proxy(request(guarded))).status, guarded).toBe(401);
    }
    expect((await proxy(request("/settings"))).status).toBe(307);
  });
});

describe("origin derivation", () => {
  it("accepts only a bare http(s) origin", () => {
    expect(safeOrigin("https://echorank.example.com")).toBe("https://echorank.example.com");
    expect(safeOrigin(" HTTPS://EchoRank.Example.com/ ")).toBe("https://echorank.example.com");
    expect(safeOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(safeOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(safeOrigin("http://[::1]:3000")).toBe("http://[::1]:3000");
    expect(safeOrigin("https://example.com:443")).toBe("https://example.com");
    for (const bad of [
      undefined,
      null,
      "",
      "example.com",
      "ftp://example.com",
      "javascript://example.com",
      "https://example.com/path",
      "https://example.com?x=1",
      "https://example.com#x",
      "https://user:pass@example.com",
      "https://user@example.com",
      "https://example.com:99999",
      "https://example.com:port",
      "https://-example.com",
      "https://example.com'; touch pwned; '",
      "https://$(id).example.com",
      "https://`id`.example.com",
      "https://example.com;id",
      "https://example.com&id",
      "https://example.com|id",
      "https://example.com id",
      "https://example.com\nid",
      "https://example.com\\",
      'https://example.com"',
      "https://exa_mple.com",
      "https://ex%61mple.com",
      "https://0x7f.1",
      "https://[::1",
      "https://münchen.example",
    ]) {
      expect(safeOrigin(bad), String(bad)).toBeNull();
    }
  });

  it("prefers ECHORANK_PUBLIC_URL, then the forwarded headers, then the Host header, then the request URL", () => {
    expect(publicOrigin(get("/x"))).toBe("http://localhost:3000");
    expect(publicOrigin(get("/x", { host: "internal:3000" }))).toBe("http://internal:3000");
    expect(publicOrigin(get("/x", { host: "internal:3000", "x-forwarded-host": "echorank.example.com", "x-forwarded-proto": "https" }))).toBe("https://echorank.example.com");
    // Proxy chains append; the first entry is the one the client used.
    expect(publicOrigin(get("/x", { "x-forwarded-host": "echorank.example.com, proxy.internal", "x-forwarded-proto": "https, http" }))).toBe("https://echorank.example.com");
    expect(publicOrigin(get("/x", { "x-forwarded-host": "echorank.example.com", "x-forwarded-proto": "gopher" }))).toBe("http://echorank.example.com");

    process.env.ECHORANK_PUBLIC_URL = "https://public.example.com/";
    expect(publicOrigin(get("/x", { "x-forwarded-host": "other.example.com", "x-forwarded-proto": "http" }))).toBe("https://public.example.com");
    // A setting that is not a bare origin is ignored, not half-used.
    process.env.ECHORANK_PUBLIC_URL = "https://public.example.com/echorank";
    expect(publicOrigin(get("/x", { "x-forwarded-host": "other.example.com" }))).toBe("http://other.example.com");
  });

  it("falls back to the request URL when the Host or forwarded headers try to inject shell syntax", async () => {
    build("1.0.0");
    const payloads = [
      "evil.example'; touch pwned; echo '",
      "evil.example$(touch pwned)",
      "evil.example`touch pwned`",
      'evil.example"; touch pwned; "',
      "evil.example; touch pwned",
      "evil.example && touch pwned",
      "evil.example | sh",
      "evil.example/$(touch pwned)",
      "user@evil.example",
      "evil.example\\",
      "evil.example #",
      "$IFS",
      "'",
    ];
    for (const payload of payloads) {
      const attempts: Record<string, string>[] = [{ "x-forwarded-host": payload }, { host: payload }, { "x-forwarded-host": payload, "x-forwarded-proto": payload }, { "x-forwarded-proto": `https'; touch pwned; '` }];
      for (const headers of attempts) {
        const request = get("/api/cli/install.sh", headers);
        expect(publicOrigin(request), JSON.stringify(headers)).toBe("http://localhost:3000");
        const script = await (await getInstall(request)).text();
        expect(script, JSON.stringify(headers)).toBe(installScript("http://localhost:3000"));
        expect(script).not.toContain("pwned");
        expect(script).not.toContain("evil");
      }
    }
    // The script with the worst payload still parses, and the origin is one single-quoted word.
    const script = await (await getInstall(get("/api/cli/install.sh", { "x-forwarded-host": payloads[0] }))).text();
    expect((await sh(["-n"], { input: script })).code).toBe(0);
    expect(script.match(/^ {2}server=(.*)$/m)?.[1]).toBe("'http://localhost:3000'");
  });

  it("quotes for the shell and refuses an origin that was not validated", () => {
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(() => installScript("https://example.com'; id; '")).toThrow();
    expect(() => installScript("https://example.com/")).toThrow();
    expect(failingInstallScript("it's $(id) `id`")).toContain(`'echorank install: it'\\''s $(id) \`id\`'`);
  });
});

describe("install script", () => {
  let server: Server;
  let origin: string;
  /** What the stand-in server hands out; a test can swap it to simulate an upgrade or a tampered download. */
  let served: { version: string; sha256: string; bundle: string };
  let hits: string[];
  let sandbox: string;

  const serve = (version: string) => {
    const bundle = standIn(version);
    served = { version, sha256: sha256(bundle), bundle };
  };
  /** HOME and both ECHORANK_* directories live in the sandbox: nothing may reach the real home directory. */
  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? "",
    HOME: path.join(sandbox, "home"),
    ECHORANK_HOME: path.join(sandbox, "state"),
    ECHORANK_BIN_DIR: path.join(sandbox, "bin"),
    ...extra,
  });
  const install = (extra?: Record<string, string>, shell = "sh") => sh([], { input: installScript(origin), env: env(extra), shell });
  const launcher = () => path.join(sandbox, "bin", "echorank");
  const run = (file: string, args: string[]) => sh([file, ...args], { env: env() });
  const mode = (file: string) => statSync(file).mode & 0o777;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/api/cli/version") return res.setHeader("content-type", "application/json").end(JSON.stringify({ version: served.version, sha256: served.sha256 }));
      if (req.url === "/api/cli/echorank.mjs") return res.setHeader("content-type", "text/javascript; charset=utf-8").end(served.bundle);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  beforeEach(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), "echorank-install-"));
    mkdirSync(path.join(sandbox, "home"));
    hits = [];
    serve("1.0.0");
  });
  afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

  it("is valid POSIX sh, wrapped in one function, and never talks about tokens", async () => {
    const script = installScript("https://echorank.example.com");
    expect((await sh(["-n"], { input: script })).code).toBe(0);
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain("set -eu");
    expect(script).toContain("server='https://echorank.example.com'");
    expect(script).not.toContain("@ORIGIN");
    expect(script).not.toMatch(/token|erd_|password|secret/i);
    // Nothing but comments, `set` and the function definition runs before the last line.
    expect(script.trimEnd().endsWith("\n}\n\nechorank_install")).toBe(true);
    const top = script.split("\n").filter((line) => line && !/^[\s#}]/.test(line));
    expect(top).toEqual(["set -eu", "echorank_install() {", "echorank_install"]);
    // Cut anywhere before the end, it runs nothing: no file appears.
    const cut = await sh([], { input: installScript(origin).slice(0, -"echorank_install\n".length - 40), env: env() });
    expect(cut.code).not.toBe(0);
    expect(hits).toEqual([]);
    expect(existsSync(path.join(sandbox, "state"))).toBe(false);
  });

  it("installs the verified bundle and a working launcher, and prints the next steps", async () => {
    const out = await install();
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(hits).toEqual(["/api/cli/version", "/api/cli/echorank.mjs"]);

    const bundle = path.join(sandbox, "state", "bin", "echorank.mjs");
    expect(readFileSync(bundle, "utf8")).toBe(served.bundle);
    expect(mode(bundle)).toBe(0o755);
    expect(mode(path.join(sandbox, "state"))).toBe(0o700);
    expect(readFileSync(launcher(), "utf8")).toBe(`#!/bin/sh\nexec node '${bundle}' "$@"\n`);
    expect(mode(launcher())).toBe(0o755);
    expect(readdirSync(path.join(sandbox, "state", "bin"))).toEqual(["echorank.mjs"]);
    expect(readdirSync(path.join(sandbox, "bin"))).toEqual(["echorank"]);

    const ran = await run(launcher(), ["daemon", "status", "--output", "json"]);
    expect(ran.stdout).toBe("echorank-standin 1.0.0 daemon status --output json\n");

    expect(out.stdout).toContain(`Installed echorank 1.0.0 to ${bundle}`);
    expect(out.stdout).toContain(`  echorank login --server '${origin}'\n  echorank daemon start\n`);
    // The sandbox bin directory is not on PATH, so the exact line to add is printed.
    expect(out.stdout).toContain(`  export PATH="${path.join(sandbox, "bin")}:$PATH"\n`);
    // Nothing outside the two ECHORANK_* directories.
    expect(readdirSync(path.join(sandbox, "home"))).toEqual([]);
    expect(readdirSync(sandbox).sort()).toEqual(["bin", "home", "state"]);
  });

  it("defaults to ~/.echorank and ~/.local/bin, and stays quiet about PATH when the launcher is already on it", async () => {
    const home = path.join(sandbox, "home");
    const out = await sh([], { input: installScript(origin), env: { HOME: home, PATH: `${path.join(home, ".local", "bin")}:${process.env.PATH}` } });
    expect(out.code).toBe(0);
    expect(readFileSync(path.join(home, ".echorank", "bin", "echorank.mjs"), "utf8")).toBe(served.bundle);
    expect(existsSync(path.join(home, ".local", "bin", "echorank"))).toBe(true);
    expect(out.stdout).not.toContain("export PATH");
    expect(readdirSync(sandbox)).toEqual(["home"]);
  });

  it("upgrades in place when it is run again", async () => {
    expect((await install()).code).toBe(0);
    writeFileSync(path.join(sandbox, "state", "config.json"), "{}", { mode: 0o600 });
    serve("1.1.0");
    const again = await install();
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Installed echorank 1.1.0");
    expect((await run(launcher(), ["version"])).stdout).toBe("echorank-standin 1.1.0 version\n");
    // Same version once more: still fine, and the device's state is untouched.
    expect((await install()).code).toBe(0);
    expect(readdirSync(path.join(sandbox, "state")).sort()).toEqual(["bin", "config.json"]);
    expect(readdirSync(path.join(sandbox, "state", "bin"))).toEqual(["echorank.mjs"]);
    expect(readdirSync(path.join(sandbox, "bin"))).toEqual(["echorank"]);
  });

  it("aborts on a checksum mismatch without leaving a bundle or a launcher", async () => {
    served.bundle += "console.log('tampered');\n";
    const out = await install();
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("checksum mismatch");
    expect(out.stdout).not.toContain("echorank login");
    expect(existsSync(launcher())).toBe(false);
    expect(readdirSync(path.join(sandbox, "state", "bin"))).toEqual([]);
  });

  it("keeps the installed version when an upgrade fails its checksum", async () => {
    expect((await install()).code).toBe(0);
    serve("2.0.0");
    served.sha256 = "0".repeat(64);
    expect((await install()).code).toBe(1);
    expect((await run(launcher(), ["version"])).stdout).toBe("echorank-standin 1.0.0 version\n");
    expect(readdirSync(path.join(sandbox, "state", "bin"))).toEqual(["echorank.mjs"]);
  });

  it("fails loudly when the server has no build, or node is too old", async () => {
    served.sha256 = "";
    const unbuilt = await install();
    expect(unbuilt.code).toBe(1);
    expect(unbuilt.stderr).toContain("did not return a checksum");
    expect(existsSync(path.join(sandbox, "state"))).toBe(false);

    const down = await sh([], { input: installScript("http://127.0.0.1:1"), env: env() });
    expect(down.code).toBe(1);
    expect(down.stderr).toContain("could not read http://127.0.0.1:1/api/cli/version");

    serve("1.0.0");
    const stubs = path.join(sandbox, "stubs");
    mkdirSync(stubs);
    writeFileSync(path.join(stubs, "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo v18.19.0; exit 0; fi\nexit 1\n`);
    chmodSync(path.join(stubs, "node"), 0o755);
    const old = await install({ PATH: `${stubs}:${process.env.PATH}` });
    expect(old.code).toBe(1);
    expect(old.stderr).toContain("Node.js 20 or newer is required, but node on PATH is v18.19.0");
    expect(existsSync(launcher())).toBe(false);
  });

  // `sh` is bash on macOS and dash on Debian/Ubuntu; the script has to behave the same under the stricter one.
  it.skipIf(!existsSync("/bin/dash"))("behaves the same under dash", async () => {
    expect((await sh(["-n"], { input: installScript(origin), shell: "/bin/dash" })).code).toBe(0);
    const out = await install(undefined, "/bin/dash");
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect((await run(launcher(), ["version"])).stdout).toBe("echorank-standin 1.0.0 version\n");
    served.sha256 = "0".repeat(64);
    const bad = await install(undefined, "/bin/dash");
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("checksum mismatch");
    expect(readdirSync(path.join(sandbox, "state", "bin"))).toEqual(["echorank.mjs"]);
  });

  it("survives a home directory with spaces and quotes in its name", async () => {
    const state = path.join(sandbox, "it's a home");
    const out = await install({ ECHORANK_HOME: state });
    expect(out.code).toBe(0);
    expect((await run(launcher(), ["agents"])).stdout).toBe("echorank-standin 1.0.0 agents\n");
    expect(readdirSync(path.join(state, "bin"))).toEqual(["echorank.mjs"]);
  });

  it("is what the route serves for this origin, end to end", async () => {
    build(served.version, path.join(root, "dist-cli"));
    expect((await readCliBundle())?.sha256).toBe(served.sha256);
    const res = await getInstall(new Request(`${origin}/api/cli/install.sh`));
    const out = await sh([], { input: await res.text(), env: env() });
    expect(out.code).toBe(0);
    expect((await run(launcher(), ["version"])).stdout).toBe("echorank-standin 1.0.0 version\n");
  });
});

describe("the copy committed for GitHub installs (npm run release:cli)", () => {
  const root = path.resolve(__dirname, "..");

  it("install.sh is what the generator writes and parses as sh", async () => {
    const { githubInstallScript } = await import("@/lib/cli-distribution");
    const script = githubInstallScript();
    expect(readFileSync(path.join(root, "install.sh"), "utf8"), "run `npm run release:cli`").toBe(script);
    expect(script).toContain("https://raw.githubusercontent.com/kobeumut/EchoRank/$ref/cli/echorank.mjs");
    expect(script).not.toMatch(/@HEADER@|@SOURCE@/);
    expect((await sh(["-n"], { input: script })).code).toBe(0);
  });

  it("cli/ holds the program built from the current source, with its checksum", async () => {
    const { buildCli } = await import("../scripts/build-cli");
    const dir = mkdtempSync(path.join(tmpdir(), "echorank-release-"));
    try {
      const fresh = await buildCli(dir);
      const committed = JSON.parse(readFileSync(path.join(root, "cli", "version.json"), "utf8"));
      expect(committed, "run `npm run release:cli`").toEqual({ version: fresh.version, sha256: fresh.sha256 });
      expect(createHash("sha256").update(readFileSync(path.join(root, "cli", "echorank.mjs"))).digest("hex")).toBe(committed.sha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an ECHORANK_REF that is not a branch or tag name", async () => {
    const { githubInstallScript } = await import("@/lib/cli-distribution");
    const home = mkdtempSync(path.join(tmpdir(), "echorank-ref-"));
    try {
      const out = await sh([], { input: githubInstallScript(), env: { HOME: home, PATH: process.env.PATH ?? "", ECHORANK_REF: "main/../../x" } });
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("ECHORANK_REF is not a branch or tag name");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
