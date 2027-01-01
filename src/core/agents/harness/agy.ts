/**
 * Antigravity (agy) as a harness: started, identified, given the cuddy
 * tools, and resumed by id. hc reports it as "antigravity" (hc ls on
 * win-desk, 2026-11-24). It keeps no transcript cuddy reads, and its blocked
 * shapes are untested, so hc's message shows verbatim.
 *
 * From `agy --help` (1.5.16, unchanged in 1.5.31):
 * - trust auto is `--dangerously-skip-permissions`;
 * - the opening line is `--prompt-interactive <line>`, which runs it and
 *   stays in the session (a bare prompt would be print mode's);
 * - `--conversation <id>` resumes.
 *
 * agy takes no MCP or hooks flag, but it loads any workspace plugin it
 * finds: a `.agents/plugins/<name>/` holding a `plugin.json`, whose
 * `mcp_config.json` servers start with the session and whose `hooks.json`
 * hooks run in it (checked against agy 1.5.30). So
 * `wire` writes cuddy's plugin inside the workspace folder, and nothing
 * under ~/.gemini:
 * - `mcp_config.json`: the cuddy MCP server, the same entry Claude's
 *   `.cuddy/mcp.json` has;
 * - `hooks.json`: the identity hook as its SessionStart. A non-tool event
 *   takes its handlers as a flat list: agy 1.5.31's `plugin validate`
 *   refuses a SessionStart entry wrapped in `{"hooks": [...]}` as a whole
 *   file the loader skips. agy hands it protojson on stdin, its session id
 *   as `conversationId` (hooks.ts reads it), and parses its stdout, which
 *   the hook answers with `{}`;
 * - `.gitignore`: `*`, so a plugin written into a lone worktree (or the
 *   project checkout the orchestrator runs in) leaves `git status` clean
 *   without touching the repository's shared `info/exclude`, which lives
 *   outside the workspace folder.
 *
 * Its workspace trust (`trustedWorkspaces` in its settings) isn't seeded:
 * a new workspace may open on agy's trust question. Its login is checked
 * by its OAuth token file, never read. Its fuel is what `agy usage --json`
 * reports (usage.ts agyUsage).
 */
import { existsSync } from "fs";
import { dirname, join, resolve } from "path";
import type { Harness, WorkspaceInfo } from "../harness";
import { identityHookArgs } from "../hooks";
import { agyUsage } from "../usage";
import { checkAvailable, type ProbeSpec } from "./probe";
import { hookCommand, launchEnv, launchLine, MCP_SERVER_NAME, mergeJsonInto, mergeMcpConfig, readWiredJson, wiredMcpServer, writeFileInto, type Wiring } from "./shared";

/** cuddy's plugin folder in a workspace: agy's own place for one, named after cuddy's MCP server. */
export const AGY_PLUGIN_DIR = join(".agents", "plugins", MCP_SERVER_NAME);

/** Its login is a file on Linux, beside its other state (existence only: its contents are a credential). */
export const AGY_PROBE: ProbeSpec = { binary: "agy", login: { files: [".gemini/antigravity-cli/antigravity-oauth-token"], on: ["Linux"] } };

/** How long agy gives the identity hook, in seconds (its default is 30): bun starting cuddy, and hc asked on a switch. */
const HOOK_TIMEOUT_SECONDS = 10;

/** The plugin's `hooks.json` entry: cuddy's identity hook as agy's SessionStart, a flat list of handlers. */
export function agyHooks(): Record<string, unknown> {
  return {
    [MCP_SERVER_NAME]: {
      SessionStart: [{ type: "command", command: hookCommand(identityHookArgs("agy")), timeout: HOOK_TIMEOUT_SECONDS }],
    },
  };
}

const pluginFileIn = (dir: string, name: string): string => join(dir, AGY_PLUGIN_DIR, name);
const pluginFile = (ws: Pick<WorkspaceInfo, "root">, name: string): string => pluginFileIn(ws.root, name);

