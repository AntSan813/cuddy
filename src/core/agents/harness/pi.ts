/**
 * pi as a harness: started, identified, given the cuddy tools, and resumed
 * by id. No transcript reader yet, no tested blocked shapes (hc's message
 * shows verbatim), and no status reported to hc, so hc names no app for it:
 * a session is known by its program, `pi` (a node script, run by node).
 *
 * From `pi --help` and its docs (0.85.1):
 * - pi has no permission prompts at all, so trust ask and auto start it
 *   the same way: nothing asks.
 * - `--approve` trusts the workspace's own pi files for this run, so a
 *   start doesn't stop to ask about them, with nothing written to ~/.pi.
 * - pi has no MCP support and no hooks of its own. An extension registers
 *   tools (`pi.registerTool`) and hears `session_start`, where
 *   `ctx.sessionManager.getSessionId()` names the session.
 * - `-e <file>` loads an extension for this run, whatever the project's
 *   trust (docs/security.md: before trust, pi loads "CLI -e extensions").
 *   So `wire` writes cuddy's into the workspace's `.cuddy/`, nothing under
 *   `.pi/` or ~/.pi, and `sessionArgv` passes it.
 * - `--session <id>` resumes; the opening line follows `--`.
 *
 * The extension imports nothing, so it loads wherever pi resolves it from.
 * Each tool is the MCP server's own (name, description, input schema), and
 * each call runs `cuddy __tool-call`, whose answer is `cuddy mcp`'s.
 * pi's `exec` takes no environment and no stdin: the calls pin cuddy's home
 * through env(1), and the identity hook gets its payload through `sh -c`.
 */
import { existsSync } from "fs";
import type { Harness, WorkspaceInfo } from "../harness";
import { identityHookArgs } from "../hooks";
import { checkAvailable } from "./probe";
import { hookCommand, launchEnv, launchLine, pinnedCuddyArgv, runtimeFile, wiredPath, writeFileInto, writeRuntimeFile, type Wiring } from "./shared";

/** The extension's file, in the workspace's `.cuddy/`. */
export const PI_EXTENSION_FILE = "pi-cuddy.ts";

/** How long the identity hook may take: bun starting cuddy, and hc asked on a switch. */
const PI_HOOK_TIMEOUT_MS = 15_000;

/** `task_list` → `Task list`: the name pi shows on a tool call's row. */
export function toolLabel(name: string): string {
  const words = name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The extension pi loads for a session in `ws`. */
export async function piExtensionSource(ws: Pick<WorkspaceInfo, "root">): Promise<string> {
  // Loaded here, not at the top: mcp/tools imports the verb table, which imports the launch code and so the
  // harness registry that imports this file. Read at load, that cycle would leave the registry half-built.
  const { serverFor } = await import("../../../mcp/tools");
  const tools = serverFor(ws.root, {}).tools.map((t) => ({ name: t.name, label: toolLabel(t.name), description: t.description, parameters: t.inputSchema }));
  return `// Written by cuddy: every start in this workspace writes it again.
// cuddy's agent tools and its identity hook, for the pi session started
// with \`pi -e\` on this file. Each tool call runs \`cuddy __tool-call\`, which
// answers as \`cuddy mcp\` does; session_start tells cuddy pi's session id.
const WORKSPACE = ${JSON.stringify(ws.root)};
const TOOL_CALL = ${JSON.stringify(pinnedCuddyArgv(["__tool-call", ws.root]))};
const HOOK = ${JSON.stringify(hookCommand(identityHookArgs("pi")))};
const HOOK_TIMEOUT_MS = ${PI_HOOK_TIMEOUT_MS};
const TOOLS = ${JSON.stringify(tools, null, 2)};

/** cuddy __tool-call's one line, { result, isError }; undefined when it gave none. */
function answerOf(stdout) {
  try {
    const answer = JSON.parse(String(stdout).trim().split("\\n").pop() ?? "");
    return answer && typeof answer === "object" && "result" in answer ? answer : undefined;
  } catch {
    return undefined;
  }
}

export default function (pi) {
  for (const tool of TOOLS) {
    pi.registerTool({
      ...tool,
      async execute(_toolCallId, params, signal) {
        const run = await pi.exec(TOOL_CALL[0], [...TOOL_CALL.slice(1), tool.name, JSON.stringify(params ?? {})], { cwd: WORKSPACE, signal });
        const answer = answerOf(run.stdout);
        if (!answer) {
          const detail = String(run.stderr ?? "").trim().slice(-500);
          throw new Error(tool.name + ": cuddy gave no answer (" + (run.killed ? "stopped" : "exit " + run.code) + ")" + (detail ? ": " + detail : ""));
        }
        const text = JSON.stringify(answer.result);
        // pi marks a tool result as an error only when execute throws.
        if (answer.isError) throw new Error(text);
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }
  pi.on("session_start", async (event, ctx) => {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      if (typeof id !== "string" || id === "") return;
      const payload = JSON.stringify({ session_id: id, source: event?.reason ?? "startup" });
      await pi.exec("sh", ["-c", 'printf "%s" "$1" | ' + HOOK, "cuddy-hook", payload], { cwd: WORKSPACE, timeout: HOOK_TIMEOUT_MS });
    } catch {
      // Fails open, as every cuddy hook does: a session cuddy can't name is still a session.
    }
  });
}
`;
}

export const piHarness: Harness = {
  id: "pi",
  binary: "pi",
  apps: [],
  can: { identity: true, tools: true, resume: true, remoteChat: false, usage: false },
  available: (machine) => checkAvailable({ binary: "pi" }, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "pi",
        "--approve",
        "-e",
        wiredPath(o.workspace, PI_EXTENSION_FILE),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--thinking", o.effort] : []),
        ...(o.resume ? ["--session", o.resume.sessionId] : []),
        ...(line ? ["--", line] : []),
      ],
      // Its provider's API key stays: pi has no login of its own to fall back on.
      ...launchEnv(o),
    };
  },
  async wire(ws) {
    const into: Wiring = { wrote: [], skipped: [] };
    const source = await piExtensionSource(ws);
    writeFileInto(ws, wiredPath(ws, PI_EXTENSION_FILE), () => ({ text: source }), into);
    return into;
  },
  // Outside a workspace: the same extension, for this folder, kept under ~/.cuddy/runtime and loaded with -e.
  // Never pass --approve here: explicit -e extensions load before project trust is resolved, so omitting
  // --approve keeps pi's normal trust checks intact for arbitrary local folders.
  async runlessArgv(folder) {
    const file = runtimeFile("pi", folder, ".ts");
    writeRuntimeFile(file, await piExtensionSource({ root: folder }));
    return { argv: ["pi", "-e", file], wrote: [file] };
  },
  wiredTools(ws) {
    const file = wiredPath(ws, PI_EXTENSION_FILE);
    return existsSync(file) ? { kind: "extension", file } : null;
  },
  transcripts: () => null,
};
