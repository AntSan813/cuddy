/**
 * `cuddy mcp <workspace folder>`: the agent tools' server over
 * stdio, as a harness starts it from the MCP config `wire` writes
 * (harness/shared.ts mcpServer). stdout carries the protocol and nothing
 * else: anything else cuddy would print goes to stderr, which the client
 * may show or drop.
 */
import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { serveLines } from "../mcp/stdio";
import { serverFor } from "../mcp/tools";
import { CuddyError } from "../ui";

const USAGE =
  "Usage: cuddy mcp [workspace folder]\n\nThe cuddy agent tools' MCP server, over stdio. Defaults to the current directory when no folder is given.";

export async function run(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.error(USAGE);
    return;
  }
  const [folder, ...extra] = args;
  if (extra.length > 0) throw new CuddyError(USAGE, "USAGE");
  const wsDir = resolve(folder ?? process.cwd());
  if (!existsSync(wsDir) || !statSync(wsDir).isDirectory()) throw new CuddyError(`${wsDir} isn't a folder.`, "USAGE");
  console.log = console.error;
  await serveLines(Bun.stdin.stream(), (line) => void process.stdout.write(line), serverFor(wsDir));
}
