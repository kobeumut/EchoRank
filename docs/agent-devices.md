# Agent devices

By default the key-less CLI transport ([visibility.md](visibility.md#key-less-cli-transport-claude-codex-agy)) starts `claude` / `codex` / `agy` on the machine that runs the EchoRank server. An **agent device** moves that work to another machine: your laptop, a workstation, a small always-on box where the CLIs are signed in. The `echorank` program on that machine pairs with the server, reports what it can run and answers the prompts the server queues for it. If [multica](https://github.com/multica-ai/multica) is installed there, it can also hand a prompt to a multica agent.

```
 EchoRank server                                   your device
┌──────────────────────────┐   HTTPS, outbound    ┌──────────────────────────────┐
│ visibility / assistant   │   from the device    │ echorank daemon              │
│   └─ job queue per device│ ◄─── heartbeat ───── │   ├─ detects claude/codex/agy│
│                          │ ◄─── claim (poll) ── │   ├─ runs one CLI per job    │
│                          │ ──── job (prompt) ─► │   │   (locked down)          │
│                          │ ◄─── result ──────── │   └─ or a multica agent      │
└──────────────────────────┘                      └──────────────────────────────┘
```

The daemon only makes outbound requests, so the device needs no open port, public address or tunnel. The server never connects to it.

## Quick start

1. In the dashboard open **Settings → Agent devices**, add a device and give it a name. Copy the token (`erd_…`); it is shown once.
2. On the device (macOS or Linux, Node.js 20 or newer), with the CLIs you want installed and signed in as your user (`claude`, `codex`, `agy`; any subset):

   ```bash
   curl -fsSL https://echorank.example.com/api/cli/install.sh | sh
   echorank login --server https://echorank.example.com     # asks for the device token
   echorank daemon start
   ```

   Settings shows these three commands with your server's address filled in.
3. Back in **Settings**, the device is now online; pick it for each CLI that should run there. A CLI with no device chosen keeps running on the server.

## Install

```bash
curl -fsSL https://<your server>/api/cli/install.sh | sh
```

The CLI is one self-contained JavaScript file that every EchoRank server hands out; the device needs no checkout of the repository and no `npm install`. The script:

1. stops unless the system is macOS or Linux (on Windows, use WSL) and `node` is version 20 or newer;
2. downloads `/api/cli/version`, then `/api/cli/echorank.mjs`, and compares the file's SHA-256 with the one in the version (it stops, and installs nothing, when they differ);
3. puts the file at `~/.echorank/bin/echorank.mjs` and a two-line launcher named `echorank` in `~/.local/bin`;
4. tells you the line to add to your shell profile if `~/.local/bin` is not on your `PATH`.

It needs no `sudo`, never asks for a token and can be run again at any time (it replaces the program in place and leaves your configuration alone). Two variables change where things go; set them for the install and, in the case of `ECHORANK_HOME`, also whenever you run `echorank`:

| Variable | Default | |
| --- | --- | --- |
| `ECHORANK_HOME` | `~/.echorank` | The program (`bin/echorank.mjs`) and its state |
| `ECHORANK_BIN_DIR` | `~/.local/bin` | Where the `echorank` launcher is created |

### From GitHub

The same program is committed to the repository, so a device can also install it without reaching your server first:

```bash
curl -fsSL https://raw.githubusercontent.com/kobeumut/EchoRank/main/install.sh | sh
```

This script is [`install.sh`](../install.sh) at the repository root; it downloads [`cli/echorank.mjs`](../cli) and checks it against `cli/version.json`. To install from another branch or a tag, name it in the address and in `ECHORANK_REF` (the variable goes on the `sh` side of the pipe):

```bash
curl -fsSL https://raw.githubusercontent.com/kobeumut/EchoRank/<branch>/install.sh | ECHORANK_REF=<branch> sh
```

Pairing is the same (`echorank login --server https://<your server>`). `echorank update` afterwards takes the version your own server ships, which keeps the CLI and the server in step.

To read the script before running it, open `https://<your server>/api/cli/install.sh` in a browser. The three `/api/cli/*` addresses are public even when `API_TOKEN` protects the rest of the server: they serve the open-source program and nothing else.

## Sign in

```bash
echorank login --server https://echorank.example.com [--token erd_…] [--insecure]
```

The token comes from `--token`, from the `ECHORANK_DEVICE_TOKEN` variable, or, with neither, from a prompt that does not echo what you type. Prefer the prompt or the variable: command-line arguments are visible in the process list and stay in your shell history. `login` sends one heartbeat to check the server and the token, then saves both to `~/.echorank/config.json` (readable by your user only).

The server URL must be `https://` unless the host is `localhost`, or you pass `--insecure` on a network you trust.

`echorank logout` removes the saved server and token from the device. To cut a device off from the server side, remove it in Settings; its token stops working at once.

## The daemon

| Command | |
| --- | --- |
| `echorank daemon start` | Start it in the background. `--foreground` keeps it in the terminal instead (what a supervisor wants); `--concurrency <n>` sets how many prompts run at the same time; `--multica` / `--no-multica` allow or refuse jobs for multica agents (off unless `--multica` was given, see [multica](#multica)) |
| `echorank daemon stop` | Stop it. Running jobs are given time to finish |
| `echorank daemon restart` | Stop, then start |
| `echorank daemon status` | Whether it is running, and against which server. `--output json` for scripts |
| `echorank daemon logs` | The log. `-f` follows it, `-n <lines>` sets how much of the end is shown |
| `echorank agents` | What this device has: the agent CLIs with their versions and models, and the multica agents. `--output json` for scripts |

The daemon sends a heartbeat every 30 s and long-polls the server for prompts. It logs one line per job (which CLI, how long, the outcome) and never the prompt, the answer or the token. The device's name is set in the dashboard, not on the device.

### Start it automatically

```bash
echorank daemon autostart enable     # also: disable, status
```

This registers the daemon with the operating system for your user: a launchd user agent on macOS, a systemd user unit on Linux. It then starts when you log in and is restarted if it dies. No `sudo` is involved. The service gets the `PATH` of the shell you ran `autostart enable` in, because that is where the agent CLIs are found; after installing a CLI somewhere new, run `echorank daemon autostart enable` again from a shell that can see it. On a Linux machine that should run it without anyone logged in, also run `loginctl enable-linger $USER` once.

### Update

```bash
echorank update
```

Downloads the current program from the paired server, checks its SHA-256 and replaces the installed file. Run `echorank daemon restart` afterwards so the running daemon uses it. `echorank version` prints what is installed. Re-running the install command does the same job.

### Uninstall

```bash
echorank daemon autostart disable
echorank daemon stop
echorank logout
rm -rf ~/.echorank ~/.local/bin/echorank
```

Then remove the device in **Settings → Agent devices**.

## Where state lives

Everything is under `~/.echorank/` (or `ECHORANK_HOME`):

| Path | |
| --- | --- |
| `bin/echorank.mjs` | The program |
| `config.json` | Server URL and device token, mode `0600` |
| `daemon.pid` | Process id of the background daemon |
| `daemon.log` | Its log (`echorank daemon logs`) |

Variables read on the device: `ECHORANK_HOME`, `ECHORANK_DEVICE_TOKEN` (for `login`), and the same `CLAUDE_CLI_BIN`, `CODEX_CLI_BIN`, `AGY_CLI_BIN` and `*_CLI_MODEL` the server understands (a model chosen in the dashboard wins). `MULTICA_BIN` points at a `multica` that is not on `PATH`, and `MULTICA_CONFIG` at a multica login file other than `~/.multica/config.json`. These are read from the environment of the shell that starts the daemon.

## Security model

- **The token.** A device token only works on the three `/api/daemon/*` endpoints: it can report capabilities, receive the prompts queued for that one device and post their results. It cannot read sites, scores or settings. Whoever holds it can read those prompts and return made-up answers, so treat it like a password: it lives in `config.json` with mode `0600`, and `echorank` refuses a plain-`http` server that is not local. Revoke it by removing the device in Settings; the daemon then stops on its next request instead of retrying forever.
- **The download.** The install script and `echorank update` verify the program's SHA-256 against the version the server publishes. That catches a damaged or cut-off download; it does not protect against a server you should not trust, because the same server publishes both. Install only from your own EchoRank server, over https.
- **Direct mode is locked down.** A direct job runs the same invocation as on the server (`runCli` in `src/lib/visibility-cli.ts`): headless, single turn, an empty throw-away working directory, an allow-listed environment (no API keys, and not the device token), `claude --restricted` with only `WebSearch`, `codex` with shell tools off in a read-only sandbox, `agy --sandbox`. Prompts can contain text crawled from third-party sites; this is what keeps a prompt injection from touching your machine. The prompt goes to the CLI on stdin where the CLI supports it.
- **Results.** The daemon returns the CLI's raw output and the server parses it, so both sides stay in step. On a failure before or around the run (CLI missing, timeout, spawn error) only a code leaves the device: `not_configured`, `timeout`, `provider_error`, ….
- **The multica gate.** A multica agent is the opposite of the above: it runs with the agent's full permissions (shell, files, repositories, MCP servers) on whichever machine hosts its runtime, which may be a teammate's. Handing it text that may quote a third-party website is a real prompt-injection risk. So multica jobs are refused unless the daemon was started with `--multica`. Without it the heartbeat still lists the agents, marked as not enabled, and the server does not route to them. The daemon also refuses an agent that it does not itself list, whatever the server asks for.
- **Time budget.** `timeoutMs` in a job is how long the run may take, counted from the moment the daemon claims it (a job may wait in the queue for a free slot for as long again). The daemon uses it as the hard limit and kills the CLI's process group (or deletes the multica chat, which cancels its run) when it passes.

## multica

```bash
echorank daemon start --multica
```

With [multica](https://github.com/multica-ai/multica) installed and signed in on the device (`multica login`), this offers every agent that `multica agent list` shows, in **Settings** next to the plain CLIs: whatever CLI the agent is built on (`claude`, `codex`, `opencode`, `pi`, …) and whichever machine hosts its runtime. Pick one for a CLI slot and the prompts of that slot go to the agent.

How a prompt is sent:

1. The heartbeat lists the agents with read-only CLI commands (`multica version`, `multica daemon status`, `multica agent list`, `multica runtime list`). Archived agents are left out.
2. For each prompt the daemon opens a **private chat** with the agent through multica's API (`POST /api/chat/sessions`, then `POST …/messages` with the prompt), using the server address, workspace and token that `multica login` saved in `~/.multica/config.json`.
3. It polls the chat until the agent's run is finished, reads the agent's reply, and **deletes the chat**. If the job's time runs out first, deleting the chat also cancels the run, and the job fails with `timeout`.

No issue is opened, nothing appears on the board, and nothing is left in the workspace afterwards. While a prompt is running, a chat named `EchoRank <job id>` is visible to you (chats are private to their creator) in multica's Chat page.

What to know:

- **It is the real agent.** Its instructions, model, skills, MCP servers and runtime are all in play, so answers are not comparable with the bare CLIs, and the model is the one set on the agent in multica (Settings shows it; it cannot be changed from EchoRank).
- **It runs where the agent's runtime is.** For an agent on someone else's machine, the prompt runs there. If that runtime is offline the message waits and the job ends with `timeout`.
- **Full permissions.** See the multica gate above: turn this on only for agents you would let read untrusted text.
- **The token.** The daemon reads multica's token from `~/.multica/config.json` (`MULTICA_CONFIG` names another file) and sends it only to the server named in that file, only over https (plain http is accepted for a multica server on the same machine), and never follows a redirect with it. It is not sent to EchoRank and not written to the log.
- **An unofficial path.** multica's CLI has no command for chatting with an agent, so this uses the same HTTP API as multica's own apps. It was written against multica 0.14; a multica update can change it, in which case jobs fail with `error:provider_error` or `error:invalid_response`.

## For server operators

- **The build.** `npm run build:cli` writes `dist-cli/echorank.mjs` and `dist-cli/version.json`. `npm run build` and `npm run dev` run it first, so a normal deployment needs nothing extra. Until it has run, `/api/cli/version` and `/api/cli/echorank.mjs` answer `503`, and the install script prints that the CLI has not been built and exits 1.
- **The copy on GitHub.** `npm run release:cli` writes `cli/echorank.mjs`, `cli/version.json` and `install.sh`, which are committed. Run it and commit the result whenever the CLI changes; `tests/cli-distribution.test.ts` fails while the committed copy is behind the source.
- **The address in the install script.** The script downloads from the address it was requested on: `X-Forwarded-Proto` / `X-Forwarded-Host` from your reverse proxy, else the `Host` header. Set `ECHORANK_PUBLIC_URL` (for example `https://echorank.example.com`, no path) to pin it; do that when the proxy does not forward those headers. Whatever the source, only a plain `http(s)://host[:port]` is ever written into the script.
- **Endpoints.**

  | Request | Purpose |
  | --- | --- |
  | `GET /api/cli/install.sh` | The install script (public) |
  | `GET /api/cli/version` | `{ "version", "sha256" }` of the current program (public) |
  | `GET /api/cli/echorank.mjs` | The program (public) |
  | `POST /api/daemon/heartbeat` | Every 30 s: hostname, platform, installed CLIs with version and models, multica state. A device is online while its last heartbeat is younger than 90 s |
  | `POST /api/daemon/jobs/claim` | Long poll (the server holds it up to 25 s) for the next prompt |
  | `POST /api/daemon/jobs/:id/result` | The raw CLI output, a multica agent's reply, or a sanitized error code |

  The wire format is defined once, in `src/lib/agent-devices/protocol.ts`, and used by both sides.
- **Development.** From a checkout, `npm run cli -- <command>` runs the CLI from source without building or installing it, for example `npm run cli -- login --server http://localhost:3000` and `npm run cli -- daemon start --foreground`. Point `ECHORANK_HOME` at a scratch directory to keep it apart from an installed copy.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `echorank: command not found` after installing | `~/.local/bin` is not on `PATH`. Add the `export PATH=…` line the installer printed to your shell profile and open a new terminal |
| The installer says Node.js 20 or newer is required | `node` is missing or old in the shell that ran the installer. With a version manager (nvm, fnm, asdf), select a current version first |
| The installer says the CLI has not been built | On the server: `npm run build:cli`, or rebuild and redeploy |
| `checksum mismatch` while installing or updating | The download was damaged, or the server was being redeployed at that moment. Run it again |
| The install script downloads from the wrong address | The reverse proxy does not forward the public host. Set `ECHORANK_PUBLIC_URL` on the server |
| `login` refuses an `http://` URL | The server URL is plain http and not local. Use https, or `--insecure` on a trusted network |
| `login` or the log says the token was rejected (401) | The token was mistyped, or the device was removed in Settings. Add a device again and run `echorank login` |
| `login` gets a 404 | The URL is not an EchoRank server with agent devices (wrong address, old version) |
| Device shows offline in Settings | `echorank daemon status`, then `echorank daemon logs`. Heartbeat errors mean the server is unreachable from the device; the daemon keeps retrying by itself |
| The daemon is gone after a reboot | `echorank daemon autostart enable` |
| A CLI is missing from `echorank agents` | It is not on the `PATH` of the shell you are in. If `echorank agents` lists it but Settings does not, the daemon was started with an older `PATH`: `echorank daemon restart`, or with autostart, `echorank daemon autostart enable` again |
| A CLI shows no models | The CLI could not list them (`codex debug models`, `agy models`); it still works with its default model |
| Jobs end with `error:unauthorized` or `error:rate_limited` | The CLI on the device is not signed in, or its subscription quota is used up |
| Jobs end with `error:not_configured` | The CLI was removed, or a multica job arrived while `--multica` is off, or multica is not signed in on the device, or the agent is gone, archived or not yours to run |
| multica agents show as not enabled in Settings | `echorank daemon restart --multica` |
| A multica agent is missing from the list | It is archived, or `multica agent list` on the device does not show it (another workspace, not signed in). The list is refreshed every 10 minutes |
| A multica job ends with `error:timeout` | The agent's runtime is offline or busy, or the agent needs longer than the CLI timeout (`LLM_CLI_TIMEOUT_MS`) |
| A job line in the log ends with `dropped (HTTP 404)` | The asker gave up before the answer arrived (the answer took longer than its budget); nothing to do |
