/**
 * Claude Code as a harness: started, identified, given the cuddy tools,
 * with a chat link (Remote Control) and fuel.
 *
 * Its blocked shapes are checked against the real hc 0.1.21 and claude
 * 2.1.331:
 *
 *   kind permission   approve Bash: touch probe-file.txt
 *   kind question     answer: Swap or replace? (Swap · Replace)
 *
 * Its command line, from `claude --help` (2.1.332) and the Claude Code
 * docs (settings, permissions, permission-modes, hooks; read 2026-11-25):
 * - `--settings <file>` layers a file over his own settings, its lists and
 *   hooks merged with theirs; `--mcp-config <file>` adds MCP servers, and
 *   they need no approval. So `wire` writes both into the workspace's
 *   `.cuddy/`, and nothing of his is replaced.
 * - Trust auto is `--permission-mode bypassPermissions`. Its first-run
 *   dialog would hold an unattended start; `skipDangerousModePermissionPrompt`
 *   skips it, and is honoured from a --settings file.
 * - `--mcp-config` takes several values, so the opening line follows `--`
 *   and can't be read as another config.
 *
 * Not handled: Claude's workspace trust dialog, for a folder it hasn't been
 * told to trust. The only way to pre-accept it is an entry in
 * ~/.claude.json, which cuddy doesn't write.
 */
import { claudeReader } from "../../transcripts/readers/claude";
import type { BlockedView, Harness } from "../harness";
import { identityHookArgs } from "../hooks";
import type { BlockedKind } from "../terminal";
import { claudeUsage } from "../usage";
import { checkAvailable, type ProbeSpec } from "./probe";
import { hookCommand, launchEnv, launchLine, MCP_SERVER_NAME, mergeJsonInto, mergeMcpConfig, runtimeFile, wiredMcpServer, wiredPath, writeRuntimeFile, type Wiring } from "./shared";

// The tool is one word (Bash, Edit, mcp__cuddy__ticket_view); what follows it is everything after ": ".
const PERMISSION = /^approve ([^\s:]+): (.+)$/s;
// The options are the last parenthesised group, " · " between them.
const QUESTION = /^answer: (.+) \(([^()]+)\)$/s;
const OPTION_SEPARATOR = " · ";

/** Claude's blocked message as a view, or null for any message not exactly in one of its two shapes. */
export function describeClaudeBlocked(kind: BlockedKind | null, message: string): BlockedView | null {
  if (kind === "permission") {
    const m = PERMISSION.exec(message);
    if (!m) return null;
    const [, tool, text] = m;
    return tool === "Bash" ? { says: "wants-to-run", tool, text } : { says: "wants-to-use", tool, text };
  }
  if (kind === "question") {
    const m = QUESTION.exec(message);
    if (!m) return null;
    const [, text, choices] = m;
    const options = choices.split(OPTION_SEPARATOR);
    // One choice, or an empty one, isn't the shape: the parentheses may belong to the question.
    if (options.length < 2 || options.some((o) => o.trim() === "")) return null;
    return { says: "asks", text, options };
  }
  return null;
}

/** The files `wire` writes, in the workspace's .cuddy/. */
export const CLAUDE_SETTINGS_FILE = "claude-settings.json";
export const MCP_CONFIG_FILE = "mcp.json";

/** Its login is a file on Linux; on macOS it is in the Keychain, where no file says. */
export const CLAUDE_PROBE: ProbeSpec = { binary: "claude", login: { files: [".claude/.credentials.json"], on: ["Linux"] } };

type HookEntry = { matcher?: string; hooks: { type: "command"; command: string }[] };

/** What cuddy puts in a workspace's Claude settings: the identity hook, its tools allowed, and bypass mode's dialog skipped. */
export function claudeSettings() {
  return {
    skipDangerousModePermissionPrompt: true,
    permissions: { allow: [`mcp__${MCP_SERVER_NAME}`] },
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: hookCommand(identityHookArgs("claude")) }] }],
    } as Record<string, HookEntry[]>,
  };
}

/** A hook command cuddy wrote: one that runs wire's `cuddy agent hook` kind. */
const CUDDY_HOOK = / agent hook session-start /;
const commandOf = (h: unknown): string => String((h as { command?: unknown } | null)?.command ?? "");
const isCuddyHook = (h: unknown) => CUDDY_HOOK.test(commandOf(h));

