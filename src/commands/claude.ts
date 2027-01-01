import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { refuseAgentCli } from "../cli/verbs";
import { withJsonErrors } from "../core/cli-json";
import { findWorkspaceByBranch } from "../core/registry";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { lookupProject } from "../core/project-picker";
import { parseArgs } from "../core/args";
import { readMeta } from "../core/workspace";
import { getWorkspaceByDir } from "../core/workspaces";
import { getTicketById } from "../core/tickets";
import { claudeHarness } from "../core/agents/harness/claude";
import { runlessLaunch } from "../core/agents/runless";
import { bold, cyan, dim, info, log, CuddyError } from "../ui";

const USAGE = `Usage: cuddy claude [<branch> | -w <branch>] [--project <name>] [--no-prompt | --prompt "..."]

  Spawns Claude Code (interactive) inside the resolved workspace directory,
  wired as cuddy start wires it (its .cuddy/ settings and MCP config), so it
  has cuddy's tools; there is no run, so they answer as the workspace's
  live one. When the workspace is linked to a ticket, the initial prompt has Claude
  read it live with 'cuddy ticket view <slug>'. --no-prompt skips the
  auto-prompt entirely. --prompt "..." passes a custom first message.

  Branch resolution mirrors other cuddy commands: <branch> arg, then -w flag,
  then cwd-walk for .cuddy/workspace.json or cuddy.yaml. When several
  projects have a workspace on <branch>, --project says which.`;

export async function run(args: string[]): Promise<void> {
  await withJsonErrors(args.includes("--json"), () => refuseAgentCli("cuddy claude"));
  const { flags, positionals } = parseArgs(
    args,
    { ...WORKSPACE_FLAGS, prompt: "string", "no-prompt": "boolean" },
    USAGE,
  );
  const projectName = flags.project;
  if (projectName) lookupProject(projectName); // validate/throw

  const explicitWBranch = flags.w;
  const positionalBranch = positionals[0];

  const noPrompt = flags["no-prompt"] === true;
  const customPrompt = flags.prompt;

  if (noPrompt && customPrompt !== undefined) {
    throw new CuddyError("--no-prompt and --prompt are mutually exclusive", "USAGE");
  }

  // Resolve workspace
  let wsDir: string;
  if (positionalBranch || explicitWBranch) {
    const branch = positionalBranch ?? explicitWBranch!;
    const found = findWorkspaceByBranch(branch, projectName);
    if (!found) {
      throw new CuddyError(
        `No workspace registered for branch "${branch}"${projectName ? ` in project ${projectName}` : ""}.`,
        "WORKSPACE_NOT_FOUND",
        {
          hint:
            "Run 'cuddy workspace list' to see registered branches, or 'cuddy workspace " +
            `create ${branch}' to create one.`,
        },
      );
    }
    wsDir = found.workspace.dir;
  } else {
    wsDir = resolveWorkspaceDir(flags);
  }

  if (!existsSync(wsDir)) {
    throw new CuddyError(
      `Workspace directory does not exist: ${wsDir}.`,
      "WORKSPACE_DIR_MISSING",
      {
        why:
          "The registry knows about this workspace, but the worktree directory " +
          "is gone (deleted outside cuddy).",
        hint:
          "Run 'cuddy workspace cleanup <branch>' to deregister it, then 'cuddy workspace " +
          "create <branch>' to recreate.",
      },
    );
  }

  const meta = readMeta(wsDir);
  const branchLabel = meta?.branch ?? "(unknown)";

  const prompt = customPrompt ?? (noPrompt ? undefined : claudeKickoff(wsDir));

  // Verify claude is on PATH
  const detect = spawnSync("which", ["claude"], { encoding: "utf8" });
  if (detect.status !== 0 || !detect.stdout.trim()) {
    throw new CuddyError(
      "Claude Code is not installed (or not on PATH).",
      "CLAUDE_NOT_INSTALLED",
      {
        why:
          "cuddy claude shells out to the `claude` binary to launch an " +
          "interactive session inside the workspace. Without it, there's " +
          "nothing to spawn.",
        hint:
          "Install: https://docs.claude.com/en/docs/claude-code/setup — " +
          "then re-run 'cuddy claude'.",
      },
    );
  }

  log(`${dim("→")} Launching ${bold("claude")} in ${cyan(wsDir)} ${dim("[" + branchLabel + "]")}`);
  if (prompt) {
    log(dim('  initial prompt: ' + truncate(prompt, 80)));
  } else if (!noPrompt) {
    info(dim("(no ticket linked to this workspace — Claude will start with no auto-prompt)"));
  }
  log();

  // In a workspace, wired and on its own command line, so the session has the cuddy tools; in a project's own
  // checkout (which resolveWorkspaceDir also returns), the tools for that folder alone, from a runtime file
  // (runless.ts). The prompt follows `--`, since --mcp-config takes several values.
  const { launch, wiring } = await runlessLaunch(claudeHarness, wsDir);
  for (const skipped of wiring?.skipped ?? []) info(dim(`Left as it was: ${skipped}`));
  const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env };
  for (const name of launch.unset) delete env[name];

  // Hand off to claude — inherits stdio so the user gets the interactive TUI.
  // We exit with whatever code claude returns.
  const result = spawnSync(launch.argv[0], [...launch.argv.slice(1), ...(prompt ? ["--", prompt] : [])], {
    stdio: "inherit",
    cwd: wsDir,
    env,
  });

  if (result.error) {
    throw new CuddyError(
      `Failed to launch claude: ${result.error.message}.`,
      "CLAUDE_SPAWN_FAILED",
      { hint: "Verify 'claude --version' runs in your shell, then re-run 'cuddy claude'." },
    );
  }
  process.exit(result.status ?? 0);
}

/**
 * The first message `cuddy claude` sends: read the workspace's linked
 * ticket, live, and start on it. None when no ticket is linked. v1's
 * .cuddy/ticket.md snapshot is left in place but never read.
 */
export function claudeKickoff(wsDir: string): string | undefined {
  const ticketId = getWorkspaceByDir(wsDir)?.ticket_id ?? readMeta(wsDir)?.ticket_id;
  const ticket = ticketId != null ? getTicketById(ticketId) : null;
  if (!ticket) return undefined;
  return (
    `Run \`cuddy ticket view ${ticket.slug}\` to read the ticket, then start work on it. ` +
    "Ask clarifying questions if anything is unclear before making changes."
  );
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}
