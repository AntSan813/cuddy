/**
 * The file drawer's Preview | Raw views, extension/src/file-drawer.ts:
 * - the pure parts: which files have a preview, JSON re-indented token for
 *   token, CSV / TSV read as RFC 4180 does, a markdown file's frontmatter;
 * - the drawer itself, run in tests/fake-dom.ts against a recording fetch:
 *   the default mode (Preview, or Raw when opened at a line), toggling with
 *   no fetch and no redraw, each mode's scroll, chips in a markdown preview
 *   opening their file here and Back / Esc returning, Show full file
 *   re-drawing the preview, JSON and table fallbacks, SVG kept an <img>
 *   with its source as Raw and its object URL revoked, and no markup from
 *   any file ever becoming an element.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createFileDrawer,
  JSON_RAW_NOTE,
  parseDelimited,
  prettyJson,
  previewFormatOf,
  splitFrontmatter,
  TABLE_PREVIEW_CELLS,
  TABLE_PREVIEW_COLS,
  TABLE_PREVIEW_ROWS,
  type FileOpenRequest,
} from "../extension/src/file-drawer";
import { FakeDocument, FakeElement } from "./fake-dom";

describe("previewFormatOf", () => {
  test.each([
    ["docs/guide.md", null, "markdown"],
    ["README.MD", null, "markdown"],
    ["page.mdx", "markdown", "markdown"],
    ["notes.markdown", null, "markdown"],
    ["package.json", "json", "json"],
    ["data/rows.csv", null, "csv"],
    ["data/rows.tsv", null, "tsv"],
    ["logo.svg", "xml", "svg"],
  ] as const)("%s is %s", (path, language, format) => expect(previewFormatOf(path, language)).toBe(format));

  test.each([
    ["src/app.ts", "typescript"],
    ["tsconfig.jsonc", "json"],
    ["main.py", "python"],
    ["Makefile", null],
    [".env.example", null],
    ["shot.png", null],
  ] as const)("%s has none", (path, language) => expect(previewFormatOf(path, language)).toBeNull());

  test("the hub's markdown language counts when the extension is unusual", () => {
    expect(previewFormatOf("notes/today.mkd", "markdown")).toBe("markdown");
  });
});

describe("prettyJson", () => {
  test("re-indents two spaces deep, empty containers kept closed", () => {
    expect(prettyJson('{"a":1,"b":[true,null,{"c":"x"}],"d":{},"e":[ ]}')).toBe(
      ['{', '  "a": 1,', '  "b": [', "    true,", "    null,", "    {", '      "c": "x"', "    }", "  ],", '  "d": {},', '  "e": []', "}"].join("\n"),
    );
  });

  test("ordinary JSON comes out as JSON.stringify(…, null, 2) would print it", () => {
    const src = '{ "name":"cuddy", "tags":["a","b"], "n": -1.5e3, "deep": {"x": [ [], {"y": [1,2]} ]} }';
    const ordinary = '{"name":"cuddy","tags":["a","b"],"n":-1500,"deep":{"x":[[],{"y":[1,2]}]}}';
    expect(prettyJson(ordinary)).toBe(JSON.stringify(JSON.parse(ordinary), null, 2));
    expect(prettyJson(src)?.split("\n")).toHaveLength(JSON.stringify(JSON.parse(src), null, 2).split("\n").length);
  });

  test("tokens are copied as written: big numbers, duplicate keys, escapes and punctuation inside strings", () => {
    const out = prettyJson('{"id":12345678901234567890,"id":1.50,"s":"say \\"hi\\", {x: [y]}\\\\","u":"\\u00e9"}') as string;
    expect(out).toContain('"id": 12345678901234567890,');
    expect(out).toContain('"id": 1.50,');
    expect(out).toContain('"s": "say \\"hi\\", {x: [y]}\\\\",');
    expect(out).toContain('"u": "\\u00e9"');
  });

  test("not JSON, or cut short, is null; a bare value stays itself", () => {
    expect(prettyJson('{"a": 1,')).toBeNull();
    expect(prettyJson("{a: 1}")).toBeNull();
    expect(prettyJson("// comment\n{}")).toBeNull();
    expect(prettyJson("")).toBeNull();
    expect(prettyJson("42")).toBe("42");
    expect(prettyJson('"x"')).toBe('"x"');
  });
});

describe("parseDelimited (RFC 4180)", () => {
  test("LF and CRLF both end rows; a final line break adds no row", () => {
    expect(parseDelimited("a,b\n1,2\n", ",")).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseDelimited("a,b\r\n1,2\r\n3,4", ",")).toEqual([["a", "b"], ["1", "2"], ["3", "4"]]);
  });

  test("a quoted field holds commas, line breaks (LF or CRLF) and doubled quotes", () => {
    expect(parseDelimited('name,quote\n"Smith, J","He said ""hi"""\n"multi\nline","x\r\ny"', ",")).toEqual([
      ["name", "quote"],
      ["Smith, J", 'He said "hi"'],
      ["multi\nline", "x\r\ny"],
    ]);
  });

  test("empty fields, an empty quoted field, and a trailing delimiter", () => {
    expect(parseDelimited('a,,c\n"",b,\n', ",")).toEqual([["a", "", "c"], ["", "b", ""]]);
  });

  test("TSV: tabs split fields, a quoted tab or comma does not", () => {
    expect(parseDelimited('k\tv\n"a\tb"\tc,d\n', "\t")).toEqual([["k", "v"], ["a\tb", "c,d"]]);
  });

  test("lenient: a quote mid-field is text, an unclosed quote runs to the end", () => {
    expect(parseDelimited('5" disk,ok\n"open,still\nopen', ",")).toEqual([['5" disk', "ok"], ["open,still\nopen"]]);
  });

  test("nothing is no rows", () => {
    expect(parseDelimited("", ",")).toEqual([]);
  });
});

describe("splitFrontmatter", () => {
  test("a leading --- block is kept apart from the body", () => {
    expect(splitFrontmatter("---\ntitle: X\ntags: [a]\n---\n# Body\n")).toEqual({ meta: "title: X\ntags: [a]", body: "# Body\n" });
    expect(splitFrontmatter("---\n---\nbody")).toEqual({ meta: "", body: "body" });
  });

  test("a rule anywhere else, or an unclosed block, is just markdown", () => {
    expect(splitFrontmatter("# T\n\n---\n\ntext")).toEqual({ meta: null, body: "# T\n\n---\n\ntext" });
    expect(splitFrontmatter("---\nno end")).toEqual({ meta: null, body: "---\nno end" });
  });
});

// ── The drawer ──

type Payload = Record<string, unknown>;
type Answer = Payload | ((q: URLSearchParams) => Payload | Promise<Payload>);

/** A text file as `/chrome/file` answers it, the target line echoed back as the hub does. */
const textFile =
  (displayPath: string, content: string, over: Payload = {}) =>
  (q: URLSearchParams): Payload => ({
    ok: true,
    kind: "text",
    path: `/repo/${displayPath}`,
    displayPath,
    sizeBytes: content.length,
    language: null,
    startLine: 1,
    totalLines: content === "" ? 0 : content.split("\n").length,
    truncated: false,
    content,
    line: Number(q.get("line")) || null,
    endLine: Number(q.get("endLine")) || null,
    ...over,
  });

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">\n  <script>alert(2)</script>\n  <rect width="4" height="4"/>\n</svg>\n';
const svgFile: Payload = { ok: true, kind: "image", mime: "image/svg+xml", path: "/repo/logo.svg", displayPath: "logo.svg", sizeBytes: SVG.length };

