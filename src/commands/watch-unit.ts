import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { parseArgs } from "../core/args";
import { humanOut, withJsonErrors } from "../core/cli-json";
import { dataDirOf, homeDir } from "../core/paths";
import { readCursors, HOME_CURSOR } from "../daemon/supervisor";
import {
  DISABLE_LINE,
  ENABLE_LINE,
  LAUNCH_AGENT_BOOTOUT_LINE,
  LAUNCH_AGENT_ENABLE_LINE,
  LAUNCH_AGENT_STATUS_LINE,
  RESTART_LINE,
  shellArg,
  UNIT_NAME,
  launchAgentBootstrapLine,
  launchAgentLogPath,
  launchAgentReloadLine,
  lingers,
  renderLaunchAgent,
  renderUnit,
  unitState,
  unitTemplate,
  unitValues,
} from "../daemon/unit";
import { CuddyError, dim, icons, timeSince } from "../ui";

/**
 * `cuddy watch install|uninstall|status` (and `cuddy serve install|uninstall|status`):
 * manages the cuddy user service, which runs `cuddy serve` (systemd on Linux,
 * launchd LaunchAgent on macOS). These subcommands write, remove and read files
 * and print the systemctl / launchctl lines to run rather than invoking them
 * directly.
 */

export interface UnitCommandOptions {
  platform?: NodeJS.Platform;
  home?: string;
}

const usageOf = (sub: string, what: string) => `Usage: cuddy watch ${sub} [--json]
       cuddy serve ${sub} [--json]

  ${what}
  This command never runs systemctl or launchctl: it prints the line to run.`;

const INSTALL_USAGE = usageOf(
  "install",
  `Write the cuddy user service for this platform:
  - Linux (systemd): ~/.config/systemd/user/cuddy.service
  - macOS (launchd): ~/Library/LaunchAgents/com.cuddy.serve.plist
  It runs this cuddy's \`cuddy serve\` with bun's and Herdr's folders on its PATH.
  Run it again after moving cuddy or hc, to update the file.`,
);
const UNINSTALL_USAGE = usageOf(
  "uninstall",
  `Remove the cuddy user service file (Linux systemd unit or macOS launchd plist).
  On Linux it refuses while systemd has the unit enabled, since systemctl can't
  disable a unit whose file is gone. On macOS it removes the plist and prints
  the launchctl bootout line to unload a running agent.`,
);
const STATUS_USAGE = usageOf(
  "status",
  `Whether the cuddy user service (Linux systemd unit or macOS launchd plist) is
  installed, current and enabled, and when a watcher under this home last heard
  from Herdr.`,
);

function parse(args: string[], usage: string): boolean | null {
  const { flags } = parseArgs(args, { json: "boolean", help: { kind: "boolean", alias: "h" } }, usage, 0);
  if (flags.help) {
    console.log(usage);
    return null;
  }
  return flags.json === true;
}

const printJson = (value: Record<string, unknown>) => console.log(JSON.stringify({ ok: true, ...value }));

