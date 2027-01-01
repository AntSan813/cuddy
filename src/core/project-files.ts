/**
 * The files cuddy's pages edit (in place of v1's board): a
 * project's cuddy.yaml, its instructions (CLAUDE.md, in his repos a link to
 * AGENTS.md, and AGENTS.md itself) and its own workspace templates
 * (`.cuddy/templates/`); and the agent primer template, which every folder
 * workspace's primer is made from: his own copy of it,
 * `~/.cuddy/templates/agents/AGENTS.md`, which primer.ts reads in place of
 * cuddy's own. The editor never writes cuddy's checkout (a change there
 * would stop `cuddy upgrade`): until he has a copy it shows cuddy's own
 * text, and his first save makes the copy; going back to cuddy's own
 * deletes it (dropPrimerCopy).
 *
 * Each file is offered inside a fence, the folder it must really be in: the
 * project's repo, or the primer's folder. It is named by its path there and
 * resolved through any link to the real file, which must be a regular file
 * that a name of its kind may be: cuddy.yaml only itself; CLAUDE.md and
 * AGENTS.md only one of the two at the repo's top; a template only a file
 * under `.cuddy/templates/`, a real folder (a link there, or one of its
 * folders that is a link, is never walked). So no name leads into `.git/`,
 * to another tracked file, or to cuddy.yaml past its check.
 *
 * Reads and saves go through pinned-file.ts: the real file found by that
 * check is read and written through its folders held open, never by its
 * path looked up again, so a link swapped in meanwhile is refused, not
 * followed. A save writes that real file whole, keeping its mode, so a link
 * to it stays a link; it goes only over the text he opened (`was`, the
 * SHA-256 of its bytes), and a cuddy.yaml only once cuddy's own reader takes
 * it. Only a file that is there is offered, and none is made here but his
 * copy of the primer template.
 */
import { createHash } from "crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Dirent } from "fs";
import { join, relative, sep } from "path";
import { YAMLException } from "js-yaml";
import { CONFIG_FILE_NAME, parseConfig } from "./config";
import { isThere } from "./paths";
import { createIn, inPinnedFolder, readNow, removeIn, replaceIn, Unpinned, type FileNow, type PinnedFolder } from "./pinned-file";
import { PRIMER_TEMPLATE, primerOverrideFolder } from "./primer";
import { CuddyError } from "../ui";

export type FileKind = "config" | "instructions" | "template" | "primer";

/** One file a fence offers, as the pages list it. */
export interface OfferedFile {
  /** Its path inside the fence, as he names it: "CLAUDE.md", ".cuddy/templates/default/README.md". */
  rel: string;
  kind: FileKind;
  /** The real file a save writes, inside the fence, when the name is a link to it: "AGENTS.md". */
  writes: string | null;
  /** Why it can't be edited here, or null when it can. */
  refused: string | null;
}

export interface Fence {
  /** The folder every file it offers must really be inside. */
  root: string;
  files: OfferedFile[];
}

/** A file opened for editing: its text, and what a save of it brings back. */
export interface OpenedFile {
  rel: string;
  kind: FileKind;
  /** The real file, absolute. */
  path: string;
  /** Its path inside the fence: `rel`, or the file `rel` links to. */
  writes: string;
  link: boolean;
  text: string;
  /** The SHA-256 of its bytes, which a save must bring back (`was`); for cuddy's own primer, CUDDYS and its. */
  was: string;
  /** The primer only, while he has no copy: the text is cuddy's own, and a save makes his copy at `path`. */
  bundled: boolean;
}

/** A file larger than this isn't edited in a page. */
export const MAX_FILE_BYTES = 1024 * 1024;

/** How many of a project's template files are offered at most. */
const MAX_TEMPLATE_FILES = 200;

const INSTRUCTIONS = ["CLAUDE.md", "AGENTS.md"] as const;
const TEMPLATES_DIR = join(".cuddy", "templates");
const PRIMER = "AGENTS.md";