/**
 * An entry without cuddy's own commands: as it was when it holds none,
 * null when it held only cuddy's, and with only his left when he added
 * his own beside cuddy's.
 */
function withoutCuddyHooks(e: unknown): unknown {
  if (!e || typeof e !== "object" || !Array.isArray((e as HookEntry).hooks)) return e;
  const entry = e as HookEntry;
  if (!entry.hooks.some(isCuddyHook)) return e;
  const his = entry.hooks.filter((h) => !isCuddyHook(h));
  return his.length === 0 ? null : { ...entry, hooks: his };
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const union = (a: unknown, b: readonly string[]) => [...new Set([...(Array.isArray(a) ? a : []), ...b])];

/** A list with cuddy's items taken out by `strip`: undefined when they were all it held, so its key goes too. */
function withoutCuddys(list: unknown, strip: (items: unknown[]) => unknown[]): unknown {
  if (!Array.isArray(list)) return list;
  const his = strip(list);
  return his.length === 0 && list.length > 0 ? undefined : his;
}

const definedOnly = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * cuddy's settings merged into what the file holds: its own hook commands
 * taken out (a moved cuddy, or what it no longer writes; an event left empty
 * by that goes), everyone else's kept in their entries, then its own added
 * beside theirs.
 */
export function mergeClaudeSettings(current: Record<string, unknown> | null, ours: ReturnType<typeof claudeSettings>): Record<string, unknown> {
  const cur = current ?? {};
  const perms = asObject(cur.permissions);
  const his = Object.fromEntries(Object.entries(asObject(cur.hooks)).map(([event, entries]) => [event, withoutCuddys(entries, (l) => l.map(withoutCuddyHooks).filter((e) => e !== null))]));
  // Each event where it was: cuddy's own are added in its place, and only one emptied of cuddy's goes.
  const hooks = definedOnly({ ...his, ...Object.fromEntries(Object.entries(ours.hooks).map(([event, entries]) => [event, [...(Array.isArray(his[event]) ? his[event] : []), ...entries]])) });
  return {
    ...cur,
    skipDangerousModePermissionPrompt: ours.skipDangerousModePermissionPrompt,
    permissions: definedOnly({
      ...perms,
      allow: union(perms.allow, ours.permissions.allow),
    }),
    hooks,
  };
}

export const claudeHarness: Harness = {
  id: "claude",
  binary: "claude",
  apps: ["claude-code"],
  can: { identity: true, tools: true, resume: true, remoteChat: true, usage: true },
  available: (machine) => checkAvailable(CLAUDE_PROBE, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "claude",
        "--settings",
        wiredPath(o.workspace, CLAUDE_SETTINGS_FILE),
        "--mcp-config",
        wiredPath(o.workspace, MCP_CONFIG_FILE),
        ...(o.trust === "auto" ? ["--permission-mode", "bypassPermissions"] : []),
        ...(o.remoteName ? ["--remote-control", o.remoteName] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.resume ? ["--resume", o.resume.sessionId] : []),
        ...(line ? ["--", line] : []),
      ],
      // An API key in his environment would bill the API instead of his subscription.
      ...launchEnv(o, ["ANTHROPIC_API_KEY"]),
    };
  },
  async wire(ws) {
    const into: Wiring = { wrote: [], skipped: [] };
    mergeJsonInto(ws, wiredPath(ws, CLAUDE_SETTINGS_FILE), (cur) => mergeClaudeSettings(cur, claudeSettings()), into);
    mergeJsonInto(ws, wiredPath(ws, MCP_CONFIG_FILE), (cur) => mergeMcpConfig(cur, ws), into);
    return into;
  },
  // Outside a workspace: the same MCP config, kept under ~/.cuddy/runtime, and only --mcp-config (his own settings stand).
  async runlessArgv(folder) {
    const file = runtimeFile("mcp", folder, ".json");
    writeRuntimeFile(file, JSON.stringify(mergeMcpConfig(null, { root: folder }), null, 2) + "\n");
    return { argv: ["claude", "--mcp-config", file], wrote: [file] };
  },
  wiredTools(ws) {
    const server = wiredMcpServer(wiredPath(ws, MCP_CONFIG_FILE));
    return server && { kind: "mcp", ...server };
  },
  transcripts: () => claudeReader,
  usage: () => claudeUsage(),
  describeBlocked: describeClaudeBlocked,
};
