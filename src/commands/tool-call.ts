/**
 * `cuddy __tool-call <workspace folder> <tool> <json arguments>`: one call
 * of one agent tool, for a harness that runs cuddy's command per call
 * instead of starting its MCP server (pi's extension, harness/pi.ts). The
 * tools are the MCP server's own (`serverFor`), called the way its
 * tools/call calls them (protocol.ts callTool), so an answer here is the
 * answer `cuddy mcp` gives.
 *
 * stdout carries exactly one JSON line, `{ result, isError }`, and nothing
 * else: anything else cuddy would print goes to stderr, as for `cuddy mcp`.
 * A call it can't make (an unknown tool, arguments that aren't an object)
 * is an answer too, `isError: true`, so the caller always has one to show.
 */
import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { callTool, type ToolAnswer } from "../mcp/protocol";
import { serverFor } from "../mcp/tools";
import { CuddyError } from "../ui";

const USAGE =
  "Usage: cuddy __tool-call <workspace folder> <tool> <json arguments>\n\n" +
  "One call of a cuddy agent tool, its answer as one JSON line. A harness's extension runs it; you don't need to.";

/** The arguments as JSON says them; a refusal when they aren't JSON. */
function parsedArgs(json: string): { args: unknown } | { refused: string } {
  try {
    return { args: JSON.parse(json) };
  } catch {
    return { refused: "The tool's arguments aren't JSON." };
  }
}

const refusal = (message: string): ToolAnswer => ({ result: { ok: false, error: { code: "TOOL_CALL", message } }, isError: true });

/** The answer to one call of `tool` in `wsDir`, as `cuddy mcp` would give it. */
export async function toolCall(wsDir: string, tool: string, json: string, env: NodeJS.ProcessEnv = process.env): Promise<ToolAnswer> {
  const parsed = parsedArgs(json);
  if ("refused" in parsed) return refusal(parsed.refused);
  const called = await callTool(serverFor(wsDir, env), tool, parsed.args);
  return "answer" in called ? called.answer : refusal(called.error.message);
}

export async function run(args: string[]): Promise<void> {
  const [folder, tool, json = "{}", ...extra] = args;
  if (!folder || !tool || extra.length > 0) throw new CuddyError(USAGE, "USAGE");
  const wsDir = resolve(folder);
  if (!existsSync(wsDir) || !statSync(wsDir).isDirectory()) throw new CuddyError(`${wsDir} isn't a folder.`, "USAGE");
  console.log = console.error;
  process.stdout.write(`${JSON.stringify(await toolCall(wsDir, tool, json))}\n`);
}