/** What `was` starts with when the editor showed cuddy's own primer: it can't be a copy's, which is a bare hash. */
const CUDDYS = "cuddy:";

export const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

const inside = (fence: string, real: string): boolean => real.startsWith(fence.endsWith(sep) ? fence : fence + sep);

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Where a name of each kind may really be, by its real file's path inside
 * the fence (which has no link in it), and that rule in words.
 */
const MAY_BE: Readonly<Record<FileKind, { test: (writes: string) => boolean; says: string }>> = {
  config: { test: (w) => w === CONFIG_FILE_NAME, says: "cuddy.yaml itself" },
  instructions: { test: (w) => (INSTRUCTIONS as readonly string[]).includes(w), says: "CLAUDE.md or AGENTS.md at the repo's top" },
  template: { test: (w) => w.startsWith(TEMPLATES_DIR + sep), says: "a file in .cuddy/templates/" },
  primer: { test: (w) => w === PRIMER, says: `${PRIMER} in its own folder` },
};

/** The fence's real folder, the real file `rel` is, and its path there. */
interface Found {
  fence: string;
  real: string;
  writes: string;
  size: number;
}

type Resolved = Found | { refused: string };

/**
 * Where `rel` really is, inside `root`: the file a save writes, or why it
 * can't be (a link to nothing, out of the fence, to a file a name of its
 * kind may not be, or not a file); null when nothing is there. Every link
 * on the way is followed, to judge where it ends.
 */
function resolveIn(root: string, rel: string, kind: FileKind): Resolved | null {
  const at = join(root, rel);
  if (!isThere(at)) return null;
  let fence: string;
  let real: string;
  try {
    fence = realpathSync(root);
  } catch {
    return null;
  }
  try {
    real = realpathSync(at);
  } catch {
    let to = "";
    try {
      to = readlinkSync(at);
    } catch {
      // Not a link: a folder on the way that can't be read.
    }
    return { refused: to ? `${rel} is a link to ${to}, which isn't there.` : `cuddy can't read ${rel}.` };
  }
  if (real !== fence && !inside(fence, real)) return { refused: `${rel} leads out of ${root}, to ${real}: cuddy writes only inside it.` };
  const writes = relative(fence, real);
  if (!MAY_BE[kind].test(writes)) {
    return { refused: `${rel} leads to ${writes === "" ? `${root} itself` : writes}: cuddy edits it here only as ${MAY_BE[kind].says}.` };
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return { refused: `${rel} isn't a file.` };
  return { fence, real, writes, size: st.size };
}

function offered(root: string, rel: string, kind: FileKind): OfferedFile | null {
  const r = resolveIn(root, rel, kind);
  if (r === null) return null;
  if ("refused" in r) return { rel, kind, writes: null, refused: r.refused };
  const refused = r.size > MAX_FILE_BYTES ? `${rel} is over the 1 MB a page edits. Edit it at a desk.` : null;
  return { rel, kind, writes: r.writes === rel ? null : r.writes, refused };
}

/**
 * The project's own templates' files: everything under its
 * `.cuddy/templates/`, by its path in the repo, sorted, at most
 * MAX_TEMPLATE_FILES. Only real folders are walked: `.cuddy` or
 * `.cuddy/templates` as a link is said, and nothing in it offered; a link
 * inside is listed, for resolveIn to judge. A folder cuddy can't read is
 * said, and the rest still offered.
 */
function templateFiles(repo: string): OfferedFile[] {
  const out: OfferedFile[] = [];
  const said = (rel: string, refused: string) => out.push({ rel, kind: "template", writes: null, refused });
  for (const rel of [".cuddy", TEMPLATES_DIR]) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(join(repo, rel));
    } catch {
      return [];
    }
    if (st.isSymbolicLink()) {
      said(rel, `${rel} is a link, so cuddy doesn't edit what's in it.`);
      return out;
    }
    if (!st.isDirectory()) return [];
  }
  const walk = (rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(repo, rel), { withFileTypes: true });
    } catch {
      return void said(rel, `cuddy can't read the folder ${rel}.`);
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (out.length >= MAX_TEMPLATE_FILES) return;
      const child = join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else out.push(offered(repo, child, "template") ?? { rel: child, kind: "template", writes: null, refused: `${child} isn't there any more.` });
    }
  };
  walk(TEMPLATES_DIR);
  return out;
}

