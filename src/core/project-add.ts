/**
 * Registering a project (`cuddy projects add`, and Settings' Projects tab
 * through the project.add verb): a git URL is cloned first, into `dir` or
 * `~/projects/<name>`; a path must already be a git repo. Its name is
 * `name`, else its cuddy.yaml's, else its folder's (registered without a
 * cuddy.yaml, which `cuddy init` then gives it).
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "fs";
import * as yaml from "js-yaml";
import { basename, dirname, join, resolve } from "path";
import { configFilePath } from "./config";
import { isGitRepo } from "./git";
import { expandHome, homeDir } from "./paths";
import { MAX_FILE_BYTES } from "./project-files";
import { loadRegistry, registerProject } from "./registry";
import { runBounded } from "./run-bounded";
import { SILENT, type Narrator } from "./services";
import { CuddyError } from "../ui";

/** Maximum wall time for non-interactive `git clone` (server / Chrome WS). */
export const DEFAULT_CLONE_TIMEOUT_MS = 90_000;
const MAX_CLONE_STDOUT_BYTES = 64 * 1024;
const MAX_CLONE_STDERR_BYTES = 64 * 1024;
const MAX_CLONE_ERROR_CHARS = 1024;

const RESERVED_PROJECT_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A project's name as kept: trimmed; refused when empty, "." or "..", a
 * prototype-chain key ("__proto__", "constructor", "prototype"), or holding
 * a slash, a backslash, or a control character.
 */
export function cleanProjectName(raw: string): string {
  const name = raw.trim();
  if (name === "") throw new CuddyError("A project needs a name.", "USAGE", { field: "name" });
  if (name === "." || name === "..") throw new CuddyError(`A project can't be called "${name}".`, "PROJECT_NAME_INVALID", { field: "name" });
  if (RESERVED_PROJECT_NAMES.has(name)) {
    throw new CuddyError(`A project can't be called "${name}".`, "USAGE", { field: "name" });
  }
  if (/[/\\\p{Cc}]/u.test(name)) {
    throw new CuddyError("A project's name can't hold a slash, a backslash or a control character.", "PROJECT_NAME_INVALID", { field: "name" });
  }
  return name;
}

export interface AddProjectAsk {
  /** A git URL to clone, or the path of a repo already here. */
  source: string;
  /** Where a URL is cloned (default ~/projects/<its name>). */
  dir?: string;
  name?: string;
}

export interface AddedProject {
  name: string;
  repo: string;
  cloned: boolean;
  /** Its cuddy.yaml named it; false when it was registered by its folder's name, with none. */
  hasConfig: boolean;
  /** It was already registered there: nothing changed. */
  already: boolean;
  /** It was registered at another folder, and now is here. */
  moved: string | null;
}

const isUrl = (s: string): boolean =>
  /^(https?|ssh|git|file):\/\/[^\s\p{Cc}]+$/u.test(s) ||
  (/^[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s\p{Cc}]+$/u.test(s) && !s.includes("::"));

/** Derive the default project folder name from a git URL, rejecting empty/traversal/reserved segments. */
function fallbackNameFromUrl(source: string): string {
  const trimmed = source.replace(/\/+$/, "");
  const sepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":"));
  const segment = (sepIdx === -1 ? trimmed : trimmed.slice(sepIdx + 1)).replace(/\.git$/, "");
  try {
    return cleanProjectName(segment);
  } catch {
    throw new CuddyError(`Cannot derive a valid project name from URL "${source}".`, "USAGE", { field: "source" });
  }
}

