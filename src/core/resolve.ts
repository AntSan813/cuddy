import { existsSync } from "fs";
import { join } from "path";
import { ancestors } from "./paths";
import { hasConfigFile } from "./config";
import { findWorkspaceByBranch } from "./registry";
import { metaPath } from "./workspace";
import { workspaceHoldingCheckout } from "./workspaces";
import { lookupProject } from "./project-picker";
import { CuddyError } from "../ui";

/**
 * The flags of every command that targets a workspace: `-w <branch>` and
 * `--project <name>` (core/args.ts spec).
 */
export const WORKSPACE_FLAGS = { w: "string", project: "string" } as const;

/**
 * Resolve the workspace directory for a command.
 *
 * Priority:
 * 1. -w <branch> [--project <name>] → look up in global registry
 *    (--project is required when the same branch name exists in several
 *    projects; without it that is a WORKSPACE_AMBIGUOUS error)
 * 2. The nearest of cwd and its parents that is a workspace folder
 *    (.cuddy/workspace.json) or a checkout (cuddy.yaml): the workspace, or
 *    the main repo. A checkout that is one of a folder workspace's repos
 *    means that workspace, whose folder is the one above it.
 * 3. Error with helpful message
 */
export function resolveWorkspaceDir(target: { w?: string; project?: string } = {}): string {
  const { w: branch, project: projectName } = target;
  if (branch) {
    if (projectName) lookupProject(projectName); // validate/throw
    const found = findWorkspaceByBranch(branch, projectName);

    if (!found) {
      throw new CuddyError(
        `No workspace found for branch "${branch}"${projectName ? ` in project ${projectName}` : ""}.\n` +
          `  Run 'cuddy workspace list' to see available workspaces.`,
        "WORKSPACE_NOT_FOUND",
      );
    }
    if (!existsSync(found.workspace.dir)) {
      throw new CuddyError(
        `Workspace directory no longer exists: ${found.workspace.dir}\n` +
        `  It may have been removed. Run 'cuddy workspace cleanup ${branch}' to clean up.`,
        "WORKSPACE_NOT_FOUND"
      );
    }
    return found.workspace.dir;
  }
  // --project only says which project's <branch>; on its own it would be ignored.
  if (projectName) {
    throw new CuddyError(
      "--project says which project's -w <branch> to use; give -w <branch> with it.",
      "USAGE",
    );
  }

  // Check cwd and parents for workspace or repo
  for (const dir of ancestors(process.cwd())) {
    if (existsSync(metaPath(dir))) return dir;
    if (hasConfigFile(dir)) return workspaceHoldingCheckout(dir)?.dir ?? dir;
  }

  throw new CuddyError(
    "Not inside a workspace or project.\n" +
    "  Use 'cuddy workspace cd <branch>' to navigate to a workspace, or\n" +
    "  Use '-w <branch>' to target a specific workspace.",
    "NO_WORKSPACE_CONTEXT"
  );
}