/**
 * Single-file fence for a project's config file alone, without walking `CLAUDE.md`, `AGENTS.md`, or
 * `.cuddy/templates/`.
 */
export function projectConfigFence(repo: string): Fence {
  const config = offered(repo, CONFIG_FILE_NAME, "config");
  return { root: repo, files: config ? [config] : [] };
}

/**
 * What a project's page offers: its cuddy.yaml, CLAUDE.md and AGENTS.md
 * (one entry when one links to the other) and its own templates' files.
 */
export function projectFence(repo: string): Fence {
  const files: OfferedFile[] = [];
  const config = offered(repo, CONFIG_FILE_NAME, "config");
  if (config) files.push(config);
  const reached = new Set<string>();
  for (const name of INSTRUCTIONS) {
    const f = offered(repo, name, "instructions");
    if (!f) continue;
    // One linking to the other is the same file: offered once, under the first name, which says what it writes.
    const target = f.writes ?? f.rel;
    if (reached.has(target)) continue;
    reached.add(target);
    files.push(f);
  }
  files.push(...templateFiles(repo));
  return { root: repo, files };
}

/**
 * What the primer template's page offers: AGENTS.md, the one file the
 * primer is made from, in his copy's folder; there whether or not he has a
 * copy yet (without one, it opens cuddy's own text).
 */
export function primerFence(): Fence {
  const folder = primerOverrideFolder();
  return { root: folder, files: [offered(folder, PRIMER, "primer") ?? { rel: PRIMER, kind: "primer", writes: null, refused: null }] };
}

/** Whether he has his own copy of the primer template. */
export const hasPrimerCopy = (fence: Fence): boolean => resolveIn(fence.root, PRIMER, "primer") !== null;

/** The file `rel` as `fence` offers it, refused with why when it doesn't or can't. */
function offeredOrRefuse(fence: Fence, rel: string): OfferedFile {
  const f = fence.files.find((o) => o.rel === rel);
  if (!f) throw new CuddyError(`cuddy doesn't edit ${rel} here.`, "FILE_NOT_OFFERED", { hint: "Its page lists the files it edits." });
  if (f.refused) throw new CuddyError(f.refused, "FILE_REFUSED");
  return f;
}

/** `rel` resolved as it is now, refused with why when it can't be edited; null for the primer when he has no copy. */
function foundNow(fence: Fence, f: OfferedFile): Found | null {
  const r = resolveIn(fence.root, f.rel, f.kind);
  if (r === null) {
    if (f.kind === "primer") return null;
    throw new CuddyError(`${f.rel} isn't there any more.`, "FILE_REFUSED");
  }
  if ("refused" in r) throw new CuddyError(r.refused, "FILE_REFUSED");
  return r;
}

/** cuddy's own primer template, as the editor opens it while he has no copy: a save of it makes his at `path`. */
function cuddysPrimer(fence: Fence): OpenedFile {
  const bytes = readFileSync(PRIMER_TEMPLATE);
  return { rel: PRIMER, kind: "primer", path: join(fence.root, PRIMER), writes: PRIMER, link: false, text: UTF8.decode(bytes), was: CUDDYS + sha256(bytes), bundled: true };
}

/** What the editor says after a refusal that shows what the file holds now: a second Save is his to make, and what it does. */
export const SAVE_AGAIN = "What it holds now is below your text. Saving again writes your text over it.";

const changedSince = (rel: string) => new CuddyError(`${rel} changed since you opened it, so your text wasn't saved over it.`, "FILE_CHANGED", { hint: SAVE_AGAIN });

