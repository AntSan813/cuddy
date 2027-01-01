import { existsSync } from "fs";
import { spawnSync } from "child_process";
import { refuseAgentCli } from "../cli/verbs";
import { withJsonErrors } from "../core/cli-json";
import { addProject } from "../core/project-add";
import { regenerateAndReload } from "../core/caddy";
import { loadRegistry, archiveProject, unarchiveProject } from "../core/registry";
import { TERMINAL } from "../core/services";
import {
  bold,
  cyan,
  dim,
  green,
  info,
  log,
  red,
  success,
  table,
  warn,
  whatsNext,
  yellow,
  CuddyError,
} from "../ui";
import { confirm } from "../core/prompt";
import { parseArgs } from "../core/args";

const SUB_USAGE = `Usage: cuddy projects <subcommand> [args]

  add <url|path> [--dir <target>] [--name <override>]
                       Register a project. URL → git clone into --dir
                       (default: ~/projects/<basename>); path → register
                       an existing repo. Loads project name from cuddy.yaml
                       unless --name is given. Re-adding an archived project
                       restores it.

  list [--archived]    Show registered projects with workspace counts.
                       Archived projects are hidden by default; pass
                       --archived to include them.

  rm <name> [--purge]  Archive the project so it stops appearing in the
                       registry. Workspaces and tickets are preserved so
                       'cuddy projects unarchive' can restore them later.
                       --purge also deletes the repo directory on disk.

  unarchive <name>     Restore a previously archived project.

  edit <name> [--name <new name>] [--repo <folder>] [--json]
                       Rename the project, point it at its repo's new
                       folder, or both. A rename moves its tickets,
                       workspaces, runs, events and saved views onto the
                       new name, and its cuddy.yaml's project.name too.

  rename <name> <new name> [--json]
                       Rename the project, as edit --name does.`;

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    log(SUB_USAGE);
    return;
  }
  switch (sub) {
    case "add":
      return runAdd(args.slice(1));
    case "list":
    case "ls":
      return runList(args.slice(1));
    case "rm":
    case "remove":
    case "archive":
      return runRm(args.slice(1));
    case "unarchive":
    case "restore":
      return runUnarchive(args.slice(1));
    default:
      throw new CuddyError(`Unknown subcommand: ${sub}\n\n${SUB_USAGE}`, "USAGE");
  }
}

// ── add ──────────────────────────────────────────────────────────────────────

const ADD_USAGE = "Usage: cuddy projects add <url|path> [--dir <target>] [--name <override>]";

async function runAdd(args: string[]): Promise<void> {
  await withJsonErrors(args.includes("--json"), () => refuseAgentCli("cuddy projects add"));
  const { flags, positionals } = parseArgs(args, { dir: "string", name: "string" }, ADD_USAGE, 1);
  if (!positionals[0]) throw new CuddyError(ADD_USAGE, "USAGE");
  const added = await addProject(
    { source: positionals[0], ...flags },
    {
      say: TERMINAL,
      repoint: async (name, was) => {
        log();
        warn(`Project ${cyan(name)} is already registered at ${dim(was)}.`);
        if (await confirm("Update registry to point at the new path?")) return true;
        throw new CuddyError("Aborted", "USER_CANCELLED", { hint: "No changes made — run 'cuddy projects add' again when ready." });
      },
    },
  );
  const { name, repo } = added;
  if (added.already) {
    info(`Project ${cyan(name)} already registered at ${dim(repo)}`);
    return;
  }
  if (!added.hasConfig) {
    log();
    warn(`No cuddy.yaml at ${repo} (and no --name given).`);
    log(dim("  Run 'cuddy init' inside that directory first, or pass --name <project-name>."));
    log(dim("  Repo registered with the basename for now — re-run 'cuddy projects add' once initialized."));
    log();
    success(`Registered ${cyan(name)} → ${dim(repo)} (no cuddy.yaml)`);
    whatsNext(
      `${name} is in the registry but has no cuddy.yaml yet, so workspaces and services won't work until you run init inside the repo.`,
      [
        [`cd ${repo} && cuddy init`, "scaffold cuddy.yaml"],
        ["cuddy projects list", "see all registered projects"],
      ],
    );
    log();
    return;
  }
  success(`Registered ${cyan(name)} → ${dim(repo)}`);
  whatsNext(
    `${name} is registered. The typical loop: spawn a workspace per branch, scope a ticket inside it (yourself or via Claude), develop, ship.`,
    [
      [`cd ${repo} && cuddy workspace create feature-x`, "create your first workspace"],
      [`cuddy ticket new "<title>" --project ${name}`, "scope a ticket"],
      ["cuddy projects list", "see all registered projects"],
    ],
  );
  log();
}

// ── list ─────────────────────────────────────────────────────────────────────

