/**
 * A harness started outside a run: the Side Panel's "launch agent", or
 * `cuddy claude`. In a workspace on this machine it is wired and started on
 * its own command line, so it has the cuddy tools and the identity hook as
 * a run's session does, with no launch id and so no run: its tools answer
 * as the workspace's live run (ticket-filing.ts agentHere) and its hook
 * records nothing. In any other folder on this machine it gets the cuddy
 * tools for that folder for this process alone (Harness.runlessArgv: on its
 * command line, or a runtime file under ~/.cuddy/runtime), and nothing is
 * written into the folder: its tools know it once he adopts the chat, by
 * the terminal it runs in. It opens idle, with its own permission prompts
 * (trust ask): cuddy types nothing into it. On another machine,
 * or with no folder, it is the bare binary.
 */
import { workspaceHolding, type Workspace } from "../workspaces";
import type { Harness, SessionLaunch } from "./harness";
import { nestedGitRootInWorkspace, wireAgyPluginAt } from "./harness/agy";
import { LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR, PARENT_SESSION_VARS, type Wiring } from "./harness/shared";

export interface RunlessLaunch {
  launch: SessionLaunch;
  /** The workspace the folder is in, wired; null when it is in none. */
  workspace: Workspace | null;
  /** What wiring it wrote and left (outside a workspace, its runtime files); null when nothing was wired. */
  wiring: Wiring | null;
}

/** How to start `harness` in `folder` (a folder on this machine; null for none, or another machine's) with no run. */
export async function runlessLaunch(harness: Harness, folder: string | null): Promise<RunlessLaunch> {
  const workspace = folder ? workspaceHolding(folder) : null;
  if (!workspace) {
    const bare: SessionLaunch = { argv: [harness.binary], env: {}, unset: [...PARENT_SESSION_VARS, LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR] };
    // agy has no runlessArgv: it takes its tools only from a plugin it finds in the folder, and no flag names one. cuddy
    // drops no files into a folder that isn't a workspace, nor into ~/.agents or ~/.gemini, so there it starts bare.
    if (!folder || !harness.runlessArgv) return { launch: bare, workspace: null, wiring: null };
    const { argv, wrote } = await harness.runlessArgv(folder);
    return { launch: { ...bare, argv }, workspace: null, wiring: { wrote, skipped: [] } };
  }
  const info = { root: workspace.dir, machine: null };
  const wiring = await harness.wire(info);
  // agy stops workspace-plugin discovery at `.git`, so when launching agy inside a
  // nested `<workspace>/<repo>/` checkout we also mirror the plugin at that repo root
  // (still confined inside `workspace.dir`, pointing `cuddy mcp` at `workspace.dir`).
  if (harness.id === "agy" && folder) {
    const gitRoot = nestedGitRootInWorkspace(workspace.dir, folder);
    if (gitRoot) wireAgyPluginAt(info, gitRoot, wiring);
  }
  return { launch: harness.sessionArgv({ workspace: info, launchId: null, trust: "ask", kickoff: false }), workspace, wiring };
}