export async function install(args: string[], opts: UnitCommandOptions = {}): Promise<void> {
  const json = parse(args, INSTALL_USAGE);
  if (json === null) return;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homeDir();
  await withJsonErrors(json, () => {
    if (platform === "darwin") {
      const { values, hcFound } = unitValues(home, platform);
      const text = renderLaunchAgent(values);
      const before = unitState(text, home, platform);
      const change = before.current ? "unchanged" : before.installed ? "updated" : "written";
      const logPath = launchAgentLogPath(home);
      mkdirSync(dirname(logPath), { recursive: true });
      if (change !== "unchanged") {
        mkdirSync(dirname(before.path), { recursive: true });
        writeFileSync(before.path, text, { mode: 0o644 });
      }
      // launchd rejects plists that are group- or world-writable (e.g. 0664 under umask 0002).
      chmodSync(before.path, 0o644);
      const bootstrap = launchAgentBootstrapLine(before.path);
      const run = change === "updated" ? launchAgentReloadLine(before.path) : `${LAUNCH_AGENT_ENABLE_LINE} && ${bootstrap}`;
      if (json) printJson({ path: before.path, change, hcFound, run, lingers: null });
      const say = humanOut(json);
      const verb = { written: "Wrote", updated: "Updated", unchanged: "Already current:" }[change];
      say(`${icons.check} ${verb} ${before.path}`);
      say(dim(`  It runs ${values.cuddy} serve, for the data in ${values.home}.`));
      say(dim(`  Logs: ${logPath}`));
      if (!hcFound) say(`${icons.warn} Herdr's command hc isn't on this PATH, so the agent's PATH lacks it: the watcher will retry until Herdr answers.`);
      say("");
      say(change === "updated" ? "To reload the LaunchAgent with the updated plist, run:" : "To load and start it now (and at every login), run:");
      say(`  ${run}`);
      return;
    }

    const { values, hcFound } = unitValues(home, platform);
    const text = renderUnit(unitTemplate(), values);
    const before = unitState(text, home, platform);
    const change = before.current ? "unchanged" : before.installed ? "updated" : "written";
    if (change !== "unchanged") {
      mkdirSync(dirname(before.path), { recursive: true });
      writeFileSync(before.path, text);
    }
    const linger = lingers(undefined, platform);
    // An enabled unit is already running the old file: systemd needs telling, and enable --now wouldn't restart it.
    const run = before.enabled && change === "updated" ? RESTART_LINE : ENABLE_LINE;
    if (json) printJson({ path: before.path, change, hcFound, run, lingers: linger });
    const say = humanOut(json);
    const verb = { written: "Wrote", updated: "Updated", unchanged: "Already current:" }[change];
    say(`${icons.check} ${verb} ${before.path}`);
    say(dim(`  It runs ${values.cuddy} serve, for the data in ${values.home}.`));
    if (!hcFound) say(`${icons.warn} Herdr's command hc isn't on this PATH, so the unit's PATH lacks it: the watcher will retry until Herdr answers.`);
    say("");
    say(run === RESTART_LINE ? "systemd has the old file running. To run this one, run:" : "To start it now and at every login, run:");
    say(`  ${run}`);
    if (linger === false) say(dim(`To keep it running while you're logged out: loginctl enable-linger`));
  });
}

export async function uninstall(args: string[], opts: UnitCommandOptions = {}): Promise<void> {
  const json = parse(args, UNINSTALL_USAGE);
  if (json === null) return;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homeDir();
  await withJsonErrors(json, () => {
    if (platform === "darwin") {
      const state = unitState("", home, platform);
      if (state.installed) rmSync(state.path);
      const run = LAUNCH_AGENT_BOOTOUT_LINE;
      if (json) printJson({ path: state.path, removed: state.installed, run });
      const say = humanOut(json);
      say(
        state.installed
          ? `${icons.check} Removed ${state.path}`
          : `${icons.dot} ${state.path} ${dim("isn't there: nothing to remove")}`,
      );
      say(
        dim(
          state.installed
            ? `  If launchd is still running it, unload with: ${run}`
            : `  To verify launchd unloaded it: ${run}`,
        ),
      );
      return;
    }

    const state = unitState("", home, platform);
    if (state.enabled) {
      throw new CuddyError(`systemd has the ${UNIT_NAME} unit enabled.`, "UNIT_ENABLED", {
        hint: `Run ${DISABLE_LINE} first, then cuddy watch uninstall again.`,
      });
    }
    if (state.installed) rmSync(state.path);
    if (json) printJson({ path: state.path, removed: state.installed });
    const say = humanOut(json);
    say(state.installed ? `${icons.check} Removed ${state.path}` : `${icons.dot} ${state.path} ${dim("isn't there: nothing to remove")}`);
  });
}

