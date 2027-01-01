/**
 * The Side Panel's file drawer: a slide-over above the Terminal / Threads
 * panes (which keep their scroll and state underneath) showing a file an
 * agent mentioned — code with a line gutter, scrolled to and highlighting
 * the target line or range; an image; or a plain note on why it can't be
 * shown (remote host, secret, missing, binary).
 *
 * Markdown, JSON, CSV / TSV and SVG files also have a Preview beside their
 * Raw text: the markdown drawn (a file it names opens here, and Back returns
 * to it), the JSON re-indented, the rows as a table, the picture. Every
 * preview is built node by node with text nodes; nothing from a file is ever
 * parsed as HTML.
 *
 * Everything is fetched from the hub with the bearer token in a header,
 * never the URL; an image arrives as a blob shown through an object URL
 * (so an SVG's scripts never run) that is revoked when the drawer closes.
 */
import { renderMarkdownDom } from "../../src/core/markdown";
import { extractFileLinks, formatFileLocation, markdownFileTarget, segmentFileLinks, type FileLink } from "./file-links";
import type { ShotHub } from "./thread-shots";

/** What to open: a location, and the session or folder a relative path belongs to. */
export interface FileOpenRequest {
  path: string;
  line?: number;
  endLine?: number;
  session?: string | null;
  base?: string | null;
}

interface PreviewBase {
  ok: true;
  path: string;
  displayPath: string;
  sizeBytes: number;
}
type ImageFile = PreviewBase & { kind: "image"; mime: string };
type TextFile = PreviewBase & {
  kind: "text";
  language: string | null;
  startLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
  line: number | null;
  endLine: number | null;
};
type FilePreview = ImageFile | (PreviewBase & { kind: "binary" }) | TextFile;
interface PreviewError {
  ok: false;
  code?: string;
  error?: string;
  message?: string;
}

/** The size `full=1` still reads whole (core/file-preview.ts PREVIEW_FULL_MAX_BYTES). */
const FULL_MAX_BYTES = 1024 * 1024;

const NOTICE_TITLE: Record<string, string> = {
  REMOTE_HOST: "On another machine",
  SECRET: "Blocked: may hold secrets",
  OUTSIDE_ROOTS: "Outside cuddy's folders",
  NOT_FOUND: "File not found",
  AMBIGUOUS: "More than one match",
  NOT_A_FILE: "That's a folder",
  unauthorized: "Not connected",
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** `L151–171`, `L151`, or "" when no line was asked for. */
export function formatLineRange(line?: number | null, endLine?: number | null): string {
  if (!line) return "";
  return endLine && endLine > line ? `L${line}–${endLine}` : `L${line}`;
}

/** `src/core/` and `sessions.ts` from `src/core/sessions.ts`. */
export function splitDisplayPath(p: string): { dir: string; name: string } {
  const cut = p.lastIndexOf("/");
  return cut === -1 ? { dir: "", name: p } : { dir: p.slice(0, cut + 1), name: p.slice(cut + 1) };
}

// ── Light syntax tint: one line at a time, by regex; never parsed, never innerHTML ──

export type TintKind = "com" | "str" | "kw" | "num" | null;
const KEYWORDS = new Set(
  (
    "import export from as default const let var function return if else for while do switch case break continue " +
    "new class extends implements interface type enum async await yield try catch finally throw typeof instanceof in of " +
    "void null undefined true false this super public private protected readonly static def elif pass lambda None True False " +
    "fn pub mut impl struct use mod match package func go defer select chan map"
  ).split(" "),
);
const HASH_COMMENT = new Set(["python", "ruby", "shell", "yaml", "toml"]);

/** A line split into tinted runs: comments, strings, keywords, numbers, and plain text. */
export function tintLine(text: string, language: string | null): { kind: TintKind; text: string }[] {
  if (language === null || language === "markdown") return [{ kind: null, text }];
  const comment = HASH_COMMENT.has(language) ? String.raw`#.*$` : String.raw`\/\/.*$|\/\*.*?(?:\*\/|$)|^\s*\*.*$|<!--.*?(?:-->|$)`;
  const re = new RegExp(
    String.raw`(${comment})|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|\`(?:[^\`\\]|\\.)*\`?)|\b(\d[\d_]*(?:\.\d+)?)\b|(?<![\w$-])([A-Za-z_]\w*)(?![\w$-])`,
    "g",
  );
  const out: { kind: TintKind; text: string }[] = [];
  let at = 0;
  const push = (kind: TintKind, t: string) => {
    if (!t) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === kind) prev.text += t;
    else out.push({ kind, text: t });
  };
  for (const m of text.matchAll(re)) {
    const kind: TintKind = m[1] ? "com" : m[2] ? "str" : m[3] ? "num" : KEYWORDS.has(m[4]) ? "kw" : null;
    push(null, text.slice(at, m.index));
    push(kind, m[0]);
    at = m.index + m[0].length;
  }
  push(null, text.slice(at));
  return out;
}