const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
};

const GLOBALS = ["document", "HTMLElement", "requestAnimationFrame", "matchMedia"] as const;
const saved: Record<string, unknown> = {};
const savedUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
let created: string[] = [];
let revoked: string[] = [];
let frames: (() => void)[] = [];

beforeEach(() => {
  for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  created = [];
  revoked = [];
  frames = [];
  URL.createObjectURL = () => {
    const url = `blob:test/${created.length + 1}`;
    created.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => void revoked.push(url);
});
afterEach(() => {
  for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  URL.createObjectURL = savedUrl.create;
  URL.revokeObjectURL = savedUrl.revoke;
});

/** A drawer in a fake panel whose hub answers `/chrome/file` from `answers` (by the asked path) and `/chrome/file/raw` from `raw`. */
function mount(answers: Record<string, Answer>, raw: Record<string, string> = {}) {
  const doc = new FakeDocument("<main></main>", {});
  Object.assign(globalThis, {
    document: doc,
    HTMLElement: FakeElement,
    // Scrolling to a target line waits a frame; a test reads what was scheduled.
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    matchMedia: () => ({ matches: true }),
  });
  const fetched: URL[] = [];
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    fetched.push(u);
    const path = u.searchParams.get("path") ?? "";
    if (u.pathname === "/chrome/file/raw") {
      return path in raw ? new Response(new Blob([raw[path]], { type: "image/svg+xml" })) : Response.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
    }
    const answer = answers[path];
    if (!answer) return Response.json({ ok: false, code: "NOT_FOUND", error: `${path} was not found.` }, { status: 404 });
    return Response.json(typeof answer === "function" ? await answer(u.searchParams) : answer);
  };
  const host = doc.querySelector("main") as FakeElement;
  const drawer = createFileDrawer(host as unknown as HTMLElement, { hub: () => ({ base: "http://hub.test", token: "tok" }), fetchImpl });
  const root = host.querySelector(".file-drawer") as FakeElement;
  const q = (sel: string) => root.querySelector(sel);
  const qa = (sel: string) => root.querySelectorAll(sel);
  const body = q(".fd-body") as FakeElement & { scrollTop: number; scrollLeft: number };
  const press = async (el: FakeElement | null | undefined) => {
    if (!el) throw new Error("nothing to press");
    el.fire("click", { isTrusted: true });
    await settle();
  };
  return {
    doc,
    drawer,
    root,
    body,
    fetched,
    q,
    qa,
    press,
    async open(req: FileOpenRequest) {
      drawer.open(req);
      await settle();
    },
    /** Preview or Raw, whichever is pressed; null while the toggle is hidden. */
    mode: () => ((q(".fd-mode-toggle") as FakeElement).hidden ? null : (qa(".fd-mode").find((b) => b.getAttribute("aria-pressed") === "true")?.dataset.mode ?? null)),
    pressMode: (mode: "preview" | "raw") => press(qa(".fd-mode").find((b) => b.dataset.mode === mode)),
    chip: (label: string) => qa(".file-ref-chip").find((c) => c.textContent === label),
    /** The Back button's tooltip (a property the fake DOM does not reflect to the attribute). */
    backTitle: () => (q(".fd-back") as FakeElement & { title?: string }).title,
    async esc() {
      doc.dispatch("keydown", root, { key: "Escape", isTrusted: true } as never);
      await settle();
    },
    lines: () => qa(".fd-src").map((s) => s.textContent),
  };
}

