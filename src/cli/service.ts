// Autostart: the daemon as a per-user service, a launchd agent on macOS and a systemd user unit on Linux.
// The file contents are pure functions of a ServiceSpec; the manager only writes the file and calls
// launchctl / systemctl.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExecResult } from "../lib/agent-daemon/exec";
import { CliError, type Env } from "./state";

export const LAUNCHD_LABEL = "tr.echorank.daemon";
export const SYSTEMD_UNIT = "echorank-daemon.service";
/** The daemon gives running jobs 2 minutes after SIGTERM; the service manager must not SIGKILL it earlier. */
const STOP_TIMEOUT_S = 130;
/** The daemon's exit code for "no usable login" (not logged in, token rejected): restarting cannot help. */
export const EXIT_CONFIG = 78;

export type ServiceSpec = {
  /** node, the program file, `daemon start --foreground`. No token: the daemon reads it from config.json. */
  program: string[];
  logFile: string;
  /** PATH of the shell that enabled autostart: service managers start with a minimal one that has no agent CLIs on it. */
  path: string;
  /** ECHORANK_HOME, when the state directory is not the default. */
  home?: string;
};

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(spec: ServiceSpec): string {
  const env = { PATH: spec.path, ...(spec.home ? { ECHORANK_HOME: spec.home } : {}) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${spec.program.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${key}</key>\n    <string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>${STOP_TIMEOUT_S}</integer>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

/** systemd expands `%` specifiers everywhere and `$VARS` in ExecStart. */
const unitQuote = (value: string, exec = false) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, () => (exec ? "$$" : "$"))}"`;

export function systemdUnit(spec: ServiceSpec): string {
  return `[Unit]
Description=EchoRank agent daemon

[Service]
Type=simple
ExecStart=${spec.program.map((arg) => unitQuote(arg, true)).join(" ")}
Environment=${unitQuote(`PATH=${spec.path}`)}
${spec.home ? `Environment=${unitQuote(`ECHORANK_HOME=${spec.home}`)}\n` : ""}Restart=always
RestartSec=10
RestartPreventExitStatus=${EXIT_CONFIG}
TimeoutStopSec=${STOP_TIMEOUT_S}
KillMode=mixed
StandardOutput=append:${spec.logFile.replace(/%/g, "%%")}
StandardError=append:${spec.logFile.replace(/%/g, "%%")}

[Install]
WantedBy=default.target
`;
}

export const launchdPlistPath = (userHome: string) => path.join(userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
export const systemdUnitPath = (userHome: string, env: Env = {}) => path.join(env.XDG_CONFIG_HOME?.trim() || path.join(userHome, ".config"), "systemd", "user", SYSTEMD_UNIT);

export type System = (bin: string, args: string[]) => Promise<ExecResult>;
export type ServiceManager = {
  kind: "launchd" | "systemd";
  file: string;
  /** Autostart is enabled = the service file exists. */
  installed(): boolean;
  /** Writes the service file, registers it and starts the daemon. */
  install(spec: ServiceSpec): Promise<void>;
  /** Stops the daemon and removes the service. */
  uninstall(): Promise<void>;
  start(): Promise<void>;
  /** Stops the daemon until the next `start` or login; resolves when it is gone. */
  stop(): Promise<void>;
  hint?: string;
};

function writeServiceFile(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o644 });
}

export function serviceManager({ platform, userHome, uid, env, system }: { platform: NodeJS.Platform; userHome: string; uid: number; env: Env; system: System }): ServiceManager | null {
  const must = async (bin: string, args: string[]) => {
    const { code, stderr, stdout } = await system(bin, args).catch(() => { throw new CliError(`Could not run ${bin}: autostart needs ${bin === "launchctl" ? "launchd" : "systemd user services"} on this machine`); });
    if (code !== 0) throw new CliError(`${bin} ${args.join(" ")} failed: ${(stderr || stdout).trim().split("\n")[0] || `exit ${code}`}`);
  };
  const quiet = (bin: string, args: string[]) => system(bin, args).then((r) => r.code === 0, () => false);

  if (platform === "darwin") {
    const file = launchdPlistPath(userHome);
    const domain = `gui/${uid}`;
    const service = `${domain}/${LAUNCHD_LABEL}`;
    const loaded = () => quiet("launchctl", ["print", service]);
    const stop = async () => {
      if (!(await loaded())) return;
      // `bootout` unloads the job (KeepAlive would restart a daemon that is merely killed); it can return before the job is gone.
      await quiet("launchctl", ["bootout", service]);
      for (let i = 0; i < (STOP_TIMEOUT_S + 10) * 4 && (await loaded()); i++) await new Promise((resolve) => setTimeout(resolve, 250));
    };
    return {
      kind: "launchd",
      file,
      installed: () => existsSync(file),
      install: async (spec) => { await stop(); writeServiceFile(file, launchdPlist(spec)); await must("launchctl", ["bootstrap", domain, file]); },
      uninstall: async () => { await stop(); rmSync(file, { force: true }); },
      start: async () => must("launchctl", (await loaded()) ? ["kickstart", service] : ["bootstrap", domain, file]),
      stop,
    };
  }
  if (platform === "linux") {
    const file = systemdUnitPath(userHome, env);
    const systemctl = (...args: string[]) => ["--user", ...args];
    return {
      kind: "systemd",
      file,
      installed: () => existsSync(file),
      install: async (spec) => {
        writeServiceFile(file, systemdUnit(spec));
        await must("systemctl", systemctl("daemon-reload"));
        await must("systemctl", systemctl("enable", "--now", SYSTEMD_UNIT));
      },
      uninstall: async () => {
        await quiet("systemctl", systemctl("disable", "--now", SYSTEMD_UNIT));
        rmSync(file, { force: true });
        await quiet("systemctl", systemctl("daemon-reload"));
      },
      start: () => must("systemctl", systemctl("start", SYSTEMD_UNIT)),
      stop: async () => { await quiet("systemctl", systemctl("stop", SYSTEMD_UNIT)); },
      hint: 'It runs while you are logged in. To keep it running after you log out (and start it at boot): loginctl enable-linger "$USER"',
    };
  }
  return null;
}