/** What it means for `rel` that the file couldn't be reached as it was checked, on a save or not. */
function refusalOf(rel: string, err: Unpinned, saving: boolean): CuddyError {
  const nothing = saving ? " Nothing was saved." : "";
  switch (err.why) {
    case "no-proc":
      return new CuddyError(`cuddy edits ${rel} in a page only on Linux, where it can hold each folder open while it reads and saves. Edit it at a desk.`, "FILE_REFUSED");
    case "changed":
      return new CuddyError(`${rel} changed as cuddy saved it, so your text wasn't saved over it.`, "FILE_CHANGED", { hint: SAVE_AGAIN });
    case "gone":
      return new CuddyError(`${rel}, or a folder on its way, isn't there any more.${nothing}`, "FILE_REFUSED");
    case "link":
      return new CuddyError(`${rel}, or a folder on its way, is now a link, which cuddy doesn't follow.${nothing}`, "FILE_REFUSED");
    case "not-file":
      return new CuddyError(`${rel} isn't a file any more.${nothing}`, "FILE_REFUSED");
  }
}

/**
 * Run `f` on the real file `found` names, through its folders held open
 * (pinned-file.ts): a link or a change there since the check is refused,
 * said in words for `rel`; any other failure (a full disk) too, so the
 * page keeps his text.
 */
function pinned<T>(rel: string, found: Found, saving: boolean, f: (folder: PinnedFolder, name: string) => T): T {
  const parts = found.writes.split(sep);
  const name = parts.pop()!;
  try {
    return inPinnedFolder(found.fence, parts, (folder) => f(folder, name));
  } catch (err) {
    if (err instanceof CuddyError) throw err;
    if (err instanceof Unpinned) throw refusalOf(rel, err, saving);
    const why = err instanceof Error ? err.message : String(err);
    throw new CuddyError(saving ? `cuddy couldn't save ${rel}: ${why}. Nothing was saved.` : `cuddy can't read ${rel}: ${why}.`, "FILE_REFUSED");
  }
}

/** The file as read, refused when it is gone. */
function present(rel: string, now: FileNow | null): FileNow {
  if (now === null) throw new CuddyError(`${rel} isn't there any more.`, "FILE_REFUSED");
  return now;
}

/** Its text, refused when it is too large or isn't UTF-8 text. */
function textOf(rel: string, now: FileNow): string {
  if (now.bytes.length > MAX_FILE_BYTES) throw new CuddyError(`${rel} is over the 1 MB a page edits. Edit it at a desk.`, "FILE_REFUSED");
  try {
    return UTF8.decode(now.bytes);
  } catch {
    throw new CuddyError(`${rel} isn't UTF-8 text, so a page can't edit it.`, "FILE_REFUSED");
  }
}

/** Open `rel` for editing, as it is now: resolved again, read whole through its folders, and refused when it isn't UTF-8 text. */
export function openFile(fence: Fence, rel: string): OpenedFile {
  const f = offeredOrRefuse(fence, rel);
  const found = foundNow(fence, f);
  if (found === null) return cuddysPrimer(fence);
  const now = present(rel, pinned(rel, found, false, (folder, name) => readNow(folder, name, MAX_FILE_BYTES)));
  return { rel, kind: f.kind, path: found.real, writes: found.writes, link: found.writes !== rel, text: textOf(rel, now), was: sha256(now.bytes), bundled: false };
}

/**
 * What cuddy's reader makes of a cuddy.yaml's text: null when it takes it,
 * else why not, in its own words (the CuddyError's message and hint, or
 * where the YAML stops parsing).
 */
export function configRefusal(text: string, repo: string): string | null {
  try {
    parseConfig(text, repo);
    return null;
  } catch (err) {
    if (err instanceof YAMLException) return `It isn't YAML cuddy can read: ${err.reason}${err.mark ? ` (line ${err.mark.line + 1}, column ${err.mark.column + 1})` : ""}.`;
    if (err instanceof CuddyError) return [err.message, err.detail?.hint].filter(Boolean).join(" ");
    return `cuddy can't read it: ${err instanceof Error ? err.message : String(err)}.`;
  }
}