const GUIDE = [
  "---",
  "title: Guide",
  "---",
  "# Guide",
  "",
  "Read [the spec](../spec.md), then `src/app.ts:12`.",
  "",
  "- one",
  "- two",
  "",
  "> a quote",
  "",
  "```ts",
  "const x = 1;",
  "```",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
].join("\n");

describe("the file drawer's Preview | Raw", () => {
  test("a markdown file opens as a Preview: frontmatter, heading, list, quote, code block, table and chips drawn as elements", async () => {
    const h = mount({ "docs/guide.md": textFile("docs/guide.md", GUIDE, { language: "markdown" }) });
    await h.open({ path: "docs/guide.md", session: "s1" });
    expect(h.mode()).toBe("preview");
    const page = h.q(".fd-preview-md.md-body") as FakeElement;
    expect(page).not.toBeNull();
    expect(h.q(".fd-preview-meta")?.textContent).toBe("title: Guide");
    expect(page.querySelector(".md-h1")?.textContent).toBe("Guide");
    expect(page.querySelectorAll("li").map((li) => li.textContent)).toEqual(["one", "two"]);
    expect(page.querySelector("blockquote")?.textContent).toBe("a quote");
    expect(page.querySelector("pre.md-code")?.textContent).toBe("const x = 1;");
    expect(page.querySelectorAll("th").map((c) => c.textContent)).toEqual(["a", "b"]);
    expect(h.qa(".file-ref-chip").map((c) => c.textContent)).toEqual(["the spec", "src/app.ts:12"]);
    expect(h.q(".fd-code")).toBeNull();
  });

  test("Preview ↔ Raw fetches nothing and redraws nothing; each view keeps its own scroll", async () => {
    const h = mount({ "docs/guide.md": textFile("docs/guide.md", GUIDE, { language: "markdown" }) });
    await h.open({ path: "docs/guide.md" });
    const page = h.q(".fd-preview-md");
    h.body.scrollTop = 120;

    await h.pressMode("raw");
    expect(h.mode()).toBe("raw");
    expect(h.lines()[0]).toBe("---");
    expect(h.qa(".fd-ln").map((n) => n.textContent).slice(0, 2)).toEqual(["1", "2"]);
    expect(h.body.scrollTop).toBe(0);
    const code = h.q(".fd-code");
    h.body.scrollTop = 40;

    await h.pressMode("preview");
    expect(h.q(".fd-preview-md")).toBe(page);
    expect(h.body.scrollTop).toBe(120);
    await h.pressMode("raw");
    expect(h.q(".fd-code")).toBe(code);
    expect(h.body.scrollTop).toBe(40);

    expect(h.fetched).toHaveLength(1);
  });

  test("an untrusted (scripted) click on the toggle changes nothing", async () => {
    const h = mount({ "docs/guide.md": textFile("docs/guide.md", GUIDE) });
    await h.open({ path: "docs/guide.md" });
    h.qa(".fd-mode").find((b) => b.dataset.mode === "raw")?.fire("click", { isTrusted: false });
    expect(h.mode()).toBe("preview");
  });

  test("opened at a line, a previewable file shows Raw at its target; Preview is one click away", async () => {
    const h = mount({ "README.md": textFile("README.md", "# T\n\nalpha\nbeta\ngamma") });
    await h.open({ path: "README.md", line: 4, endLine: 5 });
    expect(h.mode()).toBe("raw");
    expect(h.qa(".fd-line.is-target").map((r) => r.querySelector(".fd-src")?.textContent)).toEqual(["beta", "gamma"]);
    expect(h.q(".fd-range")?.textContent).toBe("L4–5");
    expect(frames).toHaveLength(1);

    await h.pressMode("preview");
    expect(h.q(".fd-preview-md .md-h1")?.textContent).toBe("T");
    expect(h.fetched).toHaveLength(1);
  });

  test("plain code, a PNG and an empty file get no toggle", async () => {
    const h = mount(
      {
        "src/app.ts": textFile("src/app.ts", "export const x = 1;", { language: "typescript" }),
        "shot.png": { ok: true, kind: "image", mime: "image/png", path: "/repo/shot.png", displayPath: "shot.png", sizeBytes: 9 },
        "empty.md": textFile("empty.md", ""),
      },
      { "shot.png": "not really a png" },
    );
    await h.open({ path: "src/app.ts" });
    expect(h.mode()).toBeNull();
    expect(h.q(".tk-kw")?.textContent).toBe("export");
    await h.open({ path: "shot.png" });
    expect(h.mode()).toBeNull();
    expect(h.q("img.fd-img")).not.toBeNull();
    await h.open({ path: "empty.md" });
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-notice-title")?.textContent).toBe("Empty file");
  });
});

