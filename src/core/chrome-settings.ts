/**
 * The Side Panel's Settings: config.yaml's settings, the registered projects
 * with their workspaces and cuddy.yaml, and the on-demand Doctor. Strictly
 * human-triggered over `/chrome/ws` (never on `/chrome/rpc` or MCP, never
 * typing into terminals); Doctor runs only when he asks. Reads and cuddy.yaml writes happen here; the bridge
 * (chrome-bridge.ts) runs the verbs as him through callVerb and tells every
 * Side Panel what changed.
 */
import { existsSync, lstatSync } from "fs";
import { join } from "path";
import { regenerateAndReloadAsync } from "./caddy";
import { isPort } from "./caddy-values";
import {
  sortDoctorChecks,
  type ChromeDoctorCheck,
  type ChromeDoctorSnapshot,
  type ChromeProjectConfigSummary,
  type ChromeProjectServiceSummary,
  type ChromeProjectWorkspaceEntry,
  type ChromeProjectWorkspaceRepo,
  type ChromeSettingsProject,
  type ChromeUserConfigState,
} from "./chrome-protocol";
import { CONFIG_FILE_NAME, configFilePath, parseConfig, type CuddyConfig } from "./config";
import { getDb } from "./db";
import type { CheckResult } from "./doctor";
import { DOCTOR_TTL_MS } from "./doctor-run";
import { logWarn, toErrorPayload } from "./logger";
import { isThere } from "./paths";
import type { AddedProject } from "./project-add";
import { cleanProjectName, type ProjectEdit } from "./project-edit";
import { configRefusal, createProjectConfig, openFile, projectConfigFence, saveFileWithText, suggestedProjectConfigYaml } from "./project-files";
import { allProjectRows, listProjects } from "./registry";
import {
  DEFAULT_BASE_DOMAIN,
  DEFAULT_MIN_FREE_MEMORY_MB,
  EDITABLE_SETTINGS,
  FILE_ONLY_SETTINGS,
  loadUserConfig,
  PAIRING_SET_IN_FILE,
  retiredSettings,
  userConfigPath,
} from "./user-config";
import { CuddyError } from "../ui";

/** config.yaml's settings as Settings shows them: their values, defaults, and which he may change there. */
export function userConfigSettings(): ChromeUserConfigState {
  const cfg = loadUserConfig();
  const validPreviewPort = isPort(cfg.preview_port);
  return {
    config: {
      org: cfg.org,
      base_domain: cfg.base_domain,
      quiet_nudges: cfg.quiet_nudges,
      min_free_memory_mb: cfg.min_free_memory_mb,
      terminal_backend: cfg.terminal_backend ?? "hc",
      require_pairing: cfg.require_pairing,
      serve_host: cfg.serve_host,
      previews: cfg.previews,
      preview_domain: cfg.preview_domain ? cfg.preview_domain : null,
      preview_port: validPreviewPort ? cfg.preview_port : null,
      preview_port_invalid: cfg.preview_port !== null && !validPreviewPort,
      preview_domains: [...cfg.preview_domains],
    },
    defaults: {
      org: "cuddy",
      base_domain: DEFAULT_BASE_DOMAIN,
      quiet_nudges: false,
      min_free_memory_mb: DEFAULT_MIN_FREE_MEMORY_MB,
      terminal_backend: "hc",
    },
    path: userConfigPath(),
    editable: [...EDITABLE_SETTINGS],
    fileOnly: [...FILE_ONLY_SETTINGS],
    retired: retiredSettings(),
  };
}