/** The text as it would be written: in the line endings the file has (a form sends CRLF). */
export function inFilesEndings(sent: string, current: string): string {
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  return sent.replace(/\r\n|\n/g, eol);
}

export interface SavedFile {
  /** The real file it wrote (or would have), inside the fence. */
  writes: string;
  changed: boolean;
  /** What the page now holds the file at. */
  was: string;
}

export interface SavedFileWithText extends SavedFile {
  /** The exact normalized text on disk matching `was`. */
  text: string;
}

/**
 * Save `text` over `rel`, only over the file he opened (`was`), returning
 * both the save metadata and the exact normalized text written so callers
 * need not re-open the file afterward.
 */
export function saveFileWithText(fence: Fence, rel: string, sent: { text: string; was: string }): SavedFileWithText {
  const f = offeredOrRefuse(fence, rel);
  const found = foundNow(fence, f);
  if (found === null) return copyPrimerWithText(fence, sent);
  return pinned(rel, found, true, (folder, name) => {
    const now = present(rel, readNow(folder, name, MAX_FILE_BYTES));
    const current = textOf(rel, now);
    if (sent.was !== sha256(now.bytes)) throw changedSince(rel);
    const text = inFilesEndings(sent.text, current);
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new CuddyError(`That text is over the 1 MB a page saves. Nothing was saved.`, "FILE_REFUSED");
    if (f.kind === "config") {
      const why = configRefusal(text, fence.root);
      if (why) throw new CuddyError(`cuddy can't read that ${rel}, so it wasn't saved. ${why}`, "CONFIG_INVALID");
    }
    if (text === current) return { writes: found.writes, changed: false, was: sent.was, text: current };
    replaceIn(folder, name, text, now);
    return { writes: found.writes, changed: true, was: sha256(text), text };
  });
}

/**
 * Save `text` over `rel`, only over the file he opened (`was`): resolved
 * again now, refused if it changed since (FILE_CHANGED), and a cuddy.yaml
 * refused unless cuddy's reader takes the new text (CONFIG_INVALID). The
 * real file is written whole, keeping its mode; a link to it stays as it
 * is. It is read, checked and written through its folders held open, and
 * the write goes in only while it is still the file that was read.
 */
export function saveFile(fence: Fence, rel: string, sent: { text: string; was: string }): SavedFile {
  const { writes, changed, was } = saveFileWithText(fence, rel, sent);
  return { writes, changed, was };
}

/**
 * His first save of the primer template: his copy made, in its folder
 * (made too), holding his text, only over the cuddy's own he opened, and
 * never over a copy made meanwhile (in another tab). The same text as
 * cuddy's own makes no copy.
 */
function copyPrimerWithText(fence: Fence, sent: { text: string; was: string }): SavedFileWithText {
  const own = cuddysPrimer(fence);
  if (sent.was !== own.was) throw changedSince(PRIMER);
  const text = inFilesEndings(sent.text, own.text);
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new CuddyError(`That text is over the 1 MB a page saves. Nothing was saved.`, "FILE_REFUSED");
  if (text === own.text) return { writes: PRIMER, changed: false, was: own.was, text: own.text };
  let real: string;
  try {
    mkdirSync(fence.root, { recursive: true });
    real = realpathSync(fence.root);
  } catch (err) {
    throw new CuddyError(`cuddy couldn't make ${fence.root}: ${err instanceof Error ? err.message : String(err)}. Nothing was saved.`, "FILE_REFUSED");
  }
  pinned(PRIMER, { fence: real, real: join(real, PRIMER), writes: PRIMER, size: 0 }, true, (folder, name) => createIn(folder, name, text, 0o644));
  return { writes: PRIMER, changed: true, was: sha256(text), text };
}

export interface CreatedProjectConfig extends SavedFile {
  /** Absolute real path to the newly created `cuddy.yaml`. */
  path: string;
  /** The normalized text written to disk. */
  text: string;
}