// ── Thread bodies: markdown with file chips ──

/** Where a chip points: a path and the lines to show. */
export type FileTarget = Pick<FileLink, "path" | "line" | "endLine">;

/**
 * How a chip's path was written: as a `[label](target)` link, which a
 * markdown file means relative to its own folder, or mentioned in prose or a
 * code span, which reads relative to the session like any agent message.
 */
export type FileChipSource = "link" | "mention";

/** A button showing `label` that hands `target` to `open` on a real click. */
function fileChip(doc: Document, label: string, { path, line, endLine }: FileTarget, open: (target: FileTarget) => void): HTMLButtonElement {
  const target: FileTarget = { path, ...(line !== undefined && { line }), ...(endLine !== undefined && { endLine }) };
  const chip = doc.createElement("button");
  chip.type = "button";
  chip.className = "file-ref-chip";
  chip.textContent = label;
  chip.title = `Open ${formatFileLocation(target.path, target.line, target.endLine)}`;
  chip.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    open(target);
  });
  return chip;
}

/**
 * `text` drawn as markdown (no HTML is parsed), each file location a chip
 * that calls `open`: a path in prose, a code span that is a path and
 * nothing else (`` `src/x.ts:12` ``), and a `[label](file://…)` link. Other
 * code spans stay code.
 */
export function renderThreadMarkdown(doc: Document, text: string, open: (target: FileTarget, source: FileChipSource) => void): Node[] {
  const mention = (target: FileTarget) => open(target, "mention");
  return renderMarkdownDom(doc, text, {
    text: (run) => {
      const segs = segmentFileLinks(run);
      if (!segs.some((seg) => seg.kind === "file")) return null;
      return segs.map((seg) => (seg.kind === "text" ? doc.createTextNode(seg.text) : fileChip(doc, seg.text, seg.link, mention)));
    },
    code: (code) => {
      const [link, more] = extractFileLinks(code);
      return link && !more && link.start === 0 && link.end === code.length ? fileChip(doc, code, link, mention) : null;
    },
    fileLink: (label, target) => {
      const link = markdownFileTarget(label, target);
      return link ? fileChip(doc, label, link, (t) => open(t, "link")) : null;
    },
  });
}

// ── Previews: which files have one, and the pure parts of drawing them ──

/** A file's rich view beside its raw text. */
export type PreviewFormat = "markdown" | "json" | "csv" | "tsv" | "svg";

const FORMAT_OF_EXTENSION: Readonly<Record<string, PreviewFormat>> = {
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".json": "json",
  ".csv": "csv",
  ".tsv": "tsv",
  ".svg": "svg",
};

/**
 * The preview `path` has, or null for a file shown only as text. `.jsonc`
 * (which the hub also calls `json`) has none: pretty-printing would have to
 * drop its comments.
 */
export function previewFormatOf(path: string, language: string | null): PreviewFormat | null {
  const ext = /\.[^./]*$/.exec(path)?.[0].toLowerCase() ?? "";
  return FORMAT_OF_EXTENSION[ext] ?? (language === "markdown" ? "markdown" : null);
}

