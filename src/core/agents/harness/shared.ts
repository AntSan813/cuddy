/**
 * What the four adapters share: the two launch lines, the
 * environment a fresh session must not inherit, how a session calls back
 * into cuddy, writing a file into a workspace without touching anything
 * outside it, and the runtime files a launch outside every workspace
 * keeps under ~/.cuddy instead.
 *
 * It imports nothing from ../harness, which imports the adapters: types
 * only, so the adapters can use these values without an import cycle.
 */
import { createHash, randomBytes } from "crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { CuddyError } from "../../../ui";
import { writeFileAtomically } from "../../atomic-file";
import { cuddyDir, homeDir } from "../../paths";
import { envAssignments, shellQuote } from "../../shell-line";
import type { SessionLaunch, SessionOptions, WorkspaceInfo } from "../harness";

/**
 * The only two things cuddy ever types into a session, and only as its
 * first message when it starts or resumes one.
 */
export const LAUNCH_LINES = {
  kickoff: "cuddy: follow your workspace instructions.",
  resume: "cuddy: carry on where you left off.",
} as const;

/** The line a launch opens with: none when it opens idle (--no-kickoff), the resume line for a resume. */
export function launchLine(o: Pick<SessionOptions, "kickoff" | "resume">): string | null {
  if (!o.kickoff) return null;
  return o.resume ? LAUNCH_LINES.resume : LAUNCH_LINES.kickoff;
}

/**
 * What every harness sets to tell its children they run inside it. A
 * session cuddy starts is nobody's child, even when `cuddy start` itself
 * ran inside a Claude or Codex chat, so each launch unsets all of them.
 * Antigravity's are
 * its conversation, its language server's address and token, and the tool
 * call that spawned the child: an agy inheriting them could attach to its
 * parent's server.
 */
export const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_PID",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_LS_VERSION",
  "ANTIGRAVITY_SOURCE_METADATA",
  "ANTIGRAVITY_TRAJECTORY_ID",
] as const;

/** The variable a session's hooks find their run by: cuddy hands each launch its own. */
export const LAUNCH_ID_VAR = "CUDDY_LAUNCH_ID";

/** The variable a per-project orchestrator carries, so cuddy knows which project it serves and that it only files tickets. */
export const ORCHESTRATOR_PROJECT_VAR = "CUDDY_ORCHESTRATOR_PROJECT";

/**
 * What every launch sets and unsets, with a harness's own extra unsets (API
 * keys it must not bill). A session outside a run has no launch id to set:
 * one naming no run would make its tools answer as nobody's, where none
 * lets them answer as the workspace's live run (ticket-filing.ts agentHere).
 * Every workspace launch also unsets CUDDY_ORCHESTRATOR_PROJECT so a workspace
 * agent never accidentally inherits an orchestrator identity.
 */
export function launchEnv(o: Pick<SessionOptions, "launchId">, unsetToo: readonly string[] = []): Pick<SessionLaunch, "env" | "unset"> {
  return o.launchId === null
    ? { env: {}, unset: [...PARENT_SESSION_VARS, LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR, ...unsetToo] }
    : { env: { [LAUNCH_ID_VAR]: o.launchId }, unset: [...PARENT_SESSION_VARS, ORCHESTRATOR_PROJECT_VAR, ...unsetToo] };
}

/** This cuddy's entry point, found from this file rather than from how the process was started. */
const SOURCE_ENTRY = join(import.meta.dir, "..", "..", "..", "index.ts");

/**
 * How a hook or an MCP config calls back into this cuddy, as argv: the bun
 * running now and this checkout's entry point. Never `cuddy` from PATH
 * while cuddy runs from source, since that may be another cuddy (a scratch
 * v2 beside the live v1), and never process.argv[1], which under `bun test`
 * is the test file. Only a build with no source (a compiled binary) falls
 * back to `cuddy` on PATH.
 */
export function cuddyArgv(): string[] {
  return existsSync(SOURCE_ENTRY) ? [process.execPath, "run", SOURCE_ENTRY] : ["cuddy"];
}

