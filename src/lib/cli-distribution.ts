import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./http";

/**
 * Server side of the standalone `echorank` CLI (docs/agent-devices.md): `npm run build:cli` writes one self-contained
 * file and its checksum to dist-cli/, and /api/cli/* hands them to devices together with an install script.
 * Everything here is public on purpose: it is the open-source program, and it holds no secret.
 */

export const CLI_BUNDLE_FILE = "echorank.mjs";
export const CLI_NOT_BUILT = "The echorank CLI has not been built on this server. Run `npm run build:cli` (or rebuild the app) and try again.";

export type CliVersion = { version: string; sha256: string };
export type CliBundle = CliVersion & { body: Buffer; etag: string };

/** Read at request time (never imported), so a rebuild is served without restarting the server. */
const distDir = () => path.join(process.cwd(), "dist-cli");

/** version.json as the build wrote it, or null when it is missing or not what the install script can parse. */
export async function readCliVersion(dir = distDir()): Promise<CliVersion | null> {
  try {
    const { version, sha256 } = JSON.parse(await readFile(path.join(dir, "version.json"), "utf8")) as Record<string, unknown>;
    if (typeof version !== "string" || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return null;
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
    return { version, sha256 };
  } catch {
    return null;
  }
}

/** The bundle with its version. The ETag is the hash of the bytes served, so it is right even in the middle of a rebuild. */
export async function readCliBundle(dir = distDir()): Promise<CliBundle | null> {
  const meta = await readCliVersion(dir);
  if (!meta) return null;
  try {
    const body = await readFile(path.join(dir, CLI_BUNDLE_FILE));
    return { ...meta, body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
  } catch {
    return null;
  }
}

export const cliNotBuilt = () => new HttpError(503, CLI_NOT_BUILT, { code: "cli_not_built" });

const HOST = /^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * `http(s)://host[:port]` and nothing else, or null. The result is written into a shell script, so this is an
 * allow-list: the host may only hold hostname characters, and `new URL` must read the value back as that same host
 * with no credentials, path or query (which also rejects spellings the parser would rewrite, like `0x7f.1`).
 */
export function safeOrigin(value: string | null | undefined): string | null {
  const candidate = value?.trim().replace(/\/+$/, "").toLowerCase();
  const match = candidate?.match(/^https?:\/\/([^/]+)$/);
  const host = match?.[1].match(HOST);
  if (!candidate || !host) return null;
  try {
    const url = new URL(candidate);
    const bare = url.hostname === host[1] && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
    return bare ? url.origin : null;
  } catch {
    return null;
  }
}

const first = (header: string | null) => header?.split(",")[0].trim() || null;

/**
 * The address devices should use for this server: ECHORANK_PUBLIC_URL when set, else what the request says (the
 * reverse proxy's forwarded host and protocol, read like `isSameOrigin` in auth.ts), else the request URL itself.
 * The headers are the caller's to forge, which is why every candidate goes through `safeOrigin`.
 */
export function publicOrigin(request: Request): string | null {
  const configured = safeOrigin(process.env.ECHORANK_PUBLIC_URL);
  if (configured) return configured;
  let url: URL | null = null;
  try {
    url = new URL(request.url);
  } catch {}
  const host = first(request.headers.get("x-forwarded-host")) ?? request.headers.get("host")?.trim() ?? url?.host;
  const forwardedProto = first(request.headers.get("x-forwarded-proto"))?.toLowerCase();
  const proto = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : (url?.protocol.replace(":", "") ?? "http");
  return safeOrigin(`${proto}://${host}`) ?? safeOrigin(url?.origin);
}

/** POSIX single quoting: safe for any string, whatever `safeOrigin` let through. */
export const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** What `curl … | sh` gets when there is nothing to install: it must fail loudly, so it is a script and not a 503. */
export const failingInstallScript = (message: string) => `#!/bin/sh\nprintf '%s\\n' ${shQuote(`echorank install: ${message}`)} >&2\nexit 1\n`;

/**
 * The installer for `curl -fsSL <origin>/api/cli/install.sh | sh`. `origin` must come from `safeOrigin`.
 * It never handles a device token: pairing is `echorank login`, run by the user afterwards.
 */
export function installScript(origin: string): string {
  if (safeOrigin(origin) !== origin) throw new Error("installScript needs a validated origin");
  const header = `# EchoRank CLI installer, generated by ${origin}\n#   curl -fsSL ${origin}/api/cli/install.sh | sh`;
  const source = `  server=${shQuote(origin)}\n  version_url=$server/api/cli/version\n  bundle_url=$server/api/cli/echorank.mjs`;
  return fill(header, source);
}

/** Where the committed copy of the program lives (`npm run release:cli` writes cli/ and install.sh). */
export const GITHUB_REPO = "kobeumut/EchoRank";
export const GITHUB_INSTALL_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/main/install.sh`;

/**
 * The installer committed as /install.sh: the same script, but it downloads the program from this repository on
 * GitHub instead of from an EchoRank server, so a device can be set up before it can reach the server.
 * ECHORANK_REF picks a branch or tag other than main.
 */
export function githubInstallScript(): string {
  const header = `# EchoRank CLI installer (GitHub copy; an EchoRank server also serves its own at /api/cli/install.sh)
#   curl -fsSL ${GITHUB_INSTALL_URL} | sh
#   ECHORANK_REF      branch or tag to install from          (default: main)`;
  const source = String.raw`  server=
  ref=main
  if [ -n "$(printenv ECHORANK_REF || true)" ]; then ref=$ECHORANK_REF; fi
  case "$ref" in
    *[!A-Za-z0-9._/-]* | *..* | /* | */) fail "ECHORANK_REF is not a branch or tag name: $ref" ;;
  esac
  version_url=https://raw.githubusercontent.com/${GITHUB_REPO}/$ref/cli/version.json
  bundle_url=https://raw.githubusercontent.com/${GITHUB_REPO}/$ref/cli/echorank.mjs`;
  return fill(header, source);
}

const fill = (header: string, source: string) => INSTALL_TEMPLATE.replace("@HEADER@", () => header).replace("@SOURCE@", () => source);

// String.raw, and no dollar-brace in the shell either, so the text below is the script character for character.
const INSTALL_TEMPLATE = String.raw`#!/bin/sh
@HEADER@
# Installs the echorank program for the current user (no sudo). Re-run it to upgrade.
#   ECHORANK_HOME     where the program and its state live   (default: ~/.echorank)
#   ECHORANK_BIN_DIR  where the echorank launcher is created (default: ~/.local/bin)
set -eu

# The whole installer is one function called on the last line, so a download that was cut off runs nothing.
echorank_install() {
  tmp=
  launcher_tmp=

  say() { printf '%s\n' "$*"; }
  fail() {
    printf 'echorank install: %s\n' "$*" >&2
    exit 1
  }
  cleanup() {
    if [ -n "$tmp" ]; then rm -f "$tmp"; fi
    if [ -n "$launcher_tmp" ]; then rm -f "$launcher_tmp"; fi
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

@SOURCE@

  os=$(uname -s 2>/dev/null || echo unknown)
  case "$os" in
    Darwin | Linux) ;;
    *) fail "echorank runs on macOS and Linux only (this is $os). On Windows, use WSL." ;;
  esac

  command -v node >/dev/null 2>&1 || fail "Node.js 20 or newer is required, but no node was found on PATH. Install it (https://nodejs.org) and run this again."
  if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1; then
    found=$(node --version 2>/dev/null || echo unknown)
    fail "Node.js 20 or newer is required, but node on PATH is $found. Upgrade it and run this again."
  fi

  if command -v curl >/dev/null 2>&1; then
    fetch() { curl -fsSL "$1"; }
  elif command -v wget >/dev/null 2>&1; then
    fetch() { wget -qO- "$1"; }
  else
    fail "curl or wget is required."
  fi

  if command -v shasum >/dev/null 2>&1; then
    sha256_of() { shasum -a 256 "$1" | awk '{ print $1 }'; }
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256_of() { sha256sum "$1" | awk '{ print $1 }'; }
  else
    fail "shasum or sha256sum is required to verify the download."
  fi

  [ -n "$(printenv HOME || true)" ] || fail "HOME is not set."
  home=$HOME/.echorank
  if [ -n "$(printenv ECHORANK_HOME || true)" ]; then home=$ECHORANK_HOME; fi
  bin_dir=$HOME/.local/bin
  if [ -n "$(printenv ECHORANK_BIN_DIR || true)" ]; then bin_dir=$ECHORANK_BIN_DIR; fi
  bundle=$home/bin/echorank.mjs
  launcher=$bin_dir/echorank

  meta=$(fetch "$version_url") || fail "could not read $version_url (is it reachable, and has the CLI been built there?)"
  version=$(printf '%s\n' "$meta" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([0-9A-Za-z.+-]*\)".*/\1/p' | head -n 1)
  want=$(printf '%s\n' "$meta" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]*\)".*/\1/p' | head -n 1)
  [ "$(printf '%s' "$want" | wc -c | tr -d ' ')" = 64 ] || fail "$version_url did not return a checksum."

  if [ ! -d "$home" ]; then
    mkdir -p "$home"
    chmod 700 "$home"
  fi
  mkdir -p "$home/bin" "$bin_dir"

  # Downloaded next to its final place and moved only after the checksum matched, so a failed run changes nothing.
  tmp=$bundle.tmp.$$
  fetch "$bundle_url" >"$tmp" || fail "could not download $bundle_url"
  got=$(sha256_of "$tmp")
  [ "$got" = "$want" ] || fail "checksum mismatch for echorank.mjs (expected $want, got $got). Nothing was installed."
  chmod 755 "$tmp"
  mv -f "$tmp" "$bundle"
  tmp=

  # A wrapper and not a symlink: it finds whichever node is first on PATH when it runs (nvm, fnm, asdf, Homebrew).
  quoted=$(printf '%s' "$bundle" | sed "s/'/'\\\\''/g")
  launcher_tmp=$launcher.tmp.$$
  printf '#!/bin/sh\nexec node '\''%s'\'' "$@"\n' "$quoted" >"$launcher_tmp"
  chmod 755 "$launcher_tmp"
  mv -f "$launcher_tmp" "$launcher"
  launcher_tmp=

  label=echorank
  if [ -n "$version" ]; then label="echorank $version"; fi
  say "Installed $label to $bundle"
  say "Launcher: $launcher"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *)
      say ""
      say "$bin_dir is not on your PATH. Add this line to your shell profile (~/.zshrc, ~/.bashrc, ...) and open a new terminal:"
      say "  export PATH=\"$bin_dir:\$PATH\""
      ;;
  esac
  case "$server" in
    '' | https://* | http://localhost | http://localhost:* | http://127.0.0.1 | http://127.0.0.1:* | 'http://[::1]' | 'http://[::1]:'*) ;;
    *)
      say ""
      say "Note: $server is plain http. echorank login refuses it unless you add --insecure; use https if you can."
      ;;
  esac
  say ""
  say "Next, pair this device and start the daemon:"
  if [ -n "$server" ]; then
    say "  echorank login --server '$server'"
  else
    say "  echorank login --server https://<your EchoRank server>"
  fi
  say "  echorank daemon start"
}

echorank_install
`;