const JSON_SPACE = new Set([" ", "\t", "\n", "\r"]);

/**
 * `text` re-indented two spaces deep when it is valid JSON, else null. Its
 * tokens are copied as written rather than parsed and printed again, so a
 * number past 2^53, a duplicate key or an escape reads exactly as in the file.
 */
export function prettyJson(text: string): string | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  let out = "";
  let depth = 0;
  const newline = () => `\n${"  ".repeat(depth)}`;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (JSON_SPACE.has(c)) continue;
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (JSON_SPACE.has(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") {
        out += c + text[j];
        i = j;
      } else {
        depth += 1;
        out += c + newline();
      }
    } else if (c === "}" || c === "]") {
      depth -= 1;
      out += newline() + c;
    } else if (c === ",") out += `,${newline()}`;
    else if (c === ":") out += ": ";
    else out += c;
  }
  return out;
}

/**
 * Rows of delimiter-separated `text` as RFC 4180 reads them: a field that
 * opens with a double quote may hold the delimiter, line breaks, and `""`
 * for one quote; CRLF and LF both end a row. Lenient as a spreadsheet is: a
 * quote inside an unquoted field is kept as text, an unclosed quote runs to
 * the end, and a final line break ends the last row instead of adding one.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (c === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldStart = true;
    } else {
      field += c;
      fieldStart = false;
    }
  }
  if (row.length > 0 || !fieldStart) rows.push([...row, field]);
  return rows;
}

/** A markdown file's leading `---` block (the YAML notes and skills carry) apart from its body; `meta` is null when it has none. */
export function splitFrontmatter(text: string): { meta: string | null; body: string } {
  const m = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(text);
  return m ? { meta: m[1] ?? "", body: text.slice(m[0].length) } : { meta: null, body: text };
}

/** Data rows, columns, and total rendered cells a CSV / TSV preview draws; Raw shows the rest. */
export const TABLE_PREVIEW_ROWS = 500;
export const TABLE_PREVIEW_COLS = 50;
export const TABLE_PREVIEW_CELLS = 10_000;

export const JSON_RAW_NOTE = "Showing raw — file is truncated or not valid JSON";
const TABLE_RAW_NOTE = "Showing raw — the table needs the file from its first line";
const MARKDOWN_RAW_NOTE = "Showing raw — preview needs the file from its first line";

// ── The drawer ──

export interface FileDrawer {
  open(req: FileOpenRequest): void;
  close(): void;
  isOpen(): boolean;
}