/** His changes to config.yaml, checked before `config set` sees them: a CuddyError for any Settings may not make. */
export function checkedSettingsUpdates(updates: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(updates)) {
    if (key === "require_pairing") {
      throw new CuddyError(PAIRING_SET_IN_FILE.said, "PAIRING_SET_IN_FILE", {
        hint: PAIRING_SET_IN_FILE.how,
        field: "require_pairing",
      });
    }
    if ((FILE_ONLY_SETTINGS as readonly string[]).includes(key)) {
      throw new CuddyError(`"${key}" can only be changed in ${userConfigPath()}.`, "FILE_ONLY_SETTING", {
        field: key,
      });
    }
    if (!(EDITABLE_SETTINGS as readonly string[]).includes(key)) {
      throw new CuddyError(`Unknown setting "${key}".`, "SETTING_INVALID", { field: key });
    }
    const value = updates[key];
    if (key === "org" || key === "base_domain" || key === "terminal_backend") {
      if (typeof value !== "string") {
        throw new CuddyError(`${key} must be a string.`, "SETTING_INVALID", { field: key });
      }
    } else if (key === "quiet_nudges") {
      if (typeof value !== "boolean") {
        throw new CuddyError("quiet_nudges must be a boolean.", "SETTING_INVALID", { field: key });
      }
    } else if (key === "min_free_memory_mb") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new CuddyError("min_free_memory_mb must be a whole number of MB, 0 or more.", "SETTING_INVALID", {
          field: key,
        });
      }
    }
    clean[key] = value;
  }
  if (Object.keys(clean).length === 0) {
    throw new CuddyError(`Name a setting to change: ${EDITABLE_SETTINGS.join(", ")}.`, "USAGE");
  }
  return clean;
}

function summarizeProjectConfig(cfg: CuddyConfig): ChromeProjectConfigSummary {
  const services: ChromeProjectServiceSummary[] = Object.entries(cfg.services).map(([name, svc]) => {
    const hookCount = [svc.pre_start, svc.post_start, svc.pre_stop, svc.stop, svc.post_stop, svc.setup].filter(
      (h) => typeof h === "string" && h.trim() !== "",
    ).length;
    return {
      name,
      path: svc.path,
      port: typeof svc.port === "number" ? svc.port : null,
      addressable: svc.addressable === true,
      hostname: svc.hostname ?? (svc.addressable ? name : null),
      hasHealth: svc.health !== undefined,
      hasInstall: svc.install !== undefined,
      hookCount,
      dependsOn: [...(svc.depends_on ?? [])],
    };
  });
  return {
    name: cfg.project.name,
    workspacesDir: cfg.project.workspaces_dir,
    baseBranch: cfg.project.base_branch,
    maxWorkspaces: cfg.project.max_workspaces,
    defaultTemplate: cfg.project.default_template ?? null,
    syncFilesCount: cfg.project.sync_files?.length ?? 0,
    serviceCount: services.length,
    services,
  };
}