export async function status(args: string[], opts: UnitCommandOptions = {}): Promise<void> {
  const json = parse(args, STATUS_USAGE);
  if (json === null) return;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homeDir();
  const cursorFile = join(dataDirOf(home), "cursors.json");
  await withJsonErrors(json, () => {
    if (platform === "darwin") {
      const unit = unitState(renderLaunchAgent(unitValues(home, platform).values), home, platform);
      const cursor = readCursors(cursorFile)[HOME_CURSOR] ?? null;
      if (json) printJson({ unit, cursor, statusCommand: LAUNCH_AGENT_STATUS_LINE });
      const say = humanOut(json);
      if (!unit.installed) say(`${icons.dot} The cuddy LaunchAgent isn't installed. ${dim("cuddy serve install writes it.")}`);
      else {
        say(`${icons.check} The cuddy LaunchAgent is at ${unit.path}`);
        say(unit.current ? dim("  It is what cuddy serve install writes now.") : `${icons.warn} It differs from what cuddy serve install writes now: run that to update it.`);
        say(unit.enabled ? dim("  launchd starts it at login (RunAtLoad).") : `${icons.dot} Load it with: ${launchAgentBootstrapLine(unit.path)}`);
      }
      say(
        cursor
          ? `${icons.dot} A watcher last heard from Herdr ${timeSince(cursor.at)} (seq ${cursor.seq}).`
          : `${icons.dot} No watcher has followed Herdr under this home yet.`,
      );
      say(dim(`  Whether launchd runs it now: ${LAUNCH_AGENT_STATUS_LINE}`));
      return;
    }

    const unit = unitState(renderUnit(unitTemplate(), unitValues(home, platform).values), home, platform);
    const cursor = readCursors(cursorFile)[HOME_CURSOR] ?? null;
    if (json) printJson({ unit, cursor });
    const say = humanOut(json);
    if (!unit.installed) say(`${icons.dot} The cuddy unit isn't installed. ${dim("cuddy watch install writes it.")}`);
    else {
      say(`${icons.check} The cuddy unit is at ${unit.path}`);
      say(unit.current ? dim("  It is what cuddy watch install writes now.") : `${icons.warn} It differs from what cuddy watch install writes now: run that to update it.`);
      say(unit.enabled ? dim("  systemd starts it at login.") : `${icons.dot} It isn't enabled: ${ENABLE_LINE}`);
    }
    say(
      cursor
        ? `${icons.dot} A watcher last heard from Herdr ${timeSince(cursor.at)} (seq ${cursor.seq}).`
        : `${icons.dot} No watcher has followed Herdr under this home yet.`,
    );
    say(dim("  Whether systemd runs it now: systemctl --user status cuddy"));
  });
}

export const CUDDY_UNIT_NAME = UNIT_NAME;

export interface LoadedUnitInfo {
  fragmentPath: string;
  dropInPaths: string[];
  execStartPath: string | null;
  execStartArgv: string | null;
  activeState: string;
  cuddyHome: string | null;
  environmentFiles: string[];
}

function unitOwnsBin(unitText: string, binPath: string): boolean {
  const execLines = unitText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("ExecStart="));
  return execLines.some(
    (line) => line === `ExecStart="${binPath}" serve` || line === `ExecStart=${binPath} serve`,
  );
}

/**
 * The variables an Environment= value sets, each word `K=V` or `"K=V …"`;
 * `into` gathers several, a later one winning, as systemd reads them.
 */
function envAssignments(envVal: string, into: Record<string, string> = {}): Record<string, string> {
  for (const m of envVal.matchAll(/"([^"]*)"|(\S+)/g)) {
    const word = m[1] ?? m[2]!;
    const eq = word.indexOf("=");
    if (eq > 0) into[word.slice(0, eq)] = word.slice(eq + 1);
  }
  return into;
}

/** The home a unit's Environment= pins: its CUDDY_HOME. */
const unitHomeOf = (env: Record<string, string>): string | null => env.CUDDY_HOME || null;

function extractCuddyHomeFromUnitFile(unitText: string): string | null {
  const env: Record<string, string> = {};
  for (const raw of unitText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("Environment=")) envAssignments(line.slice("Environment=".length), env);
  }
  return unitHomeOf(env);
}

/**
 * Parse `systemctl --user show -p FragmentPath,DropInPaths,ExecStart,ActiveState,Environment,EnvironmentFiles cuddy.service`.
 * Reads the real user systemd manager's loaded unit rather than trusting `$CUDDY_HOME`.
 */
