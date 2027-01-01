/**
 * The cuddy user service: a systemd user unit on Linux
 * (templates/systemd/cuddy.service) or a launchd LaunchAgent plist on macOS
 * (~/Library/LaunchAgents/com.cuddy.serve.plist) that runs `cuddy serve`.
 * The unit commands (`cuddy watch|serve install|uninstall|status`) write,
 * remove and read files and print systemctl / launchctl lines rather than
 * running them directly; `install.sh` and `cuddy upgrade` manage the service
 * only when it owns that install.
 *
 * Everything lives under cuddy's home (CUDDY_HOME, else HOME), so a scratch
 * home gets its own service file that systemd / launchd never sees.
 */
import { existsSync, lstatSync, readFileSync } from "fs";
import { userInfo } from "os";
import { dirname, join, resolve } from "path";
import { dataDirOf, homeDir } from "../core/paths";
import { CuddyError } from "../ui";

export const UNIT_NAME = "cuddy.service";
export const LAUNCH_AGENT_LABEL = "com.cuddy.serve";
export const LAUNCH_AGENT_PLIST = `${LAUNCH_AGENT_LABEL}.plist`;


const TEMPLATE = resolve(import.meta.dir, "../../templates/systemd", UNIT_NAME);
const REPO_ROOT = resolve(import.meta.dir, "../..");
/** This checkout's launcher. */
const BIN = join(REPO_ROOT, "bin", "cuddy");
const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"];
const DARWIN_SYSTEM_PATH = ["/opt/homebrew/bin", ...SYSTEM_PATH];

/** What systemctl lines to run on Linux; printed, never run. */
export const ENABLE_LINE = "systemctl --user daemon-reload && systemctl --user enable --now cuddy";
export const DISABLE_LINE = "systemctl --user disable --now cuddy";
export const RESTART_LINE = "systemctl --user daemon-reload && systemctl --user restart cuddy";

/** What launchctl lines to run on macOS; printed, never run. */
export const LAUNCH_AGENT_ENABLE_LINE = `launchctl enable gui/$(id -u)/${LAUNCH_AGENT_LABEL}`;
export const LAUNCH_AGENT_KICKSTART_LINE = `launchctl kickstart -k gui/$(id -u)/${LAUNCH_AGENT_LABEL}`;
export const LAUNCH_AGENT_BOOTOUT_LINE = `launchctl bootout gui/$(id -u)/${LAUNCH_AGENT_LABEL}`;
export const LAUNCH_AGENT_STATUS_LINE = `launchctl print gui/$(id -u)/${LAUNCH_AGENT_LABEL}`;