async function runList(args: string[]): Promise<void> {
  const { flags } = parseArgs(args, { archived: "boolean", all: "boolean" }, "Usage: cuddy projects list [--archived]", 0);
  const includeArchived = flags.archived === true || flags.all === true;
  const registry = loadRegistry({ includeArchived });
  const entries = Object.entries(registry.projects);

  if (entries.length === 0) {
    info(includeArchived ? "No projects registered." : "No active projects registered.");
    if (!includeArchived) {
      log(dim("  Pass --archived to include archived ones, or 'cuddy projects add <url|path>' to register a new one."));
    } else {
      log(dim("  Add one with 'cuddy projects add <url|path>' or run 'cuddy init' inside a repo."));
    }
    return;
  }

  // We need archived state for rendering, but loadRegistry() doesn't surface
  // it on the project type. Pull the flag directly from the db so the table
  // can mark archived rows.
  const { getDb } = await import("../core/db");
  const archivedRows = getDb()
    .prepare("SELECT name FROM projects WHERE archived_at IS NOT NULL")
    .all() as { name: string }[];
  const archivedSet = new Set(archivedRows.map((r) => r.name));

  const rows = entries.map(([name, project]) => {
    const wsCount = Object.keys(project.workspaces).length;
    const repoExists = existsSync(project.repo);
    const archived = archivedSet.has(name);
    const status = archived
      ? yellow("archived")
      : repoExists
        ? green("ok")
        : red("missing");
    return [bold(name), project.repo, String(wsCount), status];
  });

  table(rows, ["NAME", "REPO", "WORKSPACES", "STATUS"]);
}

// ── rm ───────────────────────────────────────────────────────────────────────

const RM_USAGE = "Usage: cuddy projects rm <name> [--purge]";

function parseRmFlags(args: string[]): { name: string; purge: boolean } {
  const { flags, positionals } = parseArgs(args, { purge: "boolean" }, RM_USAGE, 1);
  if (!positionals[0]) throw new CuddyError(RM_USAGE, "USAGE");
  return { name: positionals[0], purge: flags.purge === true };
}

async function runRm(args: string[]): Promise<void> {
  await withJsonErrors(args.includes("--json"), () => refuseAgentCli("cuddy projects rm"));
  const { name, purge } = parseRmFlags(args);
  // Look up across all projects (including archived) so a re-archive on an
  // already-archived name surfaces a clear "already archived" instead of
  // "not found".
  const registry = loadRegistry({ includeArchived: true });
  const project = registry.projects[name];
  if (!project) {
    throw new CuddyError(
      `Project not found: ${name}`,
      "NOT_FOUND",
      { hint: "Run 'cuddy projects list --archived' to include archived ones." },
    );
  }

  const wsCount = Object.keys(project.workspaces).length;
  log();
  log(`  ${bold(name)}  ${dim(project.repo)}`);
  log(dim("  Archive (soft-delete): the project is hidden from the registry but"));
  log(dim("  workspaces and tickets are preserved. Run 'cuddy projects unarchive'"));
  log(dim("  or re-add the project to restore it."));
  if (wsCount > 0) {
    log(dim(`  ${wsCount} workspace${wsCount === 1 ? "" : "s"} will be hidden until you unarchive.`));
  }
  if (purge) {
    log(yellow(`  --purge: ${project.repo} will be DELETED from disk.`));
  }
  log();

  if (!(await confirm("Proceed?", false))) {
    throw new CuddyError(
      "Aborted",
      "USER_CANCELLED",
      { hint: `No changes made. Re-run 'cuddy projects rm ${name}' when ready.` },
    );
  }

  archiveProject(name);
  // Caddy serves no archived project's routes or previews.
  regenerateAndReload();
  success(`Archived ${cyan(name)}`);

  if (purge) {
    if (!existsSync(project.repo)) {
      info(`Repo dir already missing: ${project.repo}`);
    } else {
      const rm = spawnSync("rm", ["-rf", project.repo], { stdio: "inherit" });
      if (rm.status !== 0) {
        throw new CuddyError(
          `Failed to delete ${project.repo}`,
          "RM_FAILED",
          {
            hint: `Try removing it by hand: rm -rf ${project.repo}`,
          },
        );
      }
      success(`Deleted ${dim(project.repo)}`);
    }
  }

  whatsNext(
    `${name} is archived. Workspaces and tickets are preserved; the dashboard hides them. Restore with 'cuddy projects unarchive ${name}' or just re-add the project.`,
    [
      ["cuddy projects list", "see active projects"],
      ["cuddy projects list --archived", "include archived ones"],
      [`cuddy projects unarchive ${name}`, "restore it"],
    ],
  );
  log();
}

// ── unarchive ───────────────────────────────────────────────────────────────

async function runUnarchive(args: string[]): Promise<void> {
  await withJsonErrors(args.includes("--json"), () => refuseAgentCli("cuddy projects unarchive"));
  const usage = "Usage: cuddy projects unarchive <name>";
  const name = parseArgs(args, {}, usage, 1).positionals[0];
  if (!name) throw new CuddyError(usage, "USAGE");
  const registry = loadRegistry({ includeArchived: true });
  const project = registry.projects[name];
  if (!project) {
    throw new CuddyError(
      `Project not found: ${name}`,
      "NOT_FOUND",
      { hint: "Run 'cuddy projects list --archived' to see archived projects." },
    );
  }

  unarchiveProject(name);
  regenerateAndReload();
  success(`Restored ${cyan(name)}`);
  log(dim(`  ${project.repo}`));
  log();
}