/** Every registered project, archived last, with its workspaces and the state of its cuddy.yaml. */
export function settingsProjects(): ChromeSettingsProject[] {
  const projectRows = allProjectRows();
  const db = getDb();
  const wsRows = db
    .prepare(
      `SELECT w.uid, w.project, w.branch, w.dir, w.layout, t.slug AS ticket_slug
       FROM workspaces w
       LEFT JOIN tickets t ON t.id = w.ticket_id
       WHERE w.removed_at IS NULL
       ORDER BY w.project, w.idx`,
    )
    .all() as {
    uid: string;
    project: string;
    branch: string;
    dir: string;
    layout: "folder" | "worktree";
    ticket_slug: string | null;
  }[];
  const repoRows = db
    .prepare(
      `SELECT r.workspace_uid, r.project, r.branch, r.repo_path, r.worktree_dir
       FROM workspace_repos r
       JOIN workspaces w ON w.uid = r.workspace_uid
       WHERE w.removed_at IS NULL
       ORDER BY r.workspace_uid, r.project <> w.project, r.rowid`,
    )
    .all() as {
    workspace_uid: string;
    project: string;
    branch: string;
    repo_path: string;
    worktree_dir: string;
  }[];

  const reposByWs = new Map<string, ChromeProjectWorkspaceRepo[]>();
  for (const r of repoRows) {
    let list = reposByWs.get(r.workspace_uid);
    if (!list) {
      list = [];
      reposByWs.set(r.workspace_uid, list);
    }
    list.push({
      project: r.project,
      branch: r.branch,
      repoPath: r.repo_path,
      worktreeDir: r.worktree_dir,
    });
  }

  const wsByProject = new Map<string, ChromeProjectWorkspaceEntry[]>();
  for (const ws of wsRows) {
    let list = wsByProject.get(ws.project);
    if (!list) {
      list = [];
      wsByProject.set(ws.project, list);
    }
    list.push({
      branch: ws.branch,
      dir: ws.dir,
      layout: ws.layout,
      ticketSlug: ws.ticket_slug,
      repos: reposByWs.get(ws.uid) ?? [],
    });
  }

  const out: ChromeSettingsProject[] = [];
  for (const proj of projectRows) {
    const present = existsSync(proj.repo);
    let yamlState: ChromeSettingsProject["yamlState"] = proj.archived ? null : "missing";
    let yamlError: string | null = null;
    let configSummary: ChromeProjectConfigSummary | null = null;
    if (!proj.archived && present) {
      const fence = projectConfigFence(proj.repo);
      const offered = fence.files[0];
      if (offered) {
        if (offered.refused !== null) {
          yamlState = "refused";
          yamlError = offered.refused;
        } else {
          try {
            const opened = openFile(fence, offered.rel);
            try {
              configSummary = summarizeProjectConfig(parseConfig(opened.text, proj.repo));
              yamlState = "ok";
            } catch {
              yamlState = "invalid";
              yamlError = configRefusal(opened.text, proj.repo) ?? "Invalid cuddy.yaml.";
            }
          } catch (err) {
            yamlState = "refused";
            yamlError = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }
    const wsEntries = wsByProject.get(proj.name) ?? [];
    out.push({
      name: proj.name,
      repo: proj.repo,
      present,
      archived: proj.archived,
      workspaces: wsEntries.length,
      yamlState,
      yamlError,
      configSummary,
      workspaceRepos: wsEntries,
    });
  }
  out.sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
  return out;
}

/** `project add`'s arguments from the Settings form. */
export function projectAddArgs(input: { source: string; name?: string; dir?: string }): Record<string, unknown> {
  const source = input.source.trim();
  const rawName = input.name?.trim();
  const name = rawName ? cleanProjectName(rawName) : undefined;
  const dir = input.dir?.trim() || undefined;
  return {
    source,
    ...(name !== undefined ? { name } : {}),
    ...(dir !== undefined ? { dir } : {}),
  };
}

export interface AddedSettingsProject {
  name: string;
  repo: string;
  cloned: boolean;
  hasConfig: boolean;
}

/** A project `project add` just registered, and whether its repo came with a cuddy.yaml. */
export function addedSettingsProject(added: AddedProject): AddedSettingsProject {
  let hasConfig = false;
  try {
    hasConfig = lstatSync(configFilePath(added.repo)).isFile();
  } catch {
    hasConfig = false;
  }
  return {
    name: added.name,
    repo: added.repo,
    cloned: added.cloned,
    hasConfig,
  };
}

export interface SettingsProjectEdit {
  from: string;
  name: string;
  repo: string;
  renamed: boolean;
  repointed: boolean;
  yamlUpdated: boolean;
  yamlRefused: string | null;
  terminalsRelabeled: number;
}

/** What `project edit` did, as Settings reports it. */
export function settingsProjectEdit(res: ProjectEdit & { relabelled?: number }): SettingsProjectEdit {
  return {
    from: res.was,
    name: res.name,
    repo: res.repo,
    renamed: res.name !== res.was,
    repointed: res.repo !== res.wasRepo,
    yamlUpdated: res.yamlUpdated,
    yamlRefused: res.yamlRefused,
    terminalsRelabeled: typeof res.relabelled === "number" ? res.relabelled : 0,
  };
}

/** A registered, unarchived project's repo; PROJECT_NOT_FOUND for any other name. */
export function liveProjectRepo(project: string): string {
  const live = listProjects();
  if (!Object.hasOwn(live, project)) {
    throw new CuddyError(`Unknown or archived project "${project}".`, "PROJECT_NOT_FOUND");
  }
  return live[project]!.repo;
}

/** liveProjectRepo, and PROJECT_MISSING when that repo is gone from disk. */
function presentProjectRepo(project: string): string {
  const repo = liveProjectRepo(project);
  if (!existsSync(repo)) {
    throw new CuddyError(`Repository directory for "${project}" does not exist on disk: ${repo}`, "PROJECT_MISSING");
  }
  return repo;
}

export interface ProjectYamlView {
  project: string;
  repo: string;
  exists: boolean;
  path: string;
  text: string;
  was: string | null;
  suggestedText?: string;
  parsed: ChromeProjectConfigSummary | null;
  parseError: string | null;
  refused: string | null;
}

/** A project's cuddy.yaml as the editor opens it, or a suggested one when it has none. */
export function openProjectYaml(project: string): ProjectYamlView {
  const repo = presentProjectRepo(project);
  const yamlPath = configFilePath(repo);
  let hasEntry = false;
  try {
    lstatSync(yamlPath);
    hasEntry = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new CuddyError(`cuddy can't inspect ${CONFIG_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`, "FILE_REFUSED");
    }
  }
  if (!hasEntry) {
    return {
      project,
      repo,
      exists: false,
      path: yamlPath,
      text: "",
      was: null,
      suggestedText: suggestedProjectConfigYaml(project),
      parsed: null,
      parseError: null,
      refused: null,
    };
  }
  const fence = projectConfigFence(repo);
  const opened = openFile(fence, CONFIG_FILE_NAME);
  let parsed: ChromeProjectConfigSummary | null = null;
  let parseError: string | null = null;
  try {
    parsed = summarizeProjectConfig(parseConfig(opened.text, repo));
  } catch {
    parseError = configRefusal(opened.text, repo) ?? "Invalid cuddy.yaml.";
  }
  return {
    project,
    repo,
    exists: true,
    path: opened.path,
    text: opened.text,
    was: opened.was,
    parsed,
    parseError,
    refused: null,
  };
}

export type ProjectYamlWrite =
  | { ok: true; repo: string; changed: boolean; was: string; text: string }
  | { ok: false; error: string; code: string; currentText?: string; currentWas?: string };

/**
 * His cuddy.yaml written: created when he opened none (`was` null), else
 * saved over the text he opened. A file changed or deleted since comes back
 * as `ok: false` with what is there now, never overwritten.
 */
export function writeProjectYaml(input: { project: string; text: string; was: string | null }): ProjectYamlWrite {
  const repo = presentProjectRepo(input.project);
  const readCurrentForConflict = (): { currentText?: string; currentWas?: string } => {
    try {
      const now = openFile(projectConfigFence(repo), CONFIG_FILE_NAME);
      return { currentText: now.text, currentWas: now.was };
    } catch {
      // Never leak or crash when the conflicting entry is a newly planted symlink, directory, or unreadable file.
      return {};
    }
  };

  let changed = false;
  let savedWas: string;
  let savedText: string;

  if (input.was === null) {
    try {
      const created = createProjectConfig(repo, input.text);
      changed = created.changed;
      savedWas = created.was;
      savedText = created.text;
    } catch (err) {
      if (err instanceof CuddyError && err.code === "FILE_CHANGED") {
        return { ok: false, error: err.message, code: err.code, ...readCurrentForConflict() };
      }
      throw err;
    }
  } else {
    const name = CONFIG_FILE_NAME;
    const yamlPath = join(repo, name);
    if (!isThere(yamlPath)) {
      return {
        ok: false,
        code: "FILE_CHANGED",
        error: `${name} was deleted since you opened it.`,
      };
    }
    const fence = projectConfigFence(repo);
    try {
      const saved = saveFileWithText(fence, name, { text: input.text, was: input.was });
      changed = saved.changed;
      savedWas = saved.was;
      savedText = saved.text;
    } catch (err) {
      if (err instanceof CuddyError && err.code === "FILE_CHANGED") {
        return { ok: false, error: err.message, code: err.code, ...readCurrentForConflict() };
      }
      if (err instanceof CuddyError && (err.code === "FILE_NOT_OFFERED" || err.code === "FILE_REFUSED") && !isThere(yamlPath)) {
        return {
          ok: false,
          code: "FILE_CHANGED",
          error: `${name} was deleted since you opened it.`,
        };
      }
      throw err;
    }
  }

  return { ok: true, repo, changed, was: savedWas, text: savedText };
}

/** Caddy's routes rebuilt after a cuddy.yaml save; a failure is logged, never his save's. */
export async function reloadCaddyAfterYamlSave(signal: AbortSignal): Promise<void> {
  try {
    const caddy = await regenerateAndReloadAsync({ signal });
    if (caddy.reloadAttempted && !caddy.reloadOk) {
      logWarn("chrome", "caddy_reload_after_yaml_save_failed", { error: caddy.error ?? "unknown error" });
    }
  } catch (err) {
    logWarn("chrome", "caddy_reload_after_yaml_save_failed", toErrorPayload(err));
  }
}

/** A cuddy.yaml's text summarized for Settings, or null when it does not parse. */
export function parsedProjectConfig(text: string, repo: string): ChromeProjectConfigSummary | null {
  try {
    return summarizeProjectConfig(parseConfig(text, repo));
  } catch {
    return null;
  }
}

/**
 * `cuddy doctor --json`, run strictly on demand: concurrent
 * asks share one run (single-flight), its snapshot answers for DOCTOR_TTL_MS,
 * and invalidate() (any change he makes in Settings) both drops the snapshot
 * and keeps a run already under way from caching what it found. Once
 * `signal` aborts (cuddy serve stopping), every ask is refused.
 */
export class DoctorCache {
  private readonly runDoctor: (opts?: { signal?: AbortSignal }) => Promise<CheckResult[]>;
  private readonly now: () => number;
  private readonly signal: AbortSignal;
  private inFlight: Promise<ChromeDoctorSnapshot> | null = null;
  private inFlightGen = -1;
  private last: ChromeDoctorSnapshot | null = null;
  private generation = 0;

  constructor(opts: { runDoctor: (opts?: { signal?: AbortSignal }) => Promise<CheckResult[]>; now: () => number; signal: AbortSignal }) {
    this.runDoctor = opts.runDoctor;
    this.now = opts.now;
    this.signal = opts.signal;
  }

  invalidate(): void {
    this.last = null;
    this.generation++;
  }

  async read(opts?: { fresh?: boolean }): Promise<ChromeDoctorSnapshot> {
    if (this.signal.aborted) {
      throw new CuddyError("cuddy doctor was cancelled because cuddy serve is stopping.", "DOCTOR_ABORTED");
    }
    if (
      opts?.fresh !== true &&
      this.last !== null &&
      this.now() - this.last.checkedAt < DOCTOR_TTL_MS
    ) {
      return this.last;
    }
    if (this.inFlight !== null && this.inFlightGen === this.generation) {
      return this.inFlight;
    }
    const gen = this.generation;
    const started = this.now();
    const run = (async () => {
      const raw = await this.runDoctor({ signal: this.signal });
      const checks: ChromeDoctorCheck[] = sortDoctorChecks(
        raw.map((c) =>
          c.fix !== undefined
            ? { name: c.name, state: c.state, detail: c.detail, fix: c.fix }
            : { name: c.name, state: c.state, detail: c.detail },
        ),
      );
      let passed = 0;
      let failed = 0;
      let unknown = 0;
      for (const c of checks) {
        if (c.state === "passed") passed++;
        else if (c.state === "failed") failed++;
        else unknown++;
      }
      const checkedAt = this.now();
      const snapshot: ChromeDoctorSnapshot = {
        ok: failed === 0,
        checkedAt,
        durationMs: Math.max(0, checkedAt - started),
        summary: { passed, failed, unknown, total: checks.length },
        checks,
      };
      if (gen === this.generation && !this.signal.aborted) {
        this.last = snapshot;
      }
      return snapshot;
    })().finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
        this.inFlightGen = -1;
      }
    });
    this.inFlight = run;
    this.inFlightGen = gen;
    return run;
  }
}