function yamlSafeScalar(value: string): string {
  if (/^(?:[a-zA-Z][a-zA-Z0-9._-]*|~\/[a-zA-Z0-9._/-]+)$/.test(value) && !/^(?:true|false|null|yes|no|on|off)$/i.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

/**
 * Minimal, valid `cuddy.yaml` scaffold for a registered project that doesn't
 * have one yet. Always passes `parseConfig(suggestedProjectConfigYaml(name), repo)`.
 */
export function suggestedProjectConfigYaml(name: string): string {
  const safeName = name.trim() || "project";
  return [
    "project:",
    `  name: ${yamlSafeScalar(safeName)}`,
    `  workspaces_dir: ${yamlSafeScalar(`~/workspaces/${safeName}`)}`,
    "  base_branch: main",
    "  max_workspaces: 3",
    "",
    "# Add services below so `cuddy svc start` and per-workspace Caddy URLs manage them:",
    "# services:",
    "#   web:",
    "#     path: .",
    "#     port: 3000",
    "#     start: bun run dev",
    "#     addressable: true",
    "services: {}",
    "",
  ].join("\n");
}

/**
 * Create a missing `cuddy.yaml` inside `repo`, fenced and atomic (parallel to
 * `copyPrimer` + `saveFile`):
 * - Refuses text over MAX_FILE_BYTES (`FILE_REFUSED`) before touching disk.
 * - Validates via `configRefusal(text, repo)` (`CONFIG_INVALID`) before touching disk.
 * - Refuses if `cuddy.yaml` already exists as an unsafe link/non-file (`FILE_REFUSED`).
 * - Pins `realpathSync(repo)` through open folder descriptors (`inPinnedFolder`) and
 *   atomically links the new file into place via `createIn` (concurrent creation raises
 *   `FILE_CHANGED`, non-Linux without `/proc/self/fd` fails closed with `FILE_REFUSED`).
 */
export function createProjectConfig(repo: string, text: string): CreatedProjectConfig {
  const normalized = text.replace(/\r\n/g, "\n");
  if (Buffer.byteLength(normalized, "utf8") > MAX_FILE_BYTES) {
    throw new CuddyError("That text is over the 1 MB a page saves. Nothing was saved.", "FILE_REFUSED");
  }
  const name = CONFIG_FILE_NAME;
  const existing = offered(repo, name, "config");
  if (existing?.refused) {
    throw new CuddyError(existing.refused, "FILE_REFUSED");
  }
  if (existing !== null) {
    throw changedSince(name);
  }
  const why = configRefusal(normalized, repo);
  if (why) {
    throw new CuddyError(`cuddy can't read that ${name}, so it wasn't saved. ${why}`, "CONFIG_INVALID");
  }
  let real: string;
  try {
    real = realpathSync(repo);
  } catch (err) {
    throw new CuddyError(
      `cuddy couldn't open ${repo}: ${err instanceof Error ? err.message : String(err)}. Nothing was saved.`,
      "FILE_REFUSED",
    );
  }
  const path = join(real, name);
  pinned(name, { fence: real, real: path, writes: name, size: 0 }, true, (folder, file) =>
    createIn(folder, file, normalized, 0o644),
  );
  return { writes: name, path, text: normalized, was: sha256(normalized), changed: true };
}

/**
 * Back to cuddy's own primer template: his copy deleted, only while it
 * still holds the text he was shown (`was`). False when he had none.
 */
export function dropPrimerCopy(fence: Fence, was: string): boolean {
  const f = offeredOrRefuse(fence, PRIMER);
  const found = foundNow(fence, f);
  if (found === null) return false;
  return pinned(PRIMER, found, true, (folder, name) => {
    const now = readNow(folder, name, MAX_FILE_BYTES);
    if (now === null) return false;
    if (sha256(now.bytes) !== was) {
      throw new CuddyError("Your copy changed since you opened it, so it wasn't deleted.", "FILE_CHANGED", { hint: "Edit shows what it holds now. Go back again if you still want cuddy's own." });
    }
    removeIn(folder, name, now);
    return true;
  });
}