export function parseSystemdShow(stdout: string): LoadedUnitInfo {
  let fragmentPath = "";
  let dropInPaths: string[] = [];
  let execStartPath: string | null = null;
  let execStartArgv: string | null = null;
  let activeState = "";
  const environment: Record<string, string> = {};
  let environmentFiles: string[] = [];

  for (const raw of stdout.split(/\r?\n/)) {
    const eq = raw.indexOf("=");
    if (eq === -1) continue;
    const key = raw.slice(0, eq).trim();
    const val = raw.slice(eq + 1).trim();
    if (key === "FragmentPath") {
      fragmentPath = val;
    } else if (key === "DropInPaths" && val) {
      dropInPaths = val.split(/\s+/).filter(Boolean);
    } else if (key === "ActiveState") {
      activeState = val;
    } else if (key === "ExecStart") {
      const pMatch = /\bpath=([^;]+?)\s*;/.exec(val);
      const aMatch = /\bargv\[\]=([^;]+?)\s*;/.exec(val);
      if (pMatch) execStartPath = pMatch[1].trim();
      if (aMatch) execStartArgv = aMatch[1].trim();
    } else if (key === "Environment" && val) {
      envAssignments(val, environment);
    } else if (key === "EnvironmentFiles" && val) {
      environmentFiles = val.split(/\s+/).filter(Boolean);
    }
  }

  let cuddyHome = unitHomeOf(environment);
  if (!cuddyHome && fragmentPath && existsSync(fragmentPath)) {
    try {
      cuddyHome = extractCuddyHomeFromUnitFile(readFileSync(fragmentPath, "utf8"));
    } catch {
      // Leave null if unreadable.
    }
  }

  return { fragmentPath, dropInPaths, execStartPath, execStartArgv, activeState, cuddyHome, environmentFiles };
}

/**
 * True when systemd drop-ins (either loaded or waiting on disk in `<unit>.d/*.conf`)
 * or `EnvironmentFile=` directives could override `ExecStart` or `CUDDY_HOME`.
 */
export function hasExternalUnitOverrides(info: LoadedUnitInfo): boolean {
  if (info.dropInPaths.length > 0 || info.environmentFiles.length > 0) return true;
  if (info.fragmentPath) {
    const dropInDir = `${info.fragmentPath}.d`;
    if (existsSync(dropInDir)) {
      try {
        if (readdirSync(dropInDir).some((f) => f.endsWith(".conf"))) return true;
      } catch {
        return true;
      }
    }
    try {
      const text = readFileSync(info.fragmentPath, "utf8");
      if (/^\s*EnvironmentFile=/m.test(text)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * True ONLY when systemd's actually loaded `cuddy.service` (both its live
 * `ExecStart` property and the exact `ExecStart=` line in its `FragmentPath`
 * file on disk) runs `binPath serve`.
 */
export function loadedUnitOwnsBin(info: LoadedUnitInfo, binPath: string): boolean {
  if (!info.fragmentPath || !existsSync(info.fragmentPath)) return false;
  if (info.execStartPath !== binPath || info.execStartArgv !== `${binPath} serve`) return false;
  try {
    return unitOwnsBin(readFileSync(info.fragmentPath, "utf8"), binPath);
  } catch {
    return false;
  }
}

/**
 * Refresh the loaded `FragmentPath` unit file on disk if its template changed,
 * preserving the unit's own `CUDDY_HOME` (falling back to the account's OS
 * `homedir()`, NEVER the upgrader process's `$CUDDY_HOME`). Only operates when
 * `loadedUnitOwnsBin` is true and there are no external overrides.
 */
export function refreshLoadedUnit(info: LoadedUnitInfo, binPath: string): boolean {
  if (!loadedUnitOwnsBin(info, binPath) || hasExternalUnitOverrides(info)) return false;
  try {
    const existing = readFileSync(info.fragmentPath, "utf8");
    const { values } = unitValues();
    const expected = renderUnit(unitTemplate(), {
      ...values,
      cuddy: binPath,
      home: info.cuddyHome ?? homedir(),
    });
    if (expected !== existing) {
      writeFileSync(info.fragmentPath, expected);
      return true;
    }
  } catch {
    // Leave existing unit file untouched if rendering fails.
  }
  return false;
}
