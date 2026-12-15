#!/bin/sh
# EchoRank CLI installer (GitHub copy; an EchoRank server also serves its own at /api/cli/install.sh)
#   curl -fsSL https://raw.githubusercontent.com/kobeumut/EchoRank/main/install.sh | sh
#   ECHORANK_REF      branch or tag to install from          (default: main)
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

  server=
  ref=main
  if [ -n "$(printenv ECHORANK_REF || true)" ]; then ref=$ECHORANK_REF; fi
  case "$ref" in
    *[!A-Za-z0-9._/-]* | *..* | /* | */) fail "ECHORANK_REF is not a branch or tag name: $ref" ;;
  esac
  version_url=https://raw.githubusercontent.com/kobeumut/EchoRank/$ref/cli/version.json
  bundle_url=https://raw.githubusercontent.com/kobeumut/EchoRank/$ref/cli/echorank.mjs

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