/** What keeps a hook or a tool on this cuddy's ledger, whatever HOME its session's terminal gives it (paths.ts homeDir says why). */
const homePin = (): Record<string, string> => ({ CUDDY_HOME: homeDir() });

/** The shell line a hook runs to reach this cuddy: `cuddy agent hook <args…>`, its home pinned. */
export function hookCommand(args: readonly string[]): string {
  return [envAssignments(homePin()), ...[...cuddyArgv(), "agent", "hook", ...args].map(shellQuote)].join(" ");
}

/** `cuddy <args…>` as an argv with its home pinned through env(1): for a caller that runs a command but passes it no environment (pi's exec). */
export function pinnedCuddyArgv(args: readonly string[]): string[] {
  return ["env", ...Object.entries(homePin()).map(([k, v]) => `${k}=${v}`), ...cuddyArgv(), ...args];
}

/** The cuddy tools' MCP server for a workspace: `cuddy mcp <workspace folder>` over stdio. */
export function mcpServer(ws: Pick<WorkspaceInfo, "root">): { command: string; args: string[]; env: Record<string, string> } {
  const [command, ...args] = cuddyArgv();
  return { command, args: [...args, "mcp", ws.root], env: homePin() };
}

/** The MCP server's name, and so the prefix of its tools in a harness's permission rules (`mcp__cuddy__…`). */
export const MCP_SERVER_NAME = "cuddy";

/**
 * The variables the cuddy tools read to know who calls (ticket-filing.ts
 * callerEnvOf): the session's launch id, and the terminal it runs in. A
 * harness that hands its MCP servers only some of its environment (Codex)
 * is told to pass these on.
 */
export const CALLER_ENV_VARS = [LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR, "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "TMUX", "TMUX_PANE"] as const;

/**
 * Where a launch outside every workspace keeps what its harness reads for
 * this process alone (runless.ts): `~/.cuddy/runtime/<kind>-<folder's
 * hash><ext>`, one per folder and kind, written again by each launch.
 * Never in the folder, nor in a harness's own config.
 */
export function runtimeFile(kind: string, folder: string, ext: string): string {
  return join(cuddyDir(), "runtime", `${kind}-${createHash("sha256").update(resolve(folder)).digest("hex").slice(0, 16)}${ext}`);
}

/** Write a runtime file whole, readable only by him (0o600, in a 0o700 folder): it names the folder he works in. */
export function writeRuntimeFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomically(file, text, { mode: 0o600 });
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** cuddy's MCP server added to an MCP config (`{"mcpServers": {...}}`, Claude's and agy's shape alike), the others kept. */
export function mergeMcpConfig(current: Record<string, unknown> | null, ws: Pick<WorkspaceInfo, "root">): Record<string, unknown> {
  const cur = current ?? {};
  return { ...cur, mcpServers: { ...asObject(cur.mcpServers), [MCP_SERVER_NAME]: mcpServer(ws) } };
}

/** A stdio MCP server as a config names it: its command, arguments and environment, each of the type a harness needs. */
export function stdioServerOf(raw: unknown, where: string): { command: string; args: string[]; env: Record<string, string> } {
  const s = asObject(raw);
  const env = asObject(s.env);
  if (typeof s.command !== "string" || s.command === "") throw new Error(`${where} has no command`);
  if (s.args !== undefined && !(Array.isArray(s.args) && s.args.every((a) => typeof a === "string"))) throw new Error(`${where}'s args aren't a list of words`);
  if (!Object.values(env).every((v) => typeof v === "string")) throw new Error(`${where}'s env isn't a map of strings`);
  return { command: s.command, args: (s.args as string[] | undefined) ?? [], env: env as Record<string, string> };
}

/**
 * cuddy's server in an MCP config file `wire` wrote, as the harness will
 * read it: null when the file names none. Throws, saying why, on a file
 * that isn't there or isn't the config's shape.
 */
export function wiredMcpServer(file: string): { command: string; args: string[]; env: Record<string, string> } | null {
  const server = asObject(readWiredJson(file).mcpServers)[MCP_SERVER_NAME];
  return server === undefined ? null : stdioServerOf(server, `${file}'s ${MCP_SERVER_NAME} server`);
}

/** A JSON object `wire` wrote, read back; throws, saying why, when it isn't there or isn't one. */
export function readWiredJson(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`${file} can't be read: ${(err as Error).message}`);
  }
  const parsed = jsonObjectOf(text);
  if (parsed === undefined) throw new Error(`${file} isn't a JSON object`);
  return parsed;
}