export function shellArg(value: string): string {
  return /[^A-Za-z0-9_./:-]/.test(value) ? `'${value.replace(/'/g, `'\\''`)}'` : value;
}

export function launchAgentBootstrapLine(plistPath = launchAgentPath()): string {
  return `launchctl bootstrap gui/$(id -u) ${shellArg(plistPath)}`;
}

/** Reload an updated LaunchAgent plist from disk (kickstart alone reuses the previously loaded definition). */
export function launchAgentReloadLine(plistPath = launchAgentPath()): string {
  return `${LAUNCH_AGENT_BOOTOUT_LINE} 2>/dev/null; sleep 1; ${LAUNCH_AGENT_ENABLE_LINE} && ${launchAgentBootstrapLine(plistPath)}`;
}

function userUnitDir(home = homeDir()): string {
  return join(home, ".config", "systemd", "user");
}

function launchAgentsDir(home = homeDir()): string {
  return join(home, "Library", "LaunchAgents");
}

export function launchAgentPath(home = homeDir()): string {
  return join(launchAgentsDir(home), LAUNCH_AGENT_PLIST);
}

export function launchAgentLogPath(home = homeDir()): string {
  return join(dataDirOf(home), "logs", "serve.log");
}

export function unitPath(home = homeDir(), platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? launchAgentPath(home) : join(userUnitDir(home), UNIT_NAME);
}

/** Where `systemctl --user enable` puts its link: the file that says the unit starts at login. */
export function enabledLink(home = homeDir()): string {
  return join(userUnitDir(home), "default.target.wants", UNIT_NAME);
}

export interface UnitValues {
  /** This cuddy's own launcher. */
  cuddy: string;
  /** bun's folder, hc's, then the system's. */
  path: string;
  /** cuddy's home: where the watcher finds the ledger. */
  home: string;
}

/** The values for this cuddy, from where it runs now, and whether hc was on the PATH to put in. */
export function unitValues(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
): { values: UnitValues; hcFound: boolean } {
  const hc = Bun.which("hc", { PATH: process.env.PATH ?? "" });
  const tmux = platform === "darwin" ? Bun.which("tmux", { PATH: process.env.PATH ?? "" }) : null;
  const sysPath = platform === "darwin" ? DARWIN_SYSTEM_PATH : SYSTEM_PATH;
  const dirs = [
    dirname(process.execPath),
    ...(hc ? [dirname(hc)] : []),
    ...(tmux ? [dirname(tmux)] : []),
    ...sysPath,
  ];
  return {
    values: { cuddy: BIN, path: [...new Set(dirs)].join(":"), home },
    hcFound: hc !== null,
  };
}

// Inside a quoted unit-file word these would be escapes, specifiers or variables; no real path has them.
const UNQUOTABLE = /["\\$%\n\r\t]/;

/** The template with each {{name}} filled. Refuses a value systemd would read as something else. */
export function renderUnit(template: string, values: UnitValues): string {
  for (const [name, value] of Object.entries(values)) {
    if (UNQUOTABLE.test(value)) {
      throw new CuddyError(`Can't write ${name} "${value}" into a systemd unit: it holds a quote, backslash, $, % or a line break.`, "UNIT_UNQUOTABLE");
    }
  }
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    if (!(name in values)) throw new CuddyError(`The unit template asks for {{${name}}}, which cuddy doesn't fill.`, "UNIT_TEMPLATE");
    return values[name as keyof UnitValues];
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Pure XML plist renderer for macOS launchd (`~/Library/LaunchAgents/com.cuddy.serve.plist`). */
export function renderLaunchAgent(values: UnitValues): string {
  const logPath = launchAgentLogPath(values.home);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    <string>${escapeXml(values.cuddy)}</string>`,
    `    <string>serve</string>`,
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>PATH</key>`,
    `    <string>${escapeXml(values.path)}</string>`,
    `    <key>CUDDY_HOME</key>`,
    `    <string>${escapeXml(values.home)}</string>`,
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <dict>`,
    `    <key>SuccessfulExit</key>`,
    `    <false/>`,
    `  </dict>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXml(logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXml(logPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

export function unitTemplate(): string {
  return readFileSync(TEMPLATE, "utf8");
}

export interface UnitState {
  path: string;
  installed: boolean;
  /** Whether the file is what install would write now. */
  current: boolean;
  /** Whether the platform starts the service at login (systemd wants link, or LaunchAgent RunAtLoad). */
  enabled: boolean;
}

export function unitState(
  expected: string,
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
): UnitState {
  if (platform === "darwin") {
    const path = launchAgentPath(home);
    const installed = existsSync(path);
    const existing = installed ? readFileSync(path, "utf8") : "";
    const enabled = installed && /<key>RunAtLoad<\/key>\s*<true\s*\/>/.test(existing);
    return { path, installed, current: installed && existing === expected, enabled };
  }
  const path = unitPath(home, platform);
  const installed = existsSync(path);
  let enabled = true;
  try {
    // lstat: the link counts even when it points nowhere, as it does to systemctl.
    lstatSync(enabledLink(home));
  } catch {
    enabled = false;
  }
  return { path, installed, current: installed && readFileSync(path, "utf8") === expected, enabled };
}

/** Whether systemd keeps this user's services running while they're logged out, or null when this machine can't say. */
export function lingers(user = userInfo().username, platform: NodeJS.Platform = process.platform): boolean | null {
  if (platform === "darwin") return null;
  if (!existsSync("/var/lib/systemd")) return null;
  return existsSync(join("/var/lib/systemd/linger", user));
}