type ViewMode = "preview" | "raw";
interface Scroll {
  top: number;
  left: number;
}
/** A drawn view, and for code the row to bring into sight. */
interface View {
  node: HTMLElement;
  target: HTMLElement | null;
}
/** A file's views, drawn on first show: Raw always, Preview when the file has one. */
interface Draws {
  raw: () => View;
  preview?: () => View;
}
/** How the shown file was asked for: enough to load it again, as it was, when Back returns to it. */
interface Visit {
  req: FileOpenRequest;
  /** Original folder context for prose/code file mentions (never overwritten when following a relative markdown link). */
  mentionBase: string | null | undefined;
  full: boolean;
  /** Preview or Raw as chosen or defaulted; a file with no preview shows Raw whatever this says. */
  mode: ViewMode;
}
interface LoadOpts {
  full?: boolean;
  /** Keep the current document visible while reloading it (true ONLY for "Show full file", never Back/navigation). */
  retainBody?: boolean;
  mentionBase?: string | null;
  mode?: ViewMode;
  /** Where to put the reader: wins over scrolling to the target line. */
  scroll?: Scroll;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Lines as code, numbered from `startLine` in a gutter (none when null), the rows `mark` spans highlighted. */
function drawCode(rows: readonly string[], language: string | null, startLine: number | null, mark: { from: number; to: number } | null): View {
  const code = el("div", "fd-code");
  code.dataset.language = language ?? "plain";
  let target: HTMLElement | null = null;
  for (const [i, text] of rows.entries()) {
    const row = el("div", "fd-line");
    if (startLine !== null) {
      const n = startLine + i;
      if (mark && n >= mark.from && n <= mark.to) {
        row.classList.add("is-target");
        if (n === mark.from) row.classList.add("is-first");
        if (n === mark.to) row.classList.add("is-last");
        target ??= row;
      }
      row.append(el("span", "fd-ln", String(n)));
    }
    const src = el("span", "fd-src");
    if (text === "") src.textContent = " ";
    for (const run of tintLine(text, language)) {
      src.append(run.kind ? el("span", `tk-${run.kind}`, run.text) : document.createTextNode(run.text));
    }
    row.append(src);
    code.append(row);
  }
  return { node: code, target };
}

const previewNote = (text: string) => el("p", "fd-preview-note", text);

/** `view` under a one-line note saying why it is what it is. */
function noted(note: string, view: View): View {
  const box = el("div", "fd-noted");
  box.append(previewNote(note), view.node);
  return { node: box, target: view.target };
}

/** The first row as a sticky header over bounded rows & columns (within TABLE_PREVIEW_CELLS), every row padded to the shown width. */
function drawTable(rows: readonly (readonly string[])[]): View {
  const [head = [], ...data] = rows;
  const maxCols = rows.slice(0, TABLE_PREVIEW_ROWS + 1).reduce((n, r) => Math.max(n, r.length), head.length);
  const columns = Math.min(maxCols, TABLE_PREVIEW_COLS);
  const rowBudget = Math.min(TABLE_PREVIEW_ROWS, Math.max(1, Math.floor(TABLE_PREVIEW_CELLS / Math.max(1, columns))));
  const shown = data.slice(0, rowBudget);
  const tr = (tag: "th" | "td", cells: readonly string[]) => {
    const row = el("tr");
    for (let k = 0; k < columns; k++) row.append(el(tag, undefined, cells[k] ?? ""));
    return row;
  };
  const thead = el("thead");
  thead.append(tr("th", head));
  const tbody = el("tbody");
  for (const r of shown) tbody.append(tr("td", r));
  const table = el("table", "fd-preview-table");
  table.append(thead, tbody);
  const box = el("div", "fd-preview-grid");
  const clippedRows = data.length > shown.length;
  const clippedCols = maxCols > columns;
  if (clippedRows || clippedCols) {
    const parts: string[] = [];
    if (clippedRows) parts.push(`${shown.length.toLocaleString("en-US")} of ${data.length.toLocaleString("en-US")} rows`);
    if (clippedCols) parts.push(`${columns.toLocaleString("en-US")} of ${maxCols.toLocaleString("en-US")} columns`);
    box.append(previewNote(`Showing the first ${parts.join(" and ")} — Raw shows them all`));
  }
  box.append(table);
  return { node: box, target: null };
}

/** Markdown as a page: a frontmatter block kept apart and plain, the rest drawn with file chips handed to `open`. */
function drawMarkdown(text: string, open: (target: FileTarget, source: FileChipSource) => void): View {
  const { meta, body } = splitFrontmatter(text);
  const page = el("div", "md-body fd-preview-md");
  if (meta !== null) page.append(el("pre", "fd-preview-meta", meta));
  page.append(...renderThreadMarkdown(document, body, open));
  return { node: page, target: null };
}

/** An image at object URL `url`, with its size, kind and an Open-in-tab link beneath. */
function drawImage(p: ImageFile, url: string): HTMLElement {
  const frame = el("figure", "fd-image");
  const img = el("img", "fd-img");
  img.alt = p.displayPath;
  const meta = el("figcaption", "fd-image-meta");
  const dims = el("span", "fd-dims", formatBytes(p.sizeBytes));
  const openTab = el("a", "fd-btn fd-open-tab", "Open in tab ↗");
  openTab.href = url;
  openTab.target = "_blank";
  openTab.rel = "noopener";
  meta.append(dims, openTab);
  img.addEventListener("load", () => {
    dims.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${formatBytes(p.sizeBytes)} · ${p.mime}`;
  });
  img.src = url;
  frame.append(img, meta);
  return frame;
}

/** A whole file's text as lines, a final line break ending the last line as the hub counts them. */
const linesOf = (text: string): string[] => {
  const t = text.replace(/\r\n?/g, "\n");
  return (t.endsWith("\n") ? t.slice(0, -1) : t).split("\n");
};

/**
 * Mount the drawer inside `host` (the panel's main area, so the header and
 * tabs stay visible). `hub` is read on each open so a reconnect or new
 * token is picked up.
 */
export function createFileDrawer(
  host: HTMLElement,
  opts: {
    hub: () => ShotHub | null;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  },
): FileDrawer {
  const doFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));

  const root = el("section", "file-drawer");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "File viewer");
  root.setAttribute("aria-hidden", "true");
  root.inert = true;
  // The drawer itself takes focus on open, so Esc works at once without a focus ring on a button the mouse never touched.
  root.tabIndex = -1;

  const head = el("header", "fd-head");
  const back = el("button", "fd-btn fd-back", "← Back");
  back.type = "button";
  back.title = "Back (Esc)";
  const title = el("div", "fd-title");
  const nameEl = el("span", "fd-name");
  const dirEl = el("span", "fd-dir");
  title.append(nameEl, dirEl);
  const rangeEl = el("span", "fd-range");
  const toggle = el("div", "fd-mode-toggle");
  toggle.setAttribute("role", "group");
  toggle.setAttribute("aria-label", "Show as");
  toggle.hidden = true;
  const modeButtons = (["preview", "raw"] as const).map((mode) => {
    const b = el("button", "fd-mode", mode === "preview" ? "Preview" : "Raw");
    b.type = "button";
    b.dataset.mode = mode;
    b.setAttribute("aria-pressed", "false");
    return b;
  });
  toggle.append(...modeButtons);
  const copy = el("button", "fd-btn fd-copy", "Copy path");
  copy.type = "button";
  const close = el("button", "fd-btn fd-close", "✕");
  close.type = "button";
  close.setAttribute("aria-label", "Close file viewer");
  head.append(back, title, rangeEl, toggle, copy, close);

  const bar = el("div", "fd-bar");
  bar.hidden = true;
  const body = el("div", "fd-body");
  root.append(head, bar, body);
  host.append(root);

  /** The file on show, its views once drawn (kept, so Preview ↔ Raw neither fetches nor draws again), and where each was left. */
  let shown: (Visit & { draws: Draws | null; views: Partial<Record<ViewMode, { node: HTMLElement; scroll: Scroll }>> }) | null = null;
  /** Files a chip in a preview led away from, the latest last: Back returns to it. */
  let trail: (Visit & { scroll: Scroll })[] = [];
  let copyText = "";
  let seq = 0;
  let abort: AbortController | null = null;
  let objectUrl: string | null = null;
  let returnFocus: HTMLElement | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const revoke = () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  };

  const scrollNow = (): Scroll => ({ top: body.scrollTop, left: body.scrollLeft });
  const modeOf = (s: NonNullable<typeof shown>): ViewMode => (s.mode === "preview" && s.draws?.preview ? "preview" : "raw");

  const setHeader = (displayPath: string, line?: number | null, endLine?: number | null) => {
    const { dir, name } = splitDisplayPath(displayPath);
    nameEl.textContent = name;
    // Isolated so the right-to-left overflow (which keeps the folder nearest the file visible) can't reorder the slashes.
    dirEl.replaceChildren(el("bdi", undefined, dir));
    title.title = displayPath;
    const range = formatLineRange(line, endLine);
    rangeEl.textContent = range;
    rangeEl.hidden = range === "";
    copyText = formatFileLocation(displayPath, line ?? undefined, endLine ?? undefined);
  };

  const showNotice = (heading: string, detail: string, tone: "warn" | "info" = "warn") => {
    if (shown) shown.draws = null;
    toggle.hidden = true;
    bar.hidden = true;
    body.replaceChildren();
    const box = el("div", "fd-notice");
    box.dataset.tone = tone;
    box.append(el("strong", "fd-notice-title", heading), el("p", "fd-notice-text", detail));
    body.append(box);
    root.dataset.view = "notice";
  };

  const scrollToTarget = (t: HTMLElement) => {
    requestAnimationFrame(() => {
      const top = Math.max(0, t.getBoundingClientRect().top - body.getBoundingClientRect().top - Math.max(24, body.clientHeight / 3));
      // Jump most of a long way at once, then glide the last screen, so a far target is reached quickly yet visibly.
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        body.scrollTop = top;
        return;
      }
      body.scrollTop = Math.max(0, top - body.clientHeight);
      body.scrollTo({ top, behavior: "smooth" });
    });
  };

  /** Put the shown file's current view in the body, drawing it the first time, at `scroll` or else where the reader left it. */
  const showView = (scroll?: Scroll) => {
    if (!shown?.draws) return;
    const mode = modeOf(shown);
    for (const b of modeButtons) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    let view = shown.views[mode];
    let target: HTMLElement | null = null;
    if (!view) {
      const drawn = (shown.draws[mode] ?? shown.draws.raw)();
      target = drawn.target;
      view = shown.views[mode] = { node: drawn.node, scroll: { top: 0, left: 0 } };
    }
    body.replaceChildren(view.node);
    const at = scroll ?? view.scroll;
    body.scrollTop = at.top;
    body.scrollLeft = at.left;
    if (target && !scroll) scrollToTarget(target);
  };

  /** Show the file through `draws`, with the Preview | Raw toggle when it has a preview. */
  const present = (draws: Draws, scroll?: Scroll) => {
    if (!shown) return;
    shown.draws = draws;
    shown.views = {};
    toggle.hidden = !draws.preview;
    showView(scroll);
  };

  /** Open what a chip in a markdown preview of `docPath` names, here, remembering the preview so Back returns to it. */
  const follow = (docPath: string) => (target: FileTarget, source: FileChipSource) => {
    if (!shown) return;
    const mentionBase = shown.mentionBase;
    trail.push({ req: shown.req, mentionBase, full: shown.full, mode: shown.mode, scroll: scrollNow() });
    const base = source === "link" ? splitDisplayPath(docPath).dir : mentionBase;
    void load({ ...target, session: shown.req.session, base }, { mentionBase });
    root.focus({ preventScroll: true });
  };

  /** The file's preview, a note on why it has none this time, or null for a file shown only as text. */
  const previewOf = (p: TextFile): { draw: () => View } | { note: string } | null => {
    const format = previewFormatOf(p.path, p.language);
    if (format === "markdown") {
      // A mid-file window may start inside a fenced code block or frontmatter, which would misparse every block after it.
      if (p.startLine > 1) return { note: MARKDOWN_RAW_NOTE };
      return { draw: () => drawMarkdown(p.content, follow(p.path)) };
    }
    if (format === "json") {
      const pretty = p.truncated ? null : prettyJson(p.content);
      if (pretty === null) return { note: JSON_RAW_NOTE };
      return {
        draw: () => {
          const view = drawCode(pretty.split("\n"), "json", null, null);
          view.node.classList.add("fd-preview-json");
          return view;
        },
      };
    }
    if (format === "csv" || format === "tsv") {
      // A window that starts mid-file has no header row and may begin inside a quoted field.
      if (p.startLine > 1) return { note: TABLE_RAW_NOTE };
      return { draw: () => drawTable(parseDelimited(p.content, format === "csv" ? "," : "\t")) };
    }
    return null;
  };

  const renderText = (p: TextFile, o: LoadOpts) => {
    const rows = p.content === "" && p.totalLines === 0 ? [] : p.content.split("\n");
    if (rows.length === 0) {
      showNotice("Empty file", `${p.displayPath} has no content.`, "info");
      return;
    }
    root.dataset.view = "text";
    bar.hidden = !p.truncated;
    if (p.truncated) {
      const span = `Lines ${p.startLine}–${p.startLine + rows.length - 1} of ${p.totalLines} · ${formatBytes(p.sizeBytes)}`;
      bar.replaceChildren(el("span", "fd-bar-text", span));
      if (p.sizeBytes <= FULL_MAX_BYTES) {
        const full = el("button", "fd-btn fd-full", "Show full file");
        full.type = "button";
        full.addEventListener("click", (e) => {
          if (!e.isTrusted || !shown) return;
          // Lines shown from line 1 are the full file's first lines too, so the reader stays where they are.
          void load(shown.req, {
            full: true,
            retainBody: true,
            mentionBase: shown.mentionBase,
            mode: shown.mode,
            scroll: p.startLine === 1 ? scrollNow() : undefined,
          });
        });
        bar.append(full);
      } else {
        bar.append(el("span", "fd-bar-note", "Too large to show whole"));
      }
    }
    const mark = p.line ? { from: p.line, to: p.endLine ?? p.line } : null;
    const raw = () => drawCode(rows, p.language, p.startLine, mark);
    const preview = previewOf(p);
    if (preview === null) present({ raw }, o.scroll);
    else if ("note" in preview) present({ raw: () => noted(preview.note, raw()) }, o.scroll);
    else present({ raw, preview: preview.draw }, o.scroll);
  };

  const renderImage = async (p: ImageFile, req: FileOpenRequest, mine: number, hub: ShotHub, o: LoadOpts) => {
    body.replaceChildren(el("div", "fd-loading", "Loading image…"));
    root.dataset.view = "image";
    bar.hidden = true;
    const res = await doFetch(`${hub.base}/chrome/file/raw?${query(req, false)}`, {
      headers: { Authorization: `Bearer ${hub.token}` },
      signal: abort?.signal,
    });
    if (mine !== seq) return;
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as PreviewError | null;
      showNotice(NOTICE_TITLE[err?.code ?? ""] ?? "Image unavailable", err?.error ?? `HTTP ${res.status}`);
      return;
    }
    const blob = await res.blob();
    if (mine !== seq) return;
    // An SVG's source is its Raw view, read from the bytes already here; the picture stays an <img>, so its scripts never run.
    const source = previewFormatOf(p.path, null) === "svg" && blob.size <= FULL_MAX_BYTES ? await blob.text() : null;
    if (mine !== seq) return;
    revoke();
    objectUrl = URL.createObjectURL(blob);
    const picture = drawImage(p, objectUrl);
    if (source === null) {
      body.replaceChildren(picture);
      return;
    }
    const mark = req.line ? { from: req.line, to: req.endLine && req.endLine > req.line ? req.endLine : req.line } : null;
    present({ preview: () => ({ node: picture, target: null }), raw: () => drawCode(linesOf(source), "xml", 1, mark) }, o.scroll);
  };

  const query = (req: FileOpenRequest, full: boolean) => {
    const q = new URLSearchParams({ path: req.path });
    if (req.session) q.set("session", req.session);
    if (req.base) q.set("base", req.base);
    if (req.line) q.set("line", String(req.line));
    if (req.endLine) q.set("endLine", String(req.endLine));
    if (full) q.set("full", "1");
    return q.toString();
  };

  const syncBack = () => {
    const prev = trail[trail.length - 1];
    back.title = prev ? `Back to ${splitDisplayPath(prev.req.path).name} (Esc)` : "Back (Esc)";
  };

  /**
   * Fetch and show `req`. Opened without a line it shows its Preview when it
   * has one; with a line, Raw, so the gutter and the highlighted target are
   * there at once. `o.mode` keeps a choice already made.
   */
  async function load(req: FileOpenRequest, o: LoadOpts = {}): Promise<void> {
    const full = o.full ?? false;
    const mentionBase = "mentionBase" in o ? o.mentionBase : req.base;
    const mine = ++seq;
    abort?.abort();
    abort = new AbortController();
    revoke();
    shown = { req, mentionBase, full, mode: o.mode ?? (req.line ? "raw" : "preview"), draws: null, views: {} };
    syncBack();
    setHeader(req.path, req.line, req.endLine);
    const hub = opts.hub();
    if (!hub) {
      showNotice("Not connected", "Connect the Side Panel to cuddy to open files.");
      return;
    }
    // Keep the current document visible ONLY when expanding it via "Show full file"; navigating to another file or Back clears it immediately.
    if (!o.retainBody) {
      toggle.hidden = true;
      body.replaceChildren(el("div", "fd-loading", "Loading…"));
    }
    root.dataset.view = "loading";
    try {
      const res = await doFetch(`${hub.base}/chrome/file?${query(req, full)}`, {
        headers: { Authorization: `Bearer ${hub.token}` },
        signal: abort.signal,
      });
      const payload = (await res.json().catch(() => null)) as FilePreview | PreviewError | null;
      if (mine !== seq) return;
      if (!payload || !payload.ok) {
        const err = payload as PreviewError | null;
        const code = err?.code ?? (res.status === 401 ? "unauthorized" : "");
        showNotice(NOTICE_TITLE[code] ?? "Can't show this file", err?.error ?? err?.message ?? `HTTP ${res.status}`, code === "REMOTE_HOST" ? "info" : "warn");
        return;
      }
      const line = payload.kind === "text" ? payload.line : req.line;
      const endLine = payload.kind === "text" ? payload.endLine : req.endLine;
      setHeader(payload.displayPath, line, endLine);
      if (payload.kind === "text") renderText(payload, o);
      else if (payload.kind === "image") await renderImage(payload, req, mine, hub, o);
      else showNotice("Binary file", `${payload.displayPath} is binary (${formatBytes(payload.sizeBytes)}), so it isn't shown here.`, "info");
    } catch (err) {
      if (mine !== seq || (err instanceof DOMException && err.name === "AbortError")) return;
      showNotice("Couldn't reach cuddy", err instanceof Error ? err.message : String(err));
    }
  }

  const hide = () => {
    if (!shown) return;
    shown = null;
    trail = [];
    syncBack();
    seq += 1;
    abort?.abort();
    abort = null;
    revoke();
    toggle.hidden = true;
    delete root.dataset.open;
    root.setAttribute("aria-hidden", "true");
    root.inert = true;
    body.replaceChildren();
    returnFocus?.focus();
    returnFocus = null;
  };

  /** Back to the file a preview's chip led away from, as it was left; with none, close. */
  const goBack = () => {
    const prev = trail.pop();
    if (!prev) {
      hide();
      return;
    }
    void load(prev.req, prev);
  };

  back.addEventListener("click", (e) => {
    if (e.isTrusted) goBack();
  });
  close.addEventListener("click", (e) => {
    if (e.isTrusted) hide();
  });
  for (const b of modeButtons) {
    b.addEventListener("click", (e) => {
      if (!e.isTrusted || !shown?.draws?.preview) return;
      const from = modeOf(shown);
      const to = b.dataset.mode === "preview" ? "preview" : "raw";
      if (to === from) return;
      const left = shown.views[from];
      if (left) left.scroll = scrollNow();
      shown.mode = to;
      showView();
    });
  }
  copy.addEventListener("click", (e) => {
    if (!e.isTrusted || !copyText) return;
    void navigator.clipboard.writeText(copyText).then(
      () => {
        copy.textContent = "Copied";
        copy.dataset.done = "true";
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copy.textContent = "Copy path";
          delete copy.dataset.done;
        }, 1_200);
      },
      () => {
        copy.textContent = "Copy failed";
      },
    );
  });
  document.addEventListener(
    "keydown",
    (e) => {
      // The screenshot lightbox sits above the drawer and handles its own Esc first.
      if (!shown || e.key !== "Escape" || !e.isTrusted || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      goBack();
    },
    true,
  );

  return {
    open(req) {
      if (!shown) returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      trail = [];
      root.dataset.open = "true";
      root.setAttribute("aria-hidden", "false");
      root.inert = false;
      root.focus({ preventScroll: true });
      void load(req);
    },
    close: hide,
    isOpen: () => shown !== null,
  };
}