/** The project a cuddy.yaml's text names; null when it names none, is blank, or doesn't parse. */
export function configName(text: string): string | null {
  try {
    const name = (yaml.load(text) as { project?: { name?: unknown } } | null)?.project?.name;
    if (typeof name !== "string") return null;
    const trimmed = name.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

function nameInConfig(repo: string): string | null {
  const file = configFilePath(repo);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return configName(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * A folder as he typed it (`~` is his home), resolved; an empty one is
 * refused, which would otherwise be wherever cuddy runs. `field` is the
 * form field a refusal is said beside.
 */
export function folderPath(typed: string, field: string): string {
  if (typed.trim() === "") throw new CuddyError("Give the repo's folder.", "USAGE", { field });
  return resolve(expandHome(typed.trim()));
}

/** The repo at `path` (folderPath), refused when nothing is there or it isn't a git repo. */
export async function existingRepo(path: string, field: string): Promise<string> {
  const repo = folderPath(path, field);
  if (!existsSync(repo)) throw new CuddyError(`Path does not exist: ${repo}`, "NOT_FOUND", { field, hint: "Double-check the path." });
  if (!(await isGitRepo(repo))) {
    throw new CuddyError(`Not a git repository: ${repo}`, "NOT_GIT_REPO", {
      field,
      why: "cuddy workspaces are git worktrees, so every registered project must be a git repo.",
      hint: `cd ${repo} && git init, then try again.`,
    });
  }
  return repo;
}

function targetExistsError(repo: string): CuddyError {
  return new CuddyError(`Target directory exists and is not empty: ${repo}`, "EXISTS", {
    field: "dir",
    why: "git clone refuses to write into a non-empty directory. cuddy won't merge into one either, since that would risk overwriting in-progress work.",
    hint: `Either remove ${repo} first, or pass --dir <other-path> to clone somewhere else.`,
  });
}

function assertEmptyOrAbsentTarget(repo: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(repo);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw targetExistsError(repo);
  }
  if (!st.isDirectory()) throw targetExistsError(repo);
  try {
    if (readdirSync(repo).length > 0) throw targetExistsError(repo);
  } catch (err) {
    if (err instanceof CuddyError) throw err;
    throw targetExistsError(repo);
  }
}

async function cloneRepository(
  source: string,
  target: string,
  opts: { nonInteractive: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (opts.nonInteractive) {
    env.GIT_TERMINAL_PROMPT = "0";
    if (!env.GIT_SSH_COMMAND) {
      env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    }
  }
  const timeoutMs = opts.timeoutMs ?? (opts.nonInteractive ? DEFAULT_CLONE_TIMEOUT_MS : undefined);
  const result = await runBounded(
    ["git", "-c", "protocol.ext.allow=never", "clone", "--", source, target],
    {
      env,
      timeoutMs,
      signal: opts.signal,
      maxStdoutBytes: MAX_CLONE_STDOUT_BYTES,
      maxStderrBytes: MAX_CLONE_STDERR_BYTES,
    },
  );

  if (result.stopped === "timeout") {
    throw new CuddyError(
      `git clone timed out after ${Math.max(1, Math.round((timeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS) / 1000))}s.`,
      "GIT_TIMEOUT",
      {
        field: "source",
        hint: "Check the URL, SSH/HTTPS credentials, and network access, or clone the repo at a terminal and add its local path.",
      },
    );
  }
  if (result.stopped === "aborted") {
    throw new CuddyError("git clone was cancelled because cuddy serve is stopping.", "GIT_ABORTED", {
      field: "source",
    });
  }
  if (result.exitCode !== 0) {
    const rawErr = result.stderr.trim();
    const detail = rawErr.length > MAX_CLONE_ERROR_CHARS ? `${rawErr.slice(0, MAX_CLONE_ERROR_CHARS - 1)}…` : rawErr;
    throw new CuddyError(`git clone failed: ${detail || "unknown error"}`, "GIT", {
      field: "source",
      hint: "Check the URL, your SSH/HTTPS auth, and network access, then re-run 'cuddy projects add'.",
    });
  }
}

/**
 * Register `a`'s repo, cloning a URL first. A name registered at another
 * folder moves only when `repoint` says so (a person asked at a terminal);
 * otherwise it is refused, and nothing changes.
 */
export async function addProject(
  a: AddProjectAsk,
  o: {
    say: Narrator;
    repoint: (name: string, was: string) => Promise<boolean>;
    cloneTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<AddedProject> {
  const source = a.source.trim();
  if (source === "") throw new CuddyError("Give the repo's folder.", "USAGE", { field: "source" });
  if (source.startsWith("-")) {
    throw new CuddyError("Git URL or path cannot start with '-'.", "USAGE", { field: "source" });
  }
  if (/^[A-Za-z0-9+.-]+::/.test(source)) {
    throw new CuddyError("Git remote helper URLs (like ext::) are not allowed.", "USAGE", { field: "source" });
  }
  const explicitName = a.name?.trim() ? cleanProjectName(a.name) : null;

  let repo: string;
  const cloned = isUrl(source);
  if (cloned) {
    const fallbackName = fallbackNameFromUrl(source);
    repo = a.dir?.trim() ? resolve(expandHome(a.dir.trim())) : join(homeDir(), "projects", fallbackName);
    assertEmptyOrAbsentTarget(repo);
    const parent = dirname(repo);
    mkdirSync(parent, { recursive: true });
    // Clone into an exclusive sibling staging directory and rename atomically on success so
    // failures/races only ever clean up `stage`, never `repo`.
    const stage = mkdtempSync(join(parent, ".cuddy-clone-"));
    const stagedRepo = join(stage, "repo");
    const s = o.say.step(`Cloning ${source} → ${repo}`);
    try {
      await cloneRepository(source, stagedRepo, {
        nonInteractive: o.say === SILENT,
        timeoutMs: o.cloneTimeoutMs,
        signal: o.signal,
      });
      try {
        renameSync(stagedRepo, repo);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") {
          throw targetExistsError(repo);
        }
        throw err;
      }
    } catch (err) {
      s.fail();
      throw err;
    } finally {
      try {
        rmSync(stage, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of our exclusive staging directory only.
      }
    }
    s.done();
  } else {
    repo = await existingRepo(a.source, "source");
  }
  const named = explicitName ?? nameInConfig(repo);
  const name = cleanProjectName(named ?? basename(repo));
  const projects = loadRegistry().projects;
  const existing = Object.hasOwn(projects, name) ? projects[name] : undefined;
  if (existing?.repo === repo) return { name, repo, cloned, hasConfig: named !== null, already: true, moved: null };
  if (existing && !(await o.repoint(name, existing.repo))) {
    throw new CuddyError(`Project ${name} is already registered at ${existing.repo}.`, "PROJECT_EXISTS", {
      field: "name",
      hint: `No changes made. At a terminal, cuddy projects add ${a.source} asks whether to point ${name} here.`,
    });
  }
  registerProject(name, repo);
  return { name, repo, cloned, hasConfig: named !== null, already: false, moved: existing?.repo ?? null };
}
