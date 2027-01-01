/**
 * Editing a registered project: its name, its repo's folder,
 * or both. The ledger changes in one transaction; its cuddy.yaml after.
 *
 * A project's name is the key of every row that belongs to it: workspaces,
 * workspace_repos, agents and pull_requests point at projects(name) by a
 * foreign key that cascades on delete (and not on update), tickets, runs
 * and events hold the name alone, and a saved view's project filters hold
 * it inside their JSON. So a rename adds the project's row under its new
 * name, moves every row onto it, and only then deletes the old row, which
 * nothing points at any more: its cascade deletes nothing, with foreign
 * keys on throughout.
 */
import { CONFIG_FILE_NAME } from "./config";
import { getDb } from "./db";
import { filedByOrchestrator } from "./filed-by";
import { logWarn, toErrorPayload } from "./logger";
import { cleanProjectName, configName, existingRepo, folderPath } from "./project-add";
import { openFile, projectConfigFence, saveFile } from "./project-files";
import { recordEvent, renameExcludedProject, telemetrySettings } from "./telemetry";
import { setYamlValue } from "./yaml-edit";
import { CuddyError } from "../ui";

/** Every table but projects with a `project` column holding a project's name (a test holds this to the schema). */
export const PROJECT_TABLES = ["workspaces", "workspace_repos", "agents", "pull_requests", "tickets", "runs", "events", "tool_calls"] as const;

/** The view filters that list projects by name (core/views.ts FILTERS). */
const PROJECT_FILTERS = ["project", "not-project"] as const;

export interface ProjectEditAsk {
  /** The project, by the name it has now. */
  name: string;
  newName?: string;
  /** Its repo's folder; `~` is his home. */
  newRepo?: string;
}

export interface ProjectEdit {
  /** Its name now, and the one it had. */
  name: string;
  was: string;
  /** Its repo's folder now, and the one it had. */
  repo: string;
  wasRepo: string;
  changed: boolean;
  /** Its cuddy.yaml now names it by its new name. False when it wasn't renamed, has none, names another project, or couldn't be edited. */
  yamlUpdated: boolean;
  /** Why its cuddy.yaml, which named it by its old name, couldn't be edited; null otherwise. */
  yamlRefused: string | null;
}

export { cleanProjectName };

const repoOf = (name: string): string | null =>
  (getDb().query("SELECT repo FROM projects WHERE name = ?").get(name) as { repo: string } | null)?.repo ?? null;

const taken = (name: string): CuddyError =>
  new CuddyError(`There is a project called ${name} already.`, "PROJECT_EXISTS", { field: "name", hint: "Give it another name." });

/**
 * Rename a project, move it to another repo folder, or both. A name or a
 * folder it has already is no change. The folder is checked (there, and a
 * git repo) only when it changes, so a project whose repo is gone can still
 * be renamed. Renamed, its cuddy.yaml's project.name follows when it named
 * the old name, its comments kept; a cuddy.yaml that can't be edited is
 * said (yamlRefused), and the rename stands.
 */