/**
 * Where `wire` keeps a harness's files for a workspace: cuddy's own state
 * folder in it (`<root>/.cuddy`, the same in every layout, and ignored by
 * git), never a harness's own folder in the workspace or in home.
 */
export function wiredPath(ws: Pick<WorkspaceInfo, "root">, name: string): string {
  return join(ws.root, ".cuddy", name);
}

/** Why a path can't be written as part of the workspace, or null when it can. */
function outsideWhy(root: string, file: string): string | null {
  const rel = relative(root, file);
  if (!isAbsolute(root) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "it is not inside the workspace folder";
  // Each folder below the root, and the file itself, must be what it says: a link could lead out of the workspace.
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const at = join(root, ...parts.slice(0, i));
    let st;
    try {
      st = lstatSync(at);
    } catch {
      return null; // Missing from here down: created below, inside the root.
    }
    if (st.isSymbolicLink()) return `${at} is a link, which could lead out of the workspace`;
    if (i < parts.length && !st.isDirectory()) return `${at} is not a folder`;
    if (i === parts.length && !st.isFile()) return `${at} is not a file`;
  }
  return null;
}

export interface Wiring {
  /** Files written now. */
  wrote: string[];
  /** Files left as they were, each with why: "<path>: <why>". */
  skipped: string[];
}

/**
 * Write a file into the workspace: `next` gets what the file holds (null
 * when there is none) and returns its new text, or why it is left as it is.
 * Written whole and renamed into place, and only when it changes. A path
 * that leads out of the workspace is skipped and left as found.
 */
export function writeFileInto(
  ws: Pick<WorkspaceInfo, "root" | "machine">,
  file: string,
  next: (before: string | null) => { text: string } | { leave: string },
  into: Wiring,
): void {
  if (ws.machine !== null) {
    throw new CuddyError(`Can't wire a workspace on ${ws.machine} yet: cuddy writes a workspace's agent settings only on this machine.`, "WIRE_REMOTE", {
      why: "Its hooks and tools call back into the cuddy on this machine, which a session on another machine can't reach.",
    });
  }
  const why = outsideWhy(ws.root, file);
  if (why) {
    into.skipped.push(`${file}: ${why}`);
    return;
  }
  let before: string | null = null;
  try {
    before = readFileSync(file, "utf8");
  } catch {
    // None yet.
  }
  const wanted = next(before);
  if ("leave" in wanted) {
    into.skipped.push(`${file}: ${wanted.leave}`);
    return;
  }
  const text = wanted.text;
  if (text === before) return;
  mkdirSync(dirname(file), { recursive: true });
  // Beside the file, so the rename stays in its folder; a name nobody could have planted a link at.
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNewFile(tmp, text);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  into.wrote.push(file);
}

/** `text` as a JSON object; undefined when it isn't one. */
function jsonObjectOf(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write a JSON file into the workspace, merged into what is there: `merge`
 * gets the file's current value (null when there is none) and returns the
 * new one, keeping everything it didn't put there itself. A file that isn't
 * a JSON object is left as found (writeFileInto has the rest).
 */
export function mergeJsonInto(
  ws: Pick<WorkspaceInfo, "root" | "machine">,
  file: string,
  merge: (current: Record<string, unknown> | null) => Record<string, unknown>,
  into: Wiring,
): void {
  writeFileInto(
    ws,
    file,
    (before) => {
      const current = before === null ? null : jsonObjectOf(before);
      if (current === undefined) return { leave: "it isn't a JSON object, so it is left as it is" };
      return { text: JSON.stringify(merge(current), null, 2) + "\n" };
    },
    into,
  );
}

/**
 * Write a file that must not exist yet: created exclusively and never
 * through a link (O_EXCL, O_NOFOLLOW), so whatever is already at `path`,
 * a link to somewhere outside the workspace included, is left alone and
 * the write throws.
 */
export function writeNewFile(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