describe("chips in a markdown preview open their file in the drawer", () => {
  const files = {
    "docs/guide.md": textFile("docs/guide.md", GUIDE),
    "../spec.md": textFile("spec.md", "# Spec"),
    "src/app.ts": textFile("src/app.ts", Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"), { language: "typescript" }),
  };

  test("a link resolves against the file's folder, a mention against its session; Back returns to the preview where it was left", async () => {
    const h = mount(files);
    await h.open({ path: "docs/guide.md", session: "s1" });
    h.body.scrollTop = 75;

    await h.press(h.chip("the spec"));
    const link = h.fetched.at(-1) as URL;
    expect(link.searchParams.get("path")).toBe("../spec.md");
    expect(link.searchParams.get("base")).toBe("/repo/docs/");
    expect(link.searchParams.get("session")).toBe("s1");
    expect(h.q(".fd-name")?.textContent).toBe("spec.md");
    expect(h.q(".fd-preview-md .md-h1")?.textContent).toBe("Spec");
    expect(h.backTitle()).toBe("Back to guide.md (Esc)");

    await h.press(h.q(".fd-back"));
    expect(h.q(".fd-name")?.textContent).toBe("guide.md");
    expect(h.mode()).toBe("preview");
    expect(h.body.scrollTop).toBe(75);
    expect(h.backTitle()).toBe("Back (Esc)");

    await h.press(h.chip("src/app.ts:12"));
    const mention = h.fetched.at(-1) as URL;
    expect(mention.searchParams.get("path")).toBe("src/app.ts");
    expect(mention.searchParams.get("line")).toBe("12");
    expect(mention.searchParams.get("session")).toBe("s1");
    expect(mention.searchParams.has("base")).toBe(false);
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-line.is-target .fd-src")?.textContent).toBe("line 12");
  });

  test("Esc steps back like Back, then closes", async () => {
    const h = mount(files);
    await h.open({ path: "docs/guide.md" });
    await h.press(h.chip("the spec"));
    await h.esc();
    expect(h.drawer.isOpen()).toBe(true);
    expect(h.q(".fd-name")?.textContent).toBe("guide.md");
    await h.esc();
    expect(h.drawer.isOpen()).toBe(false);
  });

  test("the way back keeps a Preview chosen over a line's Raw; ✕ closes from anywhere and forgets the trail", async () => {
    const h = mount(files);
    await h.open({ path: "docs/guide.md", line: 6 });
    expect(h.mode()).toBe("raw");
    await h.pressMode("preview");
    await h.press(h.chip("the spec"));
    await h.press(h.q(".fd-back"));
    expect(h.mode()).toBe("preview");
    expect(h.q(".fd-range")?.textContent).toBe("L6");

    await h.press(h.chip("the spec"));
    await h.press(h.q(".fd-close"));
    expect(h.drawer.isOpen()).toBe(false);
    await h.open({ path: "../spec.md" });
    expect(h.backTitle()).toBe("Back (Esc)");
    await h.press(h.q(".fd-back"));
    expect(h.drawer.isOpen()).toBe(false);
  });

  test("a new open from outside the drawer starts a fresh trail", async () => {
    const h = mount(files);
    await h.open({ path: "docs/guide.md" });
    await h.press(h.chip("the spec"));
    await h.open({ path: "src/app.ts" });
    await h.esc();
    expect(h.drawer.isOpen()).toBe(false);
  });
});

describe("JSON", () => {
  test("valid JSON previews re-indented without a gutter; Raw is the file as written", async () => {
    const h = mount({ "package.json": textFile("package.json", '{"name":"cuddy","n":12345678901234567890}', { language: "json" }) });
    await h.open({ path: "package.json" });
    expect(h.mode()).toBe("preview");
    expect(h.q(".fd-preview-json")).not.toBeNull();
    expect(h.q(".fd-ln")).toBeNull();
    expect(h.lines()).toEqual(["{", '  "name": "cuddy",', '  "n": 12345678901234567890', "}"]);
    expect(h.q(".tk-num")?.textContent).toBe("12345678901234567890");

    await h.pressMode("raw");
    expect(h.lines()).toEqual(['{"name":"cuddy","n":12345678901234567890}']);
    expect(h.q(".fd-ln")?.textContent).toBe("1");
  });

  test("invalid JSON shows raw under a quiet note, with no toggle", async () => {
    const h = mount({ "bad.json": textFile("bad.json", '{"a": 1,}', { language: "json" }) });
    await h.open({ path: "bad.json" });
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-preview-note")?.textContent).toBe(JSON_RAW_NOTE);
    expect(h.lines()).toEqual(['{"a": 1,}']);
  });

  test("a truncated file shows raw under the note until Show full file loads it whole, then previews", async () => {
    const whole = JSON.stringify({ items: Array.from({ length: 3 }, (_, i) => ({ i })) });
    const h = mount({
      "big.json": (q) =>
        q.get("full") === "1"
          ? textFile("big.json", whole, { language: "json", sizeBytes: 300_000 })(q)
          : textFile("big.json", whole.slice(0, 20), { language: "json", sizeBytes: 300_000, truncated: true, totalLines: 1 })(q),
    });
    await h.open({ path: "big.json" });
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-preview-note")?.textContent).toBe(JSON_RAW_NOTE);
    expect(h.q(".fd-bar")?.hidden).toBe(false);

    await h.press(h.q(".fd-full"));
    expect(h.fetched.at(-1)?.searchParams.get("full")).toBe("1");
    expect(h.mode()).toBe("preview");
    expect(h.q(".fd-preview-note")).toBeNull();
    expect(h.lines()[1]).toBe('  "items": [');
    expect(h.q(".fd-bar")?.hidden).toBe(true);
  });
});

describe("CSV / TSV", () => {
  test("a CSV previews as a table: the first row its header, quoted fields whole", async () => {
    const h = mount({ "people.csv": textFile("people.csv", 'name,note\n"Smith, J","said ""hi"""\nLee,\nshort') });
    await h.open({ path: "people.csv" });
    expect(h.mode()).toBe("preview");
    expect(h.qa(".fd-preview-table th").map((c) => c.textContent)).toEqual(["name", "note"]);
    expect(h.qa(".fd-preview-table tbody tr").map((r) => r.querySelectorAll("td").map((c) => c.textContent))).toEqual([
      ["Smith, J", 'said "hi"'],
      ["Lee", ""],
      ["short", ""],
    ]);
    expect(h.q(".fd-preview-note")).toBeNull();
  });

  test("a TSV splits on tabs", async () => {
    const h = mount({ "t.tsv": textFile("t.tsv", "k\tv\na,b\tc") });
    await h.open({ path: "t.tsv" });
    expect(h.qa(".fd-preview-table td").map((c) => c.textContent)).toEqual(["a,b", "c"]);
  });

  test(`past ${TABLE_PREVIEW_ROWS} rows the table stops, saying so; Raw has every line`, async () => {
    const csv = ["id,name", ...Array.from({ length: 1_234 }, (_, i) => `${i},n${i}`)].join("\n");
    const h = mount({ "many.csv": textFile("many.csv", csv) });
    await h.open({ path: "many.csv" });
    expect(h.qa(".fd-preview-table tbody tr")).toHaveLength(TABLE_PREVIEW_ROWS);
    expect(h.q(".fd-preview-note")?.textContent).toBe("Showing the first 500 of 1,234 rows — Raw shows them all");
    await h.pressMode("raw");
    expect(h.qa(".fd-line")).toHaveLength(1_235);
  });

  test("a window starting mid-file has no header to show, so it stays raw under a note", async () => {
    const h = mount({ "big.csv": textFile("big.csv", "500,x\n501,y", { startLine: 500, truncated: true, totalLines: 9_000, sizeBytes: 2_000_000 }) });
    await h.open({ path: "big.csv", line: 501 });
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-preview-note")?.textContent).toBe("Showing raw — the table needs the file from its first line");
    expect(h.q(".fd-bar-note")?.textContent).toBe("Too large to show whole");
  });
});

describe("a truncated markdown file", () => {
  test("Show full file re-draws the Preview from the whole file and keeps the reader's place", async () => {
    const whole = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n");
    const h = mount({
      "long.md": (q) =>
        q.get("full") === "1"
          ? textFile("long.md", whole, { sizeBytes: 400_000 })(q)
          : textFile("long.md", whole.split("\n\n").slice(0, 10).join("\n\n"), { sizeBytes: 400_000, truncated: true, totalLines: 59 })(q),
    });
    await h.open({ path: "long.md" });
    expect(h.mode()).toBe("preview");
    expect(h.qa(".fd-preview-md p")).toHaveLength(10);
    expect(h.q(".fd-bar-text")?.textContent).toBe("Lines 1–19 of 59 · 391 KB");
    h.body.scrollTop = 200;

    await h.press(h.q(".fd-full"));
    expect(h.mode()).toBe("preview");
    expect(h.qa(".fd-preview-md p")).toHaveLength(30);
    expect(h.body.scrollTop).toBe(200);
    expect(h.q(".fd-bar")?.hidden).toBe(true);
    expect(h.fetched).toHaveLength(2);
  });
});

describe("SVG", () => {
  test("Preview is an <img> through an object URL; Raw is its source as text, read from the same bytes", async () => {
    const h = mount({ "logo.svg": svgFile }, { "logo.svg": SVG });
    await h.open({ path: "logo.svg" });
    expect(h.mode()).toBe("preview");
    const img = h.q("img.fd-img") as FakeElement & { src: string };
    expect(img.src).toBe("blob:test/1");
    expect(h.root.descendants().filter((e) => e.tag === "svg" || e.tag === "script")).toEqual([]);

    await h.pressMode("raw");
    expect(h.lines()).toEqual([
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      "  <script>alert(2)</script>",
      '  <rect width="4" height="4"/>',
      "</svg>",
    ]);
    expect(h.q(".fd-code")?.dataset.language).toBe("xml");
    expect(h.root.descendants().filter((e) => e.tag === "svg" || e.tag === "script")).toEqual([]);
    expect(h.fetched.map((u) => u.pathname)).toEqual(["/chrome/file", "/chrome/file/raw"]);
  });

  test("opened at a line it shows Raw with the line marked", async () => {
    const h = mount({ "logo.svg": svgFile }, { "logo.svg": SVG });
    await h.open({ path: "logo.svg", line: 2 });
    expect(h.mode()).toBe("raw");
    expect(h.q(".fd-line.is-target .fd-src")?.textContent).toBe("  <script>alert(2)</script>");
  });

  test("its object URL is revoked on close, and on opening another file", async () => {
    const h = mount({ "logo.svg": svgFile, "a.md": textFile("a.md", "# A") }, { "logo.svg": SVG });
    await h.open({ path: "logo.svg" });
    await h.open({ path: "a.md" });
    expect(revoked).toEqual(["blob:test/1"]);
    await h.open({ path: "logo.svg" });
    h.drawer.close();
    expect(revoked).toEqual(["blob:test/1", "blob:test/2"]);
  });
});

describe("no markup in a file ever becomes an element", () => {
  const MARKUP = '<script>alert(1)</script><img src=x onerror="alert(2)"><iframe src="javascript:alert(3)"></iframe>';
  const DANGER = new Set(["script", "img", "iframe", "object", "embed", "svg", "style", "link"]);
  const unsafe = (root: FakeElement) =>
    root
      .descendants()
      .filter((e) => DANGER.has(e.tag) || [...e.attrs.keys()].some((k) => k.startsWith("on")) || /^\s*javascript:/i.test(e.getAttribute("href") ?? ""));

  test.each([
    ["x.md", `# Title ${MARKUP}\n\n${MARKUP}\n\n[click](javascript:alert(4)) and [ok](https://e.dev)\n\n| h |\n|---|\n| ${MARKUP.replace(/\|/g, "")} |`],
    ["x.json", JSON.stringify({ html: MARKUP, [MARKUP]: [MARKUP] })],
    ["x.csv", `col,"${MARKUP.replace(/"/g, '""')}"\n${MARKUP.replace(/"/g, "'")},2`],
  ])("%s: Preview and Raw draw it as text", async (path, content) => {
    const h = mount({ [path]: textFile(path, content) });
    await h.open({ path });
    expect(h.mode()).toBe("preview");
    expect(unsafe(h.root)).toEqual([]);
    expect(h.root.textContent).toContain("<script>alert(1)</script>");
    await h.pressMode("raw");
    expect(unsafe(h.root)).toEqual([]);
    expect(h.root.textContent).toContain("<script>alert(1)</script>");
  });

  test("a markdown preview's only links are http(s), opening in a new tab", async () => {
    const h = mount({ "x.md": textFile("x.md", "[a](https://e.dev/x) [b](javascript:alert(1)) [c](data:text/html,hi)") });
    await h.open({ path: "x.md" });
    expect(h.qa("a").map((a) => [a.getAttribute("href"), a.getAttribute("target")])).toEqual([["https://e.dev/x", "_blank"]]);
  });
});

describe("edge cases", () => {
  test("nested link -> prose mention keeps the original session mentionBase rather than the intermediate doc's folder", async () => {
    const h = mount({
      "docs/guide.md": textFile("docs/guide.md", "Read [Spec](../spec.md)"),
      "../spec.md": textFile("spec.md", "Implementation is in `src/app.ts:12`."),
      "src/app.ts": textFile("src/app.ts", "export const ok = true;"),
    });
    await h.open({ path: "docs/guide.md", session: "hc:t1" });
    await h.press(h.q(".file-ref-chip"));
    expect(h.fetched.at(-1)?.searchParams.get("base")).toBe("/repo/docs/");
    await h.press(h.q(".file-ref-chip"));
    // Prose/code mention after following a relative link must NOT inherit `/repo/docs/` as `base`.
    expect(h.fetched.at(-1)?.searchParams.get("path")).toBe("src/app.ts");
    expect(h.fetched.at(-1)?.searchParams.get("base")).toBeNull();
  });

  test("pressing Back to a previously-expanded full file clears the previous document body immediately while loading", async () => {
    let resolveBack: (() => void) | null = null;
    let aFetches = 0;
    const h = mount({
      "a.md": async (q) => {
        aFetches += 1;
        if (aFetches === 3) {
          await new Promise<void>((r) => {
            resolveBack = r;
          });
        }
        return textFile("a.md", "See [B](b.md)", { truncated: q.get("full") !== "1", totalLines: 10, sizeBytes: 100 })(q);
      },
      "b.md": textFile("b.md", "See [C](c.md)"),
      "c.md": textFile("c.md", "# C"),
    });
    await h.open({ path: "a.md" });
    await h.press(h.q(".fd-full"));
    await h.press(h.q(".file-ref-chip"));
    expect(h.q(".fd-name")?.textContent).toBe("b.md");
    // Press Back: A's fetch is deferred; B's chip must ALREADY be cleared from the body!
    h.q(".fd-back")!.fire("click", { isTrusted: true });
    expect(h.q(".fd-name")?.textContent).toBe("a.md");
    expect(h.q(".file-ref-chip")).toBeNull();
    expect(h.q(".fd-loading")).not.toBeNull();
    resolveBack!();
    await settle();
    expect(h.q(".file-ref-chip")?.textContent).toBe("B");
  });

  test("a mid-file markdown window (startLine > 1) falls back to Raw with a note rather than misparsing fences", async () => {
    const h = mount({
      "guide.md": textFile("guide.md", "# not a heading, inside fence\n```\nAfter", { startLine: 40, totalLines: 100, truncated: true }),
    });
    await h.open({ path: "guide.md" });
    expect(h.mode()).toBeNull();
    expect(h.q(".fd-mode-toggle")?.hidden).toBe(true);
    expect(h.q(".fd-preview-note")?.textContent).toContain("from its first line");
    expect(h.q(".fd-preview-md")).toBeNull();
    expect(h.q(".fd-code")).not.toBeNull();
  });

  test("wide or ragged CSVs stay within TABLE_PREVIEW_COLS and TABLE_PREVIEW_CELLS with an honest note", async () => {
    const cols = TABLE_PREVIEW_COLS + 30;
    const header = Array.from({ length: cols }, (_, i) => `c${i}`).join(",");
    const row = Array.from({ length: cols }, (_, i) => `v${i}`).join(",");
    const csv = [header, ...Array.from({ length: TABLE_PREVIEW_ROWS }, () => row)].join("\n");
    const h = mount({ "wide.csv": textFile("wide.csv", csv) });
    await h.open({ path: "wide.csv" });
    expect(h.mode()).toBe("preview");
    expect(h.qa(".fd-preview-table thead th")).toHaveLength(TABLE_PREVIEW_COLS);
    const bodyRows = h.qa(".fd-preview-table tbody tr");
    expect(bodyRows.length).toBeLessThanOrEqual(Math.floor(TABLE_PREVIEW_CELLS / TABLE_PREVIEW_COLS));
    expect(bodyRows.length * TABLE_PREVIEW_COLS).toBeLessThanOrEqual(TABLE_PREVIEW_CELLS);
    expect(h.q(".fd-preview-note")?.textContent).toContain(`${TABLE_PREVIEW_COLS} of ${cols} columns`);
  });
});