export async function editProject(ask: ProjectEditAsk, at = Date.now()): Promise<ProjectEdit> {
  const was = ask.name;
  const wasRepo = repoOf(was);
  if (wasRepo === null) {
    throw new CuddyError(`Project not found: ${was}`, "PROJECT_NOT_FOUND", { hint: "Settings › Projects lists them, or cuddy projects list --archived." });
  }
  const name = ask.newName === undefined ? was : cleanProjectName(ask.newName);
  const asked = ask.newRepo === undefined ? wasRepo : folderPath(ask.newRepo, "repo");
  const repo = asked === wasRepo ? wasRepo : await existingRepo(asked, "repo");
  const renamed = name !== was;
  const moved = repo !== wasRepo;
  if (renamed || moved) {
    // If this project is excluded from telemetry, preserve the exclusion under its new name BEFORE committing the rename:
    // fail closed if config.yaml can't be updated so an excluded project never silently starts recording.
    let exclusionMoved = false;
    if (renamed && telemetrySettings().excludedProjects.includes(was)) {
      if (repoOf(name) !== null) throw taken(name);
      renameExcludedProject(was, name);
      exclusionMoved = true;
    }
    const db = getDb();
    try {
      db.transaction(() => {
        if (renamed) {
          // Asked inside the transaction, so another cuddy can't make it in between.
          if (repoOf(name) !== null) throw taken(name);
          db.run("INSERT INTO projects (name, repo, created_at, archived_at) SELECT ?, ?, created_at, archived_at FROM projects WHERE name = ?", [name, repo, was]);
          for (const table of PROJECT_TABLES) db.run(`UPDATE ${table} SET project = ? WHERE project = ?`, [name, was]);
          const oldOrch = filedByOrchestrator(was);
          const newOrch = filedByOrchestrator(name);
          db.run("UPDATE tickets SET filed_by = ? WHERE filed_by = ?", [newOrch, oldOrch]);
          db.run("UPDATE events SET actor_ref = ? WHERE actor_ref = ?", [newOrch, oldOrch]);
          db.run(
            "UPDATE events SET data = json_set(data, '$.filed_from_orchestrator', ?) WHERE json_valid(data) AND json_type(data) = 'object' AND json_extract(data, '$.filed_from_orchestrator') = ?",
            [name, was],
          );
          // A repo row's repo_path is its project's repo (migration 0010), which may have moved too.
          db.run("UPDATE workspace_repos SET repo_path = ? WHERE project = ?", [repo, name]);
          renameInViews(was, name);
          db.run("DELETE FROM projects WHERE name = ?", [was]);
          recordEvent("project_renamed", name, was, at);
        } else {
          // Its repo rows follow (migration 0010's workspace_repos_follow_project_repo).
          db.run("UPDATE projects SET repo = ? WHERE name = ?", [repo, name]);
        }
        if (moved) recordEvent("project_moved", name, wasRepo, at);
      }).immediate();
    } catch (err) {
      if (exclusionMoved) {
        try {
          renameExcludedProject(name, was);
        } catch (rollbackErr) {
          logWarn("core", "telemetry_exclusion_rollback_failed", { from: name, to: was, ...toErrorPayload(rollbackErr) });
        }
      }
      throw err;
    }
  }
  const yaml = renamed ? renameInConfig(repo, was, name) : { updated: false, refused: null };
  return { name, was, repo, wasRepo, changed: renamed || moved, yamlUpdated: yaml.updated, yamlRefused: yaml.refused };
}

/** Every saved view's project filters that list `from`, listing `to` instead: each name once. */
function renameInViews(from: string, to: string): void {
  const db = getDb();
  for (const { id, filters } of db.query("SELECT id, filters FROM views").all() as { id: number; filters: string }[]) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(filters) as Record<string, unknown>;
    } catch {
      // A row cuddy can't read is refused by every reader (views.ts viewOf), not rewritten here.
      continue;
    }
    const lists = PROJECT_FILTERS.filter((k) => Array.isArray(parsed[k]) && (parsed[k] as unknown[]).includes(from));
    if (lists.length === 0) continue;
    const next = { ...parsed, ...Object.fromEntries(lists.map((k) => [k, [...new Set((parsed[k] as unknown[]).map((v) => (v === from ? to : v)))]])) };
    db.run("UPDATE views SET filters = ? WHERE id = ?", [JSON.stringify(next), id]);
  }
}

/**
 * The repo's cuddy.yaml, renaming `from` to `to` in place (project.name,
 * every comment kept), when it names `from`; through the file editor's
 * save, so it is written whole, only over the text it read, and only if
 * cuddy's reader takes it. Any failure is said, never thrown: the rename
 * it follows is already made.
 */
function renameInConfig(repo: string, from: string, to: string): { updated: boolean; refused: string | null } {
  try {
    const fence = projectConfigFence(repo);
    // One cuddy won't edit (a link out of the repo, too big) is opened anyway, so its refusal is said.
    const name = CONFIG_FILE_NAME;
    if (!fence.files.some((f) => f.rel === name)) return { updated: false, refused: null };
    const opened = openFile(fence, name);
    if (configName(opened.text) !== from) return { updated: false, refused: null };
    saveFile(fence, name, { text: setYamlValue(opened.text, ["project", "name"], to), was: opened.was });
    return { updated: true, refused: null };
  } catch (err) {
    return { updated: false, refused: err instanceof Error ? err.message : String(err) };
  }
}