/**
 * Write cuddy's agy plugin under `pluginRoot` (always confined inside `ws.root`),
 * pointing `cuddy mcp` at `ws.root`. Used both by `agyHarness.wire(ws)` and by
 * `runlessLaunch` when launching agy inside a nested `<workspace>/<repo>/.git`
 * worktree where agy's plugin discovery stops at the repo boundary.
 */
export function wireAgyPluginAt(ws: WorkspaceInfo, pluginRoot: string, into: Wiring = { wrote: [], skipped: [] }): Wiring {
  mergeJsonInto(ws, pluginFileIn(pluginRoot, "plugin.json"), (cur) => ({ ...cur, name: MCP_SERVER_NAME }), into);
  mergeJsonInto(ws, pluginFileIn(pluginRoot, "mcp_config.json"), (cur) => mergeMcpConfig(cur, ws), into);
  mergeJsonInto(ws, pluginFileIn(pluginRoot, "hooks.json"), mergeAgyHooks, into);
  writeFileInto(ws, pluginFileIn(pluginRoot, ".gitignore"), () => ({ text: "*\n" }), into);
  return into;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const asObject = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});

/** A hook handler cuddy wrote: its identity hook. */
const isIdentityHook = (h: unknown): boolean => / agent hook session-start /.test(String((h as { command?: unknown } | null)?.command ?? ""));

/**
 * cuddy's hooks.json: everyone else's entries kept, and cuddy's own entry its
 * identity hook, written once, beside every other handler found under it.
 */
function mergeAgyHooks(cur: Record<string, unknown> | null): Record<string, unknown> {
  const { [MCP_SERVER_NAME]: entry, ...others } = asObject(cur);
  const ours = agyHooks()[MCP_SERVER_NAME] as Record<string, unknown[]>;
  const added = asObject(entry);
  const events = [...new Set([...Object.keys(added), ...Object.keys(ours)])];
  const merged = events
    .map((ev) => [ev, [...(Array.isArray(added[ev]) ? (added[ev] as unknown[]) : []).filter((h) => !isIdentityHook(h)), ...(ours[ev] ?? [])]] as const)
    .filter(([, handlers]) => handlers.length > 0);
  return { ...others, [MCP_SERVER_NAME]: Object.fromEntries(merged) };
}

/**
 * Innermost git repository root between `folder` and `workspaceRoot` (inclusive
 * of `folder`, strictly below `workspaceRoot`), or null when `folder` does not
 * cross a `.git` boundary inside the workspace.
 */
export function nestedGitRootInWorkspace(workspaceRoot: string, folder: string): string | null {
  const wsAbs = resolve(workspaceRoot);
  let cur = resolve(folder);
  while (cur !== wsAbs) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

export const agyHarness: Harness = {
  id: "agy",
  binary: "agy",
  apps: ["antigravity"],
  can: { identity: true, tools: true, resume: true, remoteChat: false, usage: true },
  available: (machine) => checkAvailable(AGY_PROBE, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "agy",
        ...(o.trust === "auto" ? ["--dangerously-skip-permissions"] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.resume ? ["--conversation", o.resume.sessionId] : []),
        ...(line ? ["--prompt-interactive", line] : []),
      ],
      ...launchEnv(o),
    };
  },
  async wire(ws) {
    return wireAgyPluginAt(ws, ws.root);
  },
  wiredTools(ws) {
    // Without its manifest agy doesn't load the plugin at all, so its servers count only beside one naming it.
    const manifest = pluginFile(ws, "plugin.json");
    const { name } = readWiredJson(manifest);
    if (name !== MCP_SERVER_NAME) throw new Error(`${manifest} names the plugin ${JSON.stringify(name)}, not ${MCP_SERVER_NAME}`);
    const server = wiredMcpServer(pluginFile(ws, "mcp_config.json"));
    return server && { kind: "mcp", ...server };
  },
  transcripts: () => null,
  usage: () => agyUsage(),
};
