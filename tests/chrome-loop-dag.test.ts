/**
 * The interactive Dev Loop DAG (extension/src/loop-dag.ts, sea-nav.ts):
 * - Pure horizontal layered DAG geometry (`computeDagLayout`) for linear,
 *   diamond/parallel, single-node, and stranded/damaged graphs
 * - Cycle guards (`descendantsOf`, `ancestorsOf`), `slugifyStepId`, and
 *   `canRemoveStep` matching `src/core/loop.ts`
 * - FakeDOM interaction suite for `mountLoopDag`: inspect, Skip, Restore,
 *   Rename, Rewire (`set_deps`), Remove, `+ Add step` (`after` + `before`),
 *   inline error retention, offline disable/enable, and typed draft survival
 *   across periodic snapshot redraws
 * - Real `background.ts` forwarding of `LOOP_ACTION` `amend` (`ops`, `reason`,
 *   `expectedRevision`) with zero terminal keystrokes
 * - `mountSeaNav` mounting the same DAG on both surfaces: the full tab
 *   (`showTimeline: true`) and the narrow Side Panel's Ticket tab
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { ChromeSeaSnapshot, ChromeTaskSummary, ChromeTicketDetail, LoopNodeSnapshot, LoopSnapshot } from "../src/core/chrome-protocol";
import { readStepId } from "../src/core/loop-schema";
import {
  ancestorsOf,
  canRemoveStep,
  COL_GAP,
  computeDagLayout,
  defaultAddAfter,
  descendantsOf,
  freshDagUi,
  loopDagHtml,
  mountLoopDag,
  NODE_H,
  NODE_W,
  PAD_X,
  PAD_Y,
  ROW_GAP,
  slugifyStepId,
  type LoopDag,
  type LoopDagModel,
} from "../extension/src/loop-dag";
import { LOOP_CLOCK_MS } from "../extension/src/loop-view";
import type { LoopStripAction } from "../extension/src/loop-strip";
import type { PanelHubRequest } from "../extension/src/messages";
import { mountSeaNav, type SeaNavContext } from "../extension/src/sea-nav";
import { FakeDocument, FakeElement, FakeEvent, FakeFormElement } from "./fake-dom";

const ROOT = resolve(import.meta.dir, "..");
const EXT = resolve(ROOT, "extension");
const NOW = 20_000_000;

const counts = (total = 0, open = total) => ({ total, open, inProgress: 0, blocked: 0, done: total - open });
const node = (id: string, after: string[], over: Partial<LoopNodeSnapshot> = {}): LoopNodeSnapshot => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  kind: "work",
  after,
  source: "default",
  state: "pending",
  taskCounts: counts(),
  ...over,
});
const loopOf = (nodes: LoopNodeSnapshot[], over: Partial<LoopSnapshot> = {}): LoopSnapshot => ({
  version: 1,
  ticketSlug: "cuddy-1",
  revision: 1,
  profile: "change",
  activeStepId: null,
  nodes,
  warnings: [],
  problems: [],
  ...over,
});
const task = (id: string, loopStepId: string | null, over: Partial<ChromeTaskSummary> = {}): ChromeTaskSummary => ({
  id,
  ticketSlug: "cuddy-1",
  title: `Task ${id}`,
  source: "agent",
  kind: "task",
  status: "todo",
  blockedReason: null,
  position: 0,
  sessionId: null,
  pageUrl: null,
  pageTitle: "",
  createdAt: 1,
  updatedAt: 1,
  resolvedAt: null,
  loopStepId,
  messages: [],
  ...over,
});

const LINEAR = loopOf(
  [
    node("read", [], { state: "done", enteredAt: NOW - 40 * 60_000, completedAt: NOW - 35 * 60_000 }),
    node("plan", ["read"], { state: "done" }),
    node("build", ["plan"], { state: "active", enteredAt: NOW - 12 * 60_000, taskCounts: counts(2, 1) }),
    node("verify", ["build"], {
      evidenceKind: "tests",
      evidence: { kind: "tests", state: "failed", summary: "1 fail", artifact: "tests/foo.test.ts", source: "agent" },
    }),
    node("ship", ["verify"], {
      kind: "handoff",
      evidenceKind: "pr",
      evidence: { kind: "pr", state: "passed", summary: "PR #42 open", artifact: "https://github.com/acme/cuddy/pull/42", source: "machine" },
    }),
  ],
  {
    revision: 3,
    activeStepId: "build",
    warnings: ["Verify (`verify`)'s tests evidence failed (1 fail) while Build (`build`) is under way."],
  },
);

const DIAMOND = loopOf([
  node("read", [], { state: "done" }),
  node("build", ["read"], { state: "active", enteredAt: NOW - 5 * 60_000 }),
  node("tests", ["build"], { source: "default" }),
  node("review", ["build"], { source: "human" }),
  node("ship", ["tests", "review"], { kind: "handoff" }),
]);

// ── 1. Pure layout & helpers ────────────────────────────────────────────────

describe("computeDagLayout: deterministic horizontal layered geometry", () => {
  test("linear loop lays out in a single centered horizontal row with cubic-Bezier edges and accurate states", () => {
    const layout = computeDagLayout(LINEAR, "verify");
    expect([layout.columns, layout.maxRows]).toEqual([5, 1]);
    expect(layout.width).toBe(PAD_X * 2 + 5 * NODE_W + 4 * COL_GAP);
    expect(layout.height).toBe(PAD_Y * 2 + NODE_H);
    // Straight horizontal line: every node sits at PAD_Y, evenly spaced on X.
    expect(layout.nodes.map((b) => [b.node.id, b.col, b.row, b.x, b.y])).toEqual([
      ["read", 0, 0, PAD_X, PAD_Y],
      ["plan", 1, 0, PAD_X + (NODE_W + COL_GAP), PAD_Y],
      ["build", 2, 0, PAD_X + 2 * (NODE_W + COL_GAP), PAD_Y],
      ["verify", 3, 0, PAD_X + 3 * (NODE_W + COL_GAP), PAD_Y],
      ["ship", 4, 0, PAD_X + 4 * (NODE_W + COL_GAP), PAD_Y],
    ]);
    const byKey = Object.fromEntries(layout.edges.map((e) => [`${e.from}->${e.to}`, e]));
    expect(Object.keys(byKey).sort()).toEqual(["build->verify", "plan->build", "read->plan", "verify->ship"]);
    expect(byKey["read->plan"]!.state).toBe("done");
    expect(byKey["plan->build"]!.state).toBe("active");
    // Connected to selected node ("verify") -> selected wins (while keeping baseState).
    expect(byKey["build->verify"]).toMatchObject({ state: "selected", baseState: "active", selected: true });
    expect(byKey["verify->ship"]).toMatchObject({ state: "selected", baseState: "pending", selected: true });
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M \d+,\d+ C \d+,\d+ \d+,\d+ \d+,\d+$/);
    }
    // Selected edges paint last (on top).
    expect(layout.edges.slice(-2).every((e) => e.selected)).toBe(true);
  });

  test("parallel diamond branches stack in one column and vertically center shorter columns symmetrically", () => {
    const layout = computeDagLayout(DIAMOND);
    expect([layout.columns, layout.maxRows]).toEqual([4, 2]);
    const contentH = 2 * NODE_H + ROW_GAP;
    expect(layout.height).toBe(PAD_Y * 2 + contentH);
    const centerY = PAD_Y + Math.round((contentH - NODE_H) / 2);
    const pos = Object.fromEntries(layout.nodes.map((b) => [b.node.id, { col: b.col, row: b.row, x: b.x, y: b.y }]));
    expect(pos.read).toMatchObject({ col: 0, row: 0, y: centerY });
    expect(pos.build).toMatchObject({ col: 1, row: 0, y: centerY });
    expect(pos.tests).toMatchObject({ col: 2, row: 0, y: PAD_Y });
    expect(pos.review).toMatchObject({ col: 2, row: 1, y: PAD_Y + NODE_H + ROW_GAP });
    expect(pos.ship).toMatchObject({ col: 3, row: 0, y: centerY });
    expect(layout.edges.map((e) => `${e.from}->${e.to}`).sort()).toEqual([
      "build->review",
      "build->tests",
      "read->build",
      "review->ship",
      "tests->ship",
    ]);
  });

  test("single-node loop, skipped/not-needed edges, and stranded/damaged nodes never crash", () => {
    const solo = computeDagLayout(loopOf([node("only", [])]));
    expect([solo.columns, solo.maxRows, solo.edges.length]).toEqual([1, 1, 0]);
    expect(solo.width).toBe(PAD_X * 2 + NODE_W);
    expect(solo.height).toBe(PAD_Y * 2 + NODE_H);

    const skippedLoop = loopOf([
      node("read", [], { state: "done" }),
      node("plan", ["read"], { state: "skipped", skipReason: "tiny" }),
      node("build", ["plan"], { state: "not-needed" }),
    ]);
    const skippedLayout = computeDagLayout(skippedLoop);
    expect(skippedLayout.edges.every((e) => e.state === "skipped")).toBe(true);

    // Damaged cyclic + missing predecessor data still places every node deterministically.
    const damaged = loopOf([node("a", []), node("b", ["c"]), node("c", ["b"]), node("d", ["missing"])]);
    const damagedLayout = computeDagLayout(damaged);
    expect(damagedLayout.nodes.map((b) => b.node.id)).toEqual(["a", "d", "b", "c"]);
    expect(damagedLayout.columns).toBe(3);
    for (const edge of damagedLayout.edges) {
      const m = /^M (\d+),(\d+) C (\d+),(\d+) (\d+),(\d+) (\d+),(\d+)$/.exec(edge.path);
      expect(m).not.toBeNull();
      const nums = m!.slice(1).map(Number);
      for (const x of [nums[0]!, nums[2]!, nums[4]!, nums[6]!]) {
        expect(x).toBeGreaterThan(0);
        expect(x).toBeLessThan(damagedLayout.width);
      }
      for (const y of [nums[1]!, nums[3]!, nums[5]!, nums[7]!]) {
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(damagedLayout.height);
      }
    }
  });

  test("multi-column skip edges (plan -> verify, read -> ship) bow cleanly above/below intermediate boxes inside viewBox", () => {
    const parseCubic = (d: string) => {
      const m = /^M (\d+),(\d+) C (\d+),(\d+) (\d+),(\d+) (\d+),(\d+)$/.exec(d);
      if (!m) throw new Error(`unexpected path: ${d}`);
      const [x1, y1, cx1, cy1, cx2, cy2, x2, y2] = m.slice(1).map(Number) as [number, number, number, number, number, number, number, number];
      return { x1, y1, cx1, cy1, cx2, cy2, x2, y2 };
    };
    const sampleY = (c: ReturnType<typeof parseCubic>, t: number) => {
      const u = 1 - t;
      return u * u * u * c.y1 + 3 * u * u * t * c.cy1 + 3 * u * t * t * c.cy2 + t * t * t * c.y2;
    };
    const sampleX = (c: ReturnType<typeof parseCubic>, t: number) => {
      const u = 1 - t;
      return u * u * u * c.x1 + 3 * u * u * t * c.cx1 + 3 * u * t * t * c.cx2 + t * t * t * c.x2;
    };

    const withSkips = loopOf([
      node("read", [], { state: "done" }),
      node("plan", ["read"], { state: "done" }),
      node("build", ["plan"], { state: "active" }),
      node("verify", ["build", "plan"]),
      node("ship", ["verify", "read"], { kind: "handoff" }),
    ]);
    const layout = computeDagLayout(withSkips);
    const buildBox = layout.nodes.find((b) => b.node.id === "build")!;
    // Headroom added at top so nodes shift down to make room for bowed skip arcs.
    expect(buildBox.y).toBeGreaterThan(PAD_Y);
    expect(layout.height).toBeGreaterThan(PAD_Y * 2 + NODE_H);

    // Every endpoint & control point of EVERY edge stays strictly inside (0, width) x (0, height).
    for (const edge of layout.edges) {
      const c = parseCubic(edge.path);
      for (const x of [c.x1, c.cx1, c.cx2, c.x2]) {
        expect(x).toBeGreaterThan(0);
        expect(x).toBeLessThan(layout.width);
      }
      for (const y of [c.y1, c.cy1, c.cy2, c.y2]) {
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(layout.height);
      }
    }

    const planToVerify = parseCubic(layout.edges.find((e) => e.from === "plan" && e.to === "verify")!.path);
    const readToShip = parseCubic(layout.edges.find((e) => e.from === "read" && e.to === "ship")!.path);

    // Both skip arcs must pass strictly ABOVE `build`'s top across its X span (zero collision!).
    for (const arc of [planToVerify, readToShip]) {
      let sawOverBuild = false;
      for (let i = 1; i < 32; i++) {
        const t = i / 32;
        const x = sampleX(arc, t);
        const y = sampleY(arc, t);
        if (x >= buildBox.x && x <= buildBox.x + buildBox.w) {
          sawOverBuild = true;
          expect(y).toBeLessThan(buildBox.y);
        }
      }
      expect(sawOverBuild).toBe(true);
    }
    // Nested outer skip edge `read -> ship` staggers cleanly above inner `plan -> verify`.
    expect(sampleY(readToShip, 0.5)).toBeLessThan(sampleY(planToVerify, 0.5));

    // Bottom-branch skip edge (`plan -> qa_sweep` where `qa_sweep` sits below `verify`) bows cleanly BELOW `build`!
    const bottomSkip = loopOf([
      node("read", []),
      node("plan", ["read"]),
      node("build", ["plan"]),
      node("verify", ["build"]),
      node("qa_sweep", ["build", "plan"]),
      node("ship", ["verify", "qa_sweep"], { kind: "handoff" }),
    ]);
    const bottomLayout = computeDagLayout(bottomSkip);
    const buildBottomBox = bottomLayout.nodes.find((b) => b.node.id === "build")!;
    const planToQa = parseCubic(bottomLayout.edges.find((e) => e.from === "plan" && e.to === "qa_sweep")!.path);
    for (const y of [planToQa.y1, planToQa.cy1, planToQa.cy2, planToQa.y2]) {
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(bottomLayout.height);
    }
    let sawUnderBuild = false;
    for (let i = 1; i < 32; i++) {
      const t = i / 32;
      const x = sampleX(planToQa, t);
      const y = sampleY(planToQa, t);
      if (x >= buildBottomBox.x && x <= buildBottomBox.x + buildBottomBox.w) {
        sawUnderBuild = true;
        expect(y).toBeGreaterThan(buildBottomBox.y + buildBottomBox.h);
      }
    }
    expect(sawUnderBuild).toBe(true);

    // Self-loop damaged data also stays strictly inside viewBox.
    const selfLoopLayout = computeDagLayout(loopOf([node("a", ["a"])]));
    const selfEdge = parseCubic(selfLoopLayout.edges[0]!.path);
    for (const x of [selfEdge.x1, selfEdge.cx1, selfEdge.cx2, selfEdge.x2]) {
      expect(x).toBeGreaterThan(0);
      expect(x).toBeLessThan(selfLoopLayout.width);
    }
    for (const y of [selfEdge.y1, selfEdge.cy1, selfEdge.cy2, selfEdge.y2]) {
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(selfLoopLayout.height);
    }
  });
});

describe("pure graph, slugify, and removability helpers", () => {
  test("descendantsOf and ancestorsOf identify transitive dependents/predecessors to prevent cycles", () => {
    expect([...descendantsOf(DIAMOND.nodes, "build")].sort()).toEqual(["review", "ship", "tests"]);
    expect([...descendantsOf(DIAMOND.nodes, "ship")]).toEqual([]);
    expect([...ancestorsOf(DIAMOND.nodes, "ship")].sort()).toEqual(["build", "read", "review", "tests"]);
    expect([...ancestorsOf(DIAMOND.nodes, "read")]).toEqual([]);
  });

  test("slugifyStepId handles spaces, punctuation, reserved words, length caps, and collisions", () => {
    expect(slugifyStepId("QA Review")).toBe("qa_review");
    expect(slugifyStepId("  API / DB Check!  ")).toBe("api_db_check");
    expect(slugifyStepId("!!!")).toBe("step");
    for (const reserved of ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
      const slug = slugifyStepId(reserved);
      expect(readStepId(slug).ok).toBe(true);
      expect(slug.toLowerCase()).not.toBe(reserved.toLowerCase());
    }
    expect(slugifyStepId("Build", ["build"])).toBe("build_2");
    expect(slugifyStepId("Build", ["build", "build_2"])).toBe("build_3");
    const long = "a".repeat(60);
    const longSlug = slugifyStepId(long, [long.slice(0, 48)]);
    expect(longSlug.length).toBeLessThanOrEqual(48);
    expect(longSlug.endsWith("_2")).toBe(true);
    expect(readStepId(longSlug).ok).toBe(true);
  });

  test("canRemoveStep matches backend src/core/loop.ts rules accurately", () => {
    // Backend refuses only removing a missing step or the last remaining step.
    expect(canRemoveStep(loopOf([node("only", [])]), "only")).toEqual({ allowed: false, reason: "A loop needs at least one step." });
    expect(canRemoveStep(LINEAR, "nope")).toEqual({ allowed: false, reason: "Step is not in this loop." });
    expect(canRemoveStep(LINEAR, "ship")).toEqual({ allowed: true });
    const activeCheck = canRemoveStep(LINEAR, "build");
    expect(activeCheck.allowed).toBe(true);
    expect(activeCheck.caution).toContain("currently under way");
    expect(activeCheck.caution).toContain("1/2 tasks");
    expect(activeCheck.caution).toContain("predecessors");
    const doneCheck = canRemoveStep(LINEAR, "read");
    expect(doneCheck.allowed).toBe(true);
    expect(doneCheck.caution).toContain("already marked done");
  });

  test("defaultAddAfter selects the inspected step, else the last non-handoff step", () => {
    expect(defaultAddAfter(LINEAR, "plan")).toEqual(["plan"]);
    expect(defaultAddAfter(LINEAR, null)).toEqual(["verify"]);
    expect(defaultAddAfter(loopOf([node("ship", [], { kind: "handoff" })]), null)).toEqual(["ship"]);
  });

  test("loopDagHtml escapes untrusted text and links only http(s) evidence artifacts", () => {
    const model: LoopDagModel = {
      ticketSlug: "cuddy-1",
      loop: LINEAR,
      tasks: [task("tsk-1", "build", { status: "doing" })],
      connected: true,
    };
    const shipHtml = loopDagHtml(model, { ...freshDagUi(), selected: "ship" }, NOW);
    expect(shipHtml).toContain('<a href="https://github.com/acme/cuddy/pull/42" target="_blank" rel="noopener noreferrer">');
    const verifyHtml = loopDagHtml(model, { ...freshDagUi(), selected: "verify" }, NOW);
    expect(verifyHtml).toContain("tests/foo.test.ts");
    expect(verifyHtml).not.toContain('href="tests/foo.test.ts"');
    const xssLoop = loopOf([node("read", [], { label: "<img onerror=1>", state: "skipped", skipReason: "<script>bad</script>" })]);
    const xssHtml = loopDagHtml({ ...model, loop: xssLoop }, { ...freshDagUi(), selected: "read" }, NOW);
    expect(xssHtml).not.toContain("<script>");
    expect(xssHtml).not.toContain("<img");
    expect(xssHtml).toContain("&lt;img onerror=1&gt;");
    expect(xssHtml).toContain("&lt;script&gt;bad&lt;/script&gt;");
  });
});

// ── 2. FakeDOM mount interactions ───────────────────────────────────────────

const GLOBALS = ["document", "window", "Element", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement", "HTMLFormElement"] as const;
const savedGlobals: Record<string, unknown> = {};

function emit(root: FakeElement, type: string, target: FakeElement, init: Partial<FakeEvent> & { key?: string } = {}): FakeEvent {
  const e = Object.assign(new FakeEvent(type), init, { target });
  for (const fn of root.listeners.get(type) ?? []) fn(e);
  return e;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("mountLoopDag: interactive FakeDOM behaviors", () => {
  let dag: LoopDag | null = null;
  let windowListeners: Map<string, (() => void)[]>;

  beforeEach(() => {
    for (const k of GLOBALS) savedGlobals[k] = (globalThis as Record<string, unknown>)[k];
    windowListeners = new Map();
  });

  afterEach(() => {
    dag?.destroy();
    dag = null;
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = savedGlobals[k];
  });

  function setup(initial: LoopDagModel = { ticketSlug: "cuddy-1", loop: LINEAR, tasks: [task("tsk-1", "build", { status: "doing" })], connected: true }) {
    const doc = new FakeDocument(`<div class="sv-loop-dag" data-dag-host></div>`, {});
    Object.assign(globalThis, {
      document: doc,
      window: {
        addEventListener: (type: string, fn: () => void) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
        removeEventListener: (type: string, fn: () => void) => windowListeners.set(type, (windowListeners.get(type) ?? []).filter((x) => x !== fn)),
      },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: class {},
      HTMLFormElement: FakeFormElement,
    });
    const host = doc.querySelector("[data-dag-host]")!;
    const acted: [string, LoopStripAction][] = [];
    const toasts: string[] = [];
    const openedTasks: string[] = [];
    let nextRes: { ok: boolean; loop?: LoopSnapshot; error?: string } = { ok: true };
    dag = mountLoopDag(host as never, {
      act: async (slug, action) => {
        acted.push([slug, action]);
        return nextRes;
      },
      toast: (text) => void toasts.push(text),
      openTask: (id) => void openedTasks.push(id),
      now: () => NOW,
    });
    dag.update(initial);
    const q = (sel: string) => host.querySelector(sel);
    const qa = (sel: string) => host.querySelectorAll(sel);
    const setField = (name: string, value: string) => {
      const el = q(`[data-dag-field="${name}"]`)!;
      el.value = value;
      emit(host, "input", el);
      return el;
    };
    return {
      doc,
      host,
      dag,
      acted,
      toasts,
      openedTasks,
      q,
      qa,
      setField,
      respond: (res: typeof nextRes) => (nextRes = res),
      pointerUp: async () => {
        for (const fn of windowListeners.get("pointerup") ?? []) fn();
        await flush();
      },
    };
  }

  test("selecting a node opens Step Inspector, clicking linked task calls openTask, clicking again collapses it", () => {
    const m = setup();
    expect(m.q("[data-dag-inspector]")).toBeNull();
    expect(m.qa("[data-dag-step]").length).toBe(5);
    expect(m.qa("[data-dag-edge]").length).toBe(4);

    m.q('[data-dag-step="build"]')!.click();
    expect(m.q('[data-dag-inspector][data-step="build"]')).not.toBeNull();
    expect(m.q('[data-dag-step="build"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(m.q('[data-dag-open-task="tsk-1"]')).not.toBeNull();

    m.q('[data-dag-open-task="tsk-1"]')!.click();
    expect(m.openedTasks).toEqual(["tsk-1"]);

    // Clicking the selected node again collapses the inspector.
    m.q('[data-dag-step="build"]')!.click();
    expect(m.q("[data-dag-inspector]")).toBeNull();
  });

  test("Skip with reason and Restore (require) send exact LOOP_ACTION payloads", async () => {
    const m = setup();
    m.q('[data-dag-step="verify"]')!.click();
    m.q('[data-dag-action="skip"]')!.click();
    expect(m.q('[data-dag-form="skip"]')).not.toBeNull();

    // Blank reason shows inline error and sends nothing.
    emit(m.host, "submit", m.q('[data-dag-form="skip"]')!);
    expect(m.acted).toEqual([]);
    expect(m.q("[data-dag-error]")!.textContent).toContain("skipped");

    m.setField("skipReason", "Manual QA in staging");
    const skippedLoop = loopOf(
      LINEAR.nodes.map((n) => (n.id === "verify" ? { ...n, state: "skipped" as const, skipReason: "Manual QA in staging", skippedBy: "human" as const } : n)),
      { revision: 3, activeStepId: "build" },
    );
    m.respond({ ok: true, loop: skippedLoop });
    emit(m.host, "submit", m.q('[data-dag-form="skip"]')!);
    await flush();
    expect(m.acted).toEqual([["cuddy-1", { action: "skip", stepId: "verify", reason: "Manual QA in staging" }]]);
    expect(m.q('[data-dag-action="restore"]')).not.toBeNull();

    m.respond({ ok: true, loop: LINEAR });
    m.q('[data-dag-action="restore"]')!.click();
    await flush();
    expect(m.acted.at(-1)).toEqual(["cuddy-1", { action: "require", stepId: "verify" }]);
    expect(m.q('[data-dag-action="skip"]')).not.toBeNull();
  });

  test("Rename, Rewire (set_deps with cycle prevention), and Remove send amend ops with expectedRevision", async () => {
    const m = setup();
    // 1. Rename
    m.q('[data-dag-step="verify"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    m.setField("renameLabel", "QA & Tests");
    m.setField("renameReason", "Clearer name");
    const renamedLoop = loopOf(
      LINEAR.nodes.map((n) => (n.id === "verify" ? { ...n, label: "QA & Tests" } : n)),
      { revision: 4, activeStepId: "build" },
    );
    m.respond({ ok: true, loop: renamedLoop });
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);
    await flush();
    expect(m.acted.at(-1)).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "rename_step", id: "verify", label: "QA & Tests" }],
        reason: "Clearer name",
        expectedRevision: 3,
      },
    ]);
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 4");

    // 2. Rewire (set_deps): verify's descendant (`ship`) MUST be disabled to prevent cycles!
    m.q('[data-dag-action="deps"]')!.click();
    expect(m.q('[data-dag-dep="ship"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-dep="plan"]')!.disabled).toBe(false);
    expect(m.q('[data-dag-dep="build"]')!.checked).toBe(true);
    const planCb = m.q('[data-dag-dep="plan"]')!;
    planCb.checked = true;
    emit(m.host, "change", planCb);
    m.setField("depsReason", "Also depend on plan");
    const rewiredLoop = { ...renamedLoop, revision: 5 };
    m.respond({ ok: true, loop: rewiredLoop });
    emit(m.host, "submit", m.q('[data-dag-form="deps"]')!);
    await flush();
    expect(m.acted.at(-1)).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "set_deps", id: "verify", after: ["build", "plan"] }],
        reason: "Also depend on plan",
        expectedRevision: 4,
      },
    ]);

    // 3. Remove step
    m.q('[data-dag-action="remove"]')!.click();
    expect(m.q("[data-dag-remove-caution]")!.textContent).toContain("predecessors");
    m.setField("removeReason", "Combined with ship");
    const removedLoop = loopOf(
      rewiredLoop.nodes.filter((n) => n.id !== "verify"),
      { revision: 6, activeStepId: "build" },
    );
    m.respond({ ok: true, loop: removedLoop });
    emit(m.host, "submit", m.q('[data-dag-form="remove"]')!);
    await flush();
    expect(m.acted.at(-1)).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "remove_step", id: "verify" }],
        reason: "Combined with ship",
        expectedRevision: 5,
      },
    ]);
    expect(m.q("[data-dag-inspector]")).toBeNull();
    expect(m.qa("[data-dag-step]").length).toBe(4);
  });

  test("single-node loop disables Remove button cleanly", () => {
    const m = setup({ ticketSlug: "cuddy-1", loop: loopOf([node("only", [])]), tasks: [], connected: true });
    m.q('[data-dag-step="only"]')!.click();
    expect(m.q('[data-dag-action="remove"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-action="remove"]')!.getAttribute("title")).toBe("A loop needs at least one step.");
  });

  test("+ Add step composer auto-slugs ID, prevents cycles across after/before, and sends add_step op", async () => {
    const m = setup();
    m.q("[data-dag-add-toggle]")!.click();
    expect(m.q("[data-dag-add-form]")).not.toBeNull();
    // Defaults to last non-handoff step (`verify`) checked in After.
    expect(m.q('[data-dag-add-after="verify"]')!.checked).toBe(true);
    // Ancestors of `verify` + `verify` itself are disabled in Before to prevent cycles!
    expect(m.q('[data-dag-add-before="verify"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-add-before="build"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-add-before="ship"]')!.disabled).toBe(false);

    m.setField("addLabel", "QA Sweep");
    expect(m.q("[data-dag-add-id-preview]")!.textContent).toBe("qa_sweep");

    // Uncheck verify, check build in After, and check ship in Before -> parallel branch!
    const verifyAfter = m.q('[data-dag-add-after="verify"]')!;
    verifyAfter.checked = false;
    emit(m.host, "change", verifyAfter);

    const buildAfter = m.q('[data-dag-add-after="build"]')!;
    buildAfter.checked = true;
    emit(m.host, "change", buildAfter);

    const shipBefore = m.q('[data-dag-add-before="ship"]')!;
    shipBefore.checked = true;
    emit(m.host, "change", shipBefore);
    // Now `ship` is disabled in After because it's chosen in Before.
    expect(m.q('[data-dag-add-after="ship"]')!.disabled).toBe(true);

    const evidenceSel = m.q('[data-dag-field="addEvidence"]')!;
    evidenceSel.value = "review";
    emit(m.host, "change", evidenceSel);

    m.setField("addReason", "Parallel QA pass");
    const addedLoop = loopOf(
      [
        ...LINEAR.nodes.slice(0, 4),
        node("qa_sweep", ["build"], { label: "QA Sweep", source: "human", evidenceKind: "review" }),
        { ...LINEAR.nodes[4]!, after: ["verify", "qa_sweep"] },
      ],
      { revision: 4, activeStepId: "build" },
    );
    m.respond({ ok: true, loop: addedLoop });
    emit(m.host, "submit", m.q("[data-dag-add-form]")!);
    await flush();

    expect(m.acted).toEqual([
      [
        "cuddy-1",
        {
          action: "amend",
          ops: [
            {
              op: "add_step",
              step: { id: "qa_sweep", label: "QA Sweep", kind: "work", after: ["build"], evidenceKind: "review" },
              before: ["ship"],
            },
          ],
          reason: "Parallel QA pass",
          expectedRevision: 3,
        },
      ],
    ]);
    expect(m.q("[data-dag-add-form]")).toBeNull();
    expect(m.q('[data-dag-step="qa_sweep"]')).not.toBeNull();
    expect(m.q('[data-dag-edge="build:qa_sweep"]')).not.toBeNull();
    expect(m.q('[data-dag-edge="qa_sweep:ship"]')).not.toBeNull();
  });

  test("backend rejection renders inline error, fires toast, and preserves typed draft", async () => {
    const m = setup();
    m.q('[data-dag-step="plan"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    m.setField("renameLabel", "Architecture");
    m.setField("renameReason", "Better match");
    m.respond({ ok: false, error: "The loop is at revision 4, not 3: someone changed it since you read it." });
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);
    await flush();
    expect(m.toasts).toEqual(["The loop is at revision 4, not 3: someone changed it since you read it."]);
    expect(m.q("[data-dag-error]")!.textContent).toContain("revision 4, not 3");
    // Open form and typed text survive so the user can retry without retyping.
    expect(m.q('[data-dag-field="renameLabel"]')!.value).toBe("Architecture");
    expect(m.q('[data-dag-field="renameReason"]')!.value).toBe("Better match");
  });

  test("periodic snapshot ticks while typing never wipe open forms or drafts; offline disables controls", async () => {
    const m = setup();
    m.q("[data-dag-add-toggle]")!.click();
    const labelInput = m.setField("addLabel", "Security Audit");
    m.setField("addReason", "Check auth boundary");
    labelInput.focus();
    const htmlBeforeTick = m.host.innerHTML;

    // Periodic snapshot updates arrive with a bumped revision and changed tasks while typing.
    m.dag.update({
      ticketSlug: "cuddy-1",
      loop: { ...LINEAR, revision: 9 },
      tasks: [task("tsk-1", "build"), task("tsk-2", "verify")],
      connected: true,
    });
    // Redraw was deferred while focused inside input — DOM untouched!
    expect(m.host.innerHTML).toBe(htmlBeforeTick);

    // Focus leaves the DAG: deferred snapshot draws, preserving the open form and typed drafts!
    labelInput.blur();
    emit(m.host, "focusout", labelInput);
    await flush();
    expect(m.q("[data-dag-add-form]")).not.toBeNull();
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 9");
    expect(m.q('[data-dag-field="addLabel"]')!.value).toBe("Security Audit");
    expect(m.q('[data-dag-field="addReason"]')!.value).toBe("Check auth boundary");

    // Offline disables `+ Add step` and submit; reconnect re-enables them.
    m.dag.update({ ticketSlug: "cuddy-1", loop: { ...LINEAR, revision: 9 }, tasks: [], connected: false });
    expect(m.q("[data-dag-add-toggle]")!.disabled).toBe(true);
    expect(m.q("[data-dag-add-submit]")!.disabled).toBe(true);
    m.dag.update({ ticketSlug: "cuddy-1", loop: { ...LINEAR, revision: 9 }, tasks: [], connected: true });
    expect(m.q("[data-dag-add-toggle]")!.disabled).toBe(false);
    expect(m.q("[data-dag-add-submit]")!.disabled).toBe(false);
  });

  test("mountLoopDag ignores older revision loop in LOOP_ACTION response when live model already advanced", async () => {
    const m = setup();
    let resolveAct!: (res: { ok: boolean; loop?: LoopSnapshot; error?: string }) => void;
    m.dag.destroy();
    dag = mountLoopDag(m.host as never, {
      act: (_slug, action) => {
        m.acted.push(["cuddy-1", action]);
        return new Promise((r) => (resolveAct = r));
      },
      toast: (text) => void m.toasts.push(text),
      openTask: () => {},
      now: () => NOW,
    });
    dag.update({ ticketSlug: "cuddy-1", loop: LINEAR, tasks: [], connected: true });
    m.q('[data-dag-step="plan"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    m.setField("renameLabel", "Spec");
    m.setField("renameReason", "Shorter");
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);

    // Newer rev 5 arrives while rev 3 -> rev 4 rename is in flight.
    const rev5 = loopOf(
      LINEAR.nodes.map((n) => (n.id === "plan" ? { ...n, label: "Live Rev 5" } : n)),
      { revision: 5, activeStepId: "build" },
    );
    dag.update({ ticketSlug: "cuddy-1", loop: rev5, tasks: [], connected: true });

    // Stale rev 4 action response resolves after rev 5 already landed.
    const rev4 = loopOf(
      LINEAR.nodes.map((n) => (n.id === "plan" ? { ...n, label: "Spec" } : n)),
      { revision: 4, activeStepId: "build" },
    );
    resolveAct({ ok: true, loop: rev4 });
    await flush();

    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 5");
    expect(m.q('[data-dag-step="plan"]')!.textContent).toContain("Live Rev 5");
  });

  test("deferred live push keeps baseRevision for optimistic concurrency, then redraws with notice, drafts, and caret on conflict", async () => {
    const m = setup();
    // Enable HTMLInputElement text-field caret restoration in focusKeeper.
    (globalThis as Record<string, unknown>).HTMLInputElement = FakeElement;
    m.q('[data-dag-step="plan"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    const labelInput = m.setField("renameLabel", "Architecture") as FakeElement & {
      selectionStart?: number;
      selectionEnd?: number;
      setSelectionRange?: (a: number, b: number) => void;
    };
    m.setField("renameReason", "Better match");
    let restoredRange: [number, number] | null = null;
    labelInput.selectionStart = 5;
    labelInput.selectionEnd = 5;
    labelInput.focus();

    // Deferred live push bumps graph to rev 4 (adds `audit`) while user is typing in renameLabel.
    const rev4 = loopOf([...LINEAR.nodes, node("audit", ["verify"], { label: "Audit" })], { revision: 4, activeStepId: "build" });
    m.dag.update({ ticketSlug: "cuddy-1", loop: rev4, tasks: [], connected: true });
    expect(m.q('[data-dag-step="audit"]')).toBeNull();
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 3");

    // Patch querySelector to observe setSelectionRange on the newly rendered renameLabel input.
    const origRestoreFocus = m.host.querySelector.bind(m.host);
    m.host.querySelector = ((sel: string) => {
      const el = origRestoreFocus(sel) as (FakeElement & { selectionStart?: number; selectionEnd?: number; setSelectionRange?: (a: number, b: number) => void }) | null;
      if (el && sel === '[data-dag-field="renameLabel"]' && typeof el.setSelectionRange !== "function") {
        el.selectionStart = 0;
        el.selectionEnd = 0;
        el.setSelectionRange = (a: number, b: number) => {
          el.selectionStart = a;
          el.selectionEnd = b;
          restoredRange = [a, b];
        };
      }
      return el;
    }) as typeof m.host.querySelector;

    // Submitting must send captured baseRevision (3), NEVER silently jump to deferred rev 4!
    m.respond({ ok: false, error: "The loop is at revision 4, not 3: someone changed it since you read it." });
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);
    await flush();

    expect(m.acted[0]).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "rename_step", id: "plan", label: "Architecture" }],
        reason: "Better match",
        expectedRevision: 3,
      },
    ]);
    // Graph redrew to rev 4, showing new `audit` step, preserving drafts, focus, caret, and inline notice.
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 4");
    expect(m.q('[data-dag-step="audit"]')).not.toBeNull();
    expect(m.q('[data-dag-field="renameLabel"]')!.value).toBe("Architecture");
    expect(m.q('[data-dag-field="renameReason"]')!.value).toBe("Better match");
    expect(m.doc.activeElement).toBe(m.q('[data-dag-field="renameLabel"]'));
    expect(restoredRange).toEqual([5, 5]);
    expect(m.q("[data-dag-notice]")!.textContent).toContain("rev 4");

    // Retrying now sends the updated baseRevision (4) and succeeds cleanly.
    const rev5 = loopOf(
      rev4.nodes.map((n) => (n.id === "plan" ? { ...n, label: "Architecture" } : n)),
      { revision: 5, activeStepId: "build" },
    );
    m.respond({ ok: true, loop: rev5 });
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);
    await flush();
    expect(m.acted[1]).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "rename_step", id: "plan", label: "Architecture" }],
        reason: "Better match",
        expectedRevision: 4,
      },
    ]);
    expect(m.q('[data-dag-form="rename"]')).toBeNull();
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 5");
  });

  test("topology push tests || review -> review -> tests prunes addBefore and depsAfter to prevent cycle deadlock", async () => {
    const m = setup({ ticketSlug: "cuddy-1", loop: DIAMOND, tasks: [], connected: true });
    m.q("[data-dag-add-toggle]")!.click();
    // Uncheck default `review` in After, check `tests` in After and `review` in Before (valid while parallel).
    const defaultReviewAfter = m.q('[data-dag-add-after="review"]')!;
    defaultReviewAfter.checked = false;
    emit(m.host, "change", defaultReviewAfter);

    const testsAfter = m.q('[data-dag-add-after="tests"]')!;
    testsAfter.checked = true;
    emit(m.host, "change", testsAfter);

    const reviewBefore = m.q('[data-dag-add-before="review"]')!;
    reviewBefore.checked = true;
    emit(m.host, "change", reviewBefore);
    expect(m.q('[data-dag-add-after="tests"]')!.checked).toBe(true);
    expect(m.q('[data-dag-add-before="review"]')!.checked).toBe(true);

    // Live topology push turns parallel `tests` || `review` into `review -> tests`!
    const serialized = loopOf(
      DIAMOND.nodes.map((n) => (n.id === "tests" ? { ...n, after: ["review"] } : n)),
      { revision: 2 },
    );
    m.dag.update({ ticketSlug: "cuddy-1", loop: serialized, tasks: [], connected: true });

    // `review` is pruned from addBefore (unchecked & disabled), while `tests` stays checked and ENABLED (no deadlock!).
    expect(m.q('[data-dag-add-before="review"]')!.checked).toBe(false);
    expect(m.q('[data-dag-add-before="review"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-add-after="tests"]')!.checked).toBe(true);
    expect(m.q('[data-dag-add-after="tests"]')!.disabled).toBe(false);

    // Submitting sends NO cyclic `before` entry.
    m.setField("addLabel", "Smoke");
    m.setField("addReason", "Add smoke step");
    m.respond({ ok: true, loop: { ...serialized, revision: 3 } });
    emit(m.host, "submit", m.q("[data-dag-add-form]")!);
    await flush();
    expect(m.acted[0]).toEqual([
      "cuddy-1",
      {
        action: "amend",
        ops: [{ op: "add_step", step: { id: "smoke", label: "Smoke", kind: "work", after: ["tests"] } }],
        reason: "Add smoke step",
        expectedRevision: 1,
      },
    ]);

    // Also verify `deps` editor prunes newly cyclic `depsAfter` when a topology push makes a selected dep a descendant.
    m.dag.update({ ticketSlug: "cuddy-1", loop: DIAMOND, tasks: [], connected: true });
    m.q('[data-dag-step="tests"]')!.click();
    m.q('[data-dag-action="deps"]')!.click();
    const reviewDep = m.q('[data-dag-dep="review"]')!;
    reviewDep.checked = true;
    emit(m.host, "change", reviewDep);
    const reversed = loopOf(
      DIAMOND.nodes.map((n) => (n.id === "review" ? { ...n, after: ["tests"] } : n)),
      { revision: 4 },
    );
    m.dag.update({ ticketSlug: "cuddy-1", loop: reversed, tasks: [], connected: true });
    expect(m.q('[data-dag-dep="review"]')!.disabled).toBe(true);
    expect(m.q('[data-dag-dep="review"]')!.checked).toBe(false);
  });

  test("switching tickets clears scrollLeft and focus without leaking; A -> B -> A ignores stale runAction", async () => {
    const m = setup();
    let resolveFirst!: (res: { ok: boolean; loop?: LoopSnapshot; error?: string }) => void;
    m.dag.destroy();
    dag = mountLoopDag(m.host as never, {
      act: (slug, action) => {
        m.acted.push([slug, action]);
        return new Promise((r) => (resolveFirst = r));
      },
      toast: (text) => void m.toasts.push(text),
      openTask: () => {},
      now: () => NOW,
    });
    const ticketAModel: LoopDagModel = { ticketSlug: "ticket-a", loop: { ...LINEAR, ticketSlug: "ticket-a" }, tasks: [], connected: true };
    const ticketBModel: LoopDagModel = { ticketSlug: "ticket-b", loop: { ...LINEAR, ticketSlug: "ticket-b" }, tasks: [], connected: true };
    dag.update(ticketAModel);

    // Scroll Ticket A canvas and focus its `build` step, then switch directly to Ticket B.
    const wrapA = m.q("[data-dag-canvas-wrap]") as FakeElement & { scrollLeft: number };
    wrapA.scrollLeft = 240;
    m.q('[data-dag-step="build"]')!.focus();
    m.q('[data-dag-step="build"]')!.click();
    expect(m.q('[data-dag-inspector][data-step="build"]')).not.toBeNull();

    dag.update(ticketBModel);
    const wrapB = m.q("[data-dag-canvas-wrap]") as FakeElement & { scrollLeft?: number };
    expect(wrapB.scrollLeft ?? 0).toBe(0);
    expect(m.q("[data-dag-inspector]")).toBeNull();
    expect(m.doc.activeElement).not.toBe(m.q('[data-dag-step="build"]'));

    // Now test A -> B -> A ABA race while a rename action from the first visit to A is still in flight.
    dag.update(ticketAModel);
    m.q('[data-dag-step="plan"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    m.setField("renameLabel", "Stale Rename");
    m.setField("renameReason", "First visit");
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);

    // Switch A -> B -> A while first request is still pending.
    dag.update(ticketBModel);
    dag.update(ticketAModel);
    m.q("[data-dag-add-toggle]")!.click();
    m.setField("addLabel", "Fresh Draft");

    // Stale failure from visit 1 must NOT toast, show an error, or clobber visit 2's open composer.
    resolveFirst({ ok: false, error: "Stale ABA error" });
    await flush();
    expect(m.toasts).toEqual([]);
    expect(m.q("[data-dag-error]")).toBeNull();
    expect(m.q('[data-dag-field="addLabel"]')!.value).toBe("Fresh Draft");

    // Also verify a stale `{ ok: true, loop }` ABA response cannot overwrite visit 2's loop or close its composer.
    dag.update(ticketAModel);
    m.q('[data-dag-step="plan"]')!.click();
    m.q('[data-dag-action="rename"]')!.click();
    m.setField("renameLabel", "Stale Success");
    m.setField("renameReason", "First visit");
    emit(m.host, "submit", m.q('[data-dag-form="rename"]')!);
    dag.update(ticketBModel);
    dag.update(ticketAModel);
    m.q("[data-dag-add-toggle]")!.click();
    m.setField("addLabel", "Keep Open");
    resolveFirst({
      ok: true,
      loop: loopOf(
        LINEAR.nodes.map((n) => (n.id === "plan" ? { ...n, label: "Stale Success" } : n)),
        { ticketSlug: "ticket-a", revision: 99, activeStepId: "build" },
      ),
    });
    await flush();
    expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 3");
    expect(m.q('[data-dag-field="addLabel"]')!.value).toBe("Keep Open");
  });

  test("30s elapsed-time clock pauses when hidden via setVisible(false) or ancestor [hidden] and resumes on return", () => {
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
    (globalThis as Record<string, unknown>).setInterval = (fn: () => void, ms: number) => {
      intervals.push({ fn, ms, cleared: false });
      return intervals.length - 1;
    };
    (globalThis as Record<string, unknown>).clearInterval = (id: number) => {
      if (intervals[id]) intervals[id]!.cleared = true;
    };
    try {
      const doc = new FakeDocument(`<section data-pane><div class="sv-loop-dag" data-dag-host></div></section>`, {});
      Object.assign(globalThis, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        Element: FakeElement,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        HTMLSelectElement: class {},
        HTMLDetailsElement: class {},
        HTMLFormElement: FakeFormElement,
      });
      const pane = doc.querySelector("[data-pane]")!;
      const host = doc.querySelector("[data-dag-host]")!;
      Object.defineProperty(host, "isConnected", { get: () => doc.contains(host), configurable: true });
      let nowMs = NOW;
      dag = mountLoopDag(host as never, {
        act: async () => ({ ok: true }),
        toast: () => {},
        openTask: () => {},
        now: () => nowMs,
      });
      dag.update({ ticketSlug: "cuddy-1", loop: LINEAR, tasks: [], connected: true });
      expect(intervals.length).toBe(1);
      expect(intervals[0]!.ms).toBe(LOOP_CLOCK_MS);
      expect(intervals[0]!.cleared).toBe(false);

      // Switching away (Insights/Settings) stops the interval immediately.
      dag.setVisible(false);
      expect(intervals[0]!.cleared).toBe(true);

      // Returning refreshes elapsed time immediately and restarts the interval.
      nowMs += 3 * 60_000;
      dag.setVisible(true);
      expect(intervals.length).toBe(2);
      expect(intervals[1]!.cleared).toBe(false);
      expect(host.querySelector("[data-dag-elapsed]")!.textContent).toBe("15m");

      // Hiding an ancestor via [hidden] also stops the interval on tick via closest("[hidden]").
      pane.hidden = true;
      intervals[1]!.fn();
      expect(intervals[1]!.cleared).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).setInterval = origSetInterval;
      (globalThis as Record<string, unknown>).clearInterval = origClearInterval;
    }
  });

  describe("a graph wider than its canvas (the narrow Side Panel)", () => {
    // Laid out as Chromium would at 360px: the canvas at x 0, each step at its own `left` less the canvas's scroll.
    // A canvas under a hidden ancestor (another tab shown) has no box: it reads 0 wide and 0 scrolled, and ignores a scroll.
    const VIEW = 360;
    const proto = FakeElement.prototype as unknown as Record<string, unknown>;
    const ownRect = proto.getBoundingClientRect;
    let scrolls = new WeakMap<object, number>();
    let laidOut = true;
    const rect = (left: number, width: number) => ({ left, right: left + width, width, top: 0, bottom: 0, height: 0 });
    const x = (col: number) => PAD_X + col * (NODE_W + COL_GAP);
    const centred = (col: number) => x(col) - (VIEW - NODE_W) / 2;
    const model = (loop: LoopSnapshot): LoopDagModel => ({ ticketSlug: "cuddy-1", loop, tasks: [], connected: true });
    const advance = (loop: LoopSnapshot, to: string, revision: number): LoopSnapshot =>
      loopOf(
        loop.nodes.map((n) => (n.id === loop.activeStepId ? { ...n, state: "done" as const } : n.id === to ? { ...n, state: "active" as const, enteredAt: NOW } : n)),
        { revision, activeStepId: to },
      );

    beforeEach(() => {
      scrolls = new WeakMap();
      laidOut = true;
      proto.getBoundingClientRect = function (this: FakeElement) {
        if (this.hasAttribute("data-dag-canvas-wrap")) return rect(0, laidOut ? VIEW : 0);
        const step = this.getAttribute("data-dag-step");
        if (step === null) return (ownRect as () => unknown).call(this);
        const wrap = this.closest("[data-dag-canvas-wrap]")!;
        return rect(Number(/left:(\d+)px/.exec(this.getAttribute("style") ?? "")![1]) - (scrolls.get(wrap) ?? 0), NODE_W);
      };
      Object.defineProperty(proto, "clientWidth", { get(this: FakeElement) { return laidOut && this.hasAttribute("data-dag-canvas-wrap") ? VIEW : 0; }, configurable: true });
      Object.defineProperty(proto, "scrollLeft", {
        get(this: object) {
          return laidOut ? (scrolls.get(this) ?? 0) : 0;
        },
        set(this: object, v: number) {
          if (laidOut) scrolls.set(this, v);
        },
        configurable: true,
      });
    });
    afterEach(() => {
      proto.getBoundingClientRect = ownRect;
      delete proto.clientWidth;
      delete proto.scrollLeft;
    });

    test("reveals the step under way when a ticket's graph is first shown and whenever the step under way changes, forward or back; a push for the same step leaves his pan alone", () => {
      const m = setup(model(LINEAR));
      const wrap = () => m.q("[data-dag-canvas-wrap]") as unknown as { scrollLeft: number };
      // Build (the third column) is under way: centred in the canvas.
      expect(wrap().scrollLeft).toBe(centred(2));

      // He pans back to the start; a push for the same step leaves the graph where he put it.
      wrap().scrollLeft = 0;
      m.dag.update(model({ ...LINEAR, revision: 4 }));
      expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 4");
      expect(wrap().scrollLeft).toBe(0);

      // The loop moves on to Verify: revealed.
      const verify = advance(LINEAR, "verify", 5);
      m.dag.update(model(verify));
      expect(wrap().scrollLeft).toBe(centred(3));

      // And back to Build, a step revealed before: a change all the same, so revealed again.
      wrap().scrollLeft = 0;
      m.dag.update(model({ ...LINEAR, revision: 6 }));
      expect(wrap().scrollLeft).toBe(centred(2));
    });

    test("the step under way changing while he presses in the graph waits for the release, measured on the graph drawn", async () => {
      const m = setup(model(LINEAR));
      const wrap = () => m.q("[data-dag-canvas-wrap]") as unknown as { scrollLeft: number };
      wrap().scrollLeft = 0;
      emit(m.host, "pointerdown", m.q('[data-dag-step="read"]')!);
      m.dag.update(model(advance(LINEAR, "verify", 4)));
      expect(wrap().scrollLeft).toBe(0);
      await m.pointerUp();
      expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 4");
      expect(wrap().scrollLeft).toBe(centred(3));
    });

    test("the step under way changing while he types is revealed only once the deferred graph is drawn, at its new place", async () => {
      const m = setup(model(LINEAR));
      const wrap = () => m.q("[data-dag-canvas-wrap]") as unknown as { scrollLeft: number };
      m.q("[data-dag-add-toggle]")!.click();
      const label = m.setField("addLabel", "QA Sweep");
      label.focus();
      // Lint goes in before Verify, which moves a column right and is now under way.
      const nodes = LINEAR.nodes.map((n) =>
        n.id === "build" ? { ...n, state: "done" as const } : n.id === "verify" ? { ...n, after: ["lint"], state: "active" as const, enteredAt: NOW } : n,
      );
      const inserted = loopOf([...nodes.slice(0, 3), node("lint", ["build"], { state: "done" }), ...nodes.slice(3)], { revision: 4, activeStepId: "verify" });
      m.dag.update(model(inserted));
      // Still the old graph under his typing: nothing moved, and nothing counted as revealed.
      expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 3");
      expect(wrap().scrollLeft).toBe(centred(2));

      label.blur();
      emit(m.host, "focusout", label);
      await flush();
      expect(m.q("[data-dag-revision]")!.textContent).toBe("rev 4");
      expect(m.q('[data-dag-field="addLabel"]')!.value).toBe("QA Sweep");
      expect(wrap().scrollLeft).toBe(centred(4));
    });

    test("a redraw while the Ticket tab is hidden (an action's reply) keeps his pan for his return, and the step under way is not revealed over it", () => {
      const m = setup(model(LINEAR));
      const wrap = () => m.q("[data-dag-canvas-wrap]") as unknown as { scrollLeft: number };
      wrap().scrollLeft = 400;
      emit(m.host, "scroll", m.q("[data-dag-canvas-wrap]")!);

      // He switches to Terminal; the reply to his Rename lands and redraws a new canvas under the hidden pane.
      laidOut = false;
      m.dag.setVisible(false);
      m.dag.update(model(loopOf(LINEAR.nodes.map((n) => (n.id === "plan" ? { ...n, label: "Design" } : n)), { revision: 4, activeStepId: "build" })));
      expect(m.q('[data-dag-step="plan"]')!.textContent).toContain("Design");

      // Back on the Ticket tab: where he left it.
      laidOut = true;
      m.dag.setVisible(true);
      expect(wrap().scrollLeft).toBe(400);
    });
  });

  test("SVG <marker> IDs are scoped uniquely per mountLoopDag instance and custom loopDagHtml idPrefix", () => {
    const doc = new FakeDocument(`<div data-host-a></div><div data-host-b></div>`, {});
    Object.assign(globalThis, {
      document: doc,
      window: { addEventListener: () => {}, removeEventListener: () => {} },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: class {},
      HTMLFormElement: FakeFormElement,
    });
    const hostA = doc.querySelector("[data-host-a]")!;
    const hostB = doc.querySelector("[data-host-b]")!;
    const deps = { act: async () => ({ ok: true }), toast: () => {}, openTask: () => {}, now: () => NOW };
    const dagA = mountLoopDag(hostA as never, deps);
    const dagB = mountLoopDag(hostB as never, deps);
    try {
      const model: LoopDagModel = { ticketSlug: "cuddy-1", loop: LINEAR, tasks: [], connected: true };
      dagA.update(model);
      dagB.update(model);
      const idsA = hostA.querySelectorAll("marker").map((el) => el.id);
      const idsB = hostB.querySelectorAll("marker").map((el) => el.id);
      expect(idsA.length).toBe(5);
      expect(idsB.length).toBe(5);
      for (const id of idsA) expect(idsB).not.toContain(id);
      for (const edge of hostA.querySelectorAll("[data-dag-edge]")) {
        const ref = edge.getAttribute("marker-end") ?? "";
        expect(idsA.some((id) => ref === `url(#${id})`)).toBe(true);
      }
      for (const edge of hostB.querySelectorAll("[data-dag-edge]")) {
        const ref = edge.getAttribute("marker-end") ?? "";
        expect(idsB.some((id) => ref === `url(#${id})`)).toBe(true);
      }
      // Pure helper supports explicit custom prefix too.
      const custom = loopDagHtml(model, freshDagUi(), NOW, "custom-7");
      expect(custom).toContain('id="custom-7-arrow-active"');
      expect(custom).toContain('marker-end="url(#custom-7-arrow-active)"');
    } finally {
      dagA.destroy();
      dagB.destroy();
    }
  });

  test("live transition active -> done closes open skip form and blocks stale skip submission", async () => {
    const m = setup();
    m.q('[data-dag-step="build"]')!.click();
    m.q('[data-dag-action="skip"]')!.click();
    const skipInput = m.setField("skipReason", "Not needed");
    skipInput.focus();
    const staleForm = m.q('[data-dag-form="skip"]')!;
    expect(staleForm).not.toBeNull();

    // Pure HTML guard refuses to render skip form for a completed step.
    const doneLoop = loopOf(
      LINEAR.nodes.map((n) => (n.id === "build" ? { ...n, state: "done" as const, completedAt: NOW } : n)),
      { revision: 3, activeStepId: null },
    );
    const doneHtml = loopDagHtml(
      { ticketSlug: "cuddy-1", loop: doneLoop, tasks: [], connected: true },
      { ...freshDagUi(), selected: "build", editor: "skip" },
      NOW,
    );
    expect(doneHtml).not.toContain('data-dag-form="skip"');

    // Live transition active -> done closes the open skip form immediately even while focused inside input.
    m.dag.update({ ticketSlug: "cuddy-1", loop: doneLoop, tasks: [], connected: true });
    expect(m.q('[data-dag-form="skip"]')).toBeNull();

    // Submitting a stale form reference sends ZERO actions so the completed step is never overwritten to skipped.
    emit(m.host, "submit", staleForm);
    await flush();
    expect(m.acted).toEqual([]);
  });
});

// ── 3. Real background.ts LOOP_ACTION amend forwarding ────────────────────────

describe("background.ts LOOP_ACTION amend plumbing", () => {
  test("forwards amend ops, reason, and expectedRevision over loop.action with zero terminal sends", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.__CUDDY_EXT_BUILD_ID__ = "testbuild";
      globalThis.__CUDDY_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        sent = [];
        handlers = {};
        constructor(url) { this.url = url; sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
        serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      };
      const tab = { id: 1, windowId: 1, url: "http://localhost:3000/", title: "App", active: true, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          getURL: (path) => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + path,
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async () => [{ documentId: "doc", result: tab.url }] },
        tabs: { query: async () => [tab], get: async () => tab, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };
      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [], threads: [], bindings: [], tasks: [], loops: {}, workspaces: [] });
      await sleep(10);
      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://x/app.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      portMsg[0]({
        type: "LOOP_ACTION",
        requestId: "amend-1",
        ticketSlug: "cuddy-1",
        action: {
          action: "amend",
          ops: [{ op: "add_step", step: { id: "qa_sweep", label: "QA Sweep", kind: "work", after: ["build"] }, before: ["ship"] }],
          reason: "Parallel QA",
          expectedRevision: 3,
        },
      });
      await sleep(10);
      const wire = ws.sent.filter((m) => m.type === "loop.action");
      ws.serve({
        type: "loop.action.result",
        requestId: "amend-1",
        ok: true,
        loop: { version: 1, ticketSlug: "cuddy-1", revision: 4, profile: "change", activeStepId: null, nodes: [], warnings: [], problems: [] },
      });
      await sleep(10);
      const results = panelMsgs.filter((m) => m.type === "LOOP_ACTION_RESULT");
      const typed = ws.sent.filter((m) => ["feedback.send", "selection.send", "thread.reply", "thread.deliver", "session.prompt.respond"].includes(m.type));
      console.log(JSON.stringify({ wire, results, typed }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`amend harness failed:\n${res.stderr.toString()}`);
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as Record<string, any>;
    expect(out.wire).toEqual([
      {
        type: "loop.action",
        requestId: "amend-1",
        ticketSlug: "cuddy-1",
        action: "amend",
        ops: [{ op: "add_step", step: { id: "qa_sweep", label: "QA Sweep", kind: "work", after: ["build"] }, before: ["ship"] }],
        reason: "Parallel QA",
        expectedRevision: 3,
      },
    ]);
    expect(out.results).toEqual([{ type: "LOOP_ACTION_RESULT", requestId: "amend-1", ok: true, loop: expect.objectContaining({ revision: 4 }) }]);
    expect(out.typed).toEqual([]);
  });
});

// ── 4. sea-nav.ts Full-Tab vs Side Panel mounting ───────────────────────────

describe("sea-nav.ts mounting: the DAG in the full tab and the narrow Side Panel", () => {
  beforeEach(() => {
    for (const k of GLOBALS) savedGlobals[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = savedGlobals[k];
  });

  function mountNav(showTimeline: boolean) {
    const doc = new FakeDocument(`<section class="sea-pane"><div class="sea-scroll" data-sea-root></div></section>`, {});
    Object.assign(globalThis, {
      document: doc,
      window: { addEventListener: () => {}, removeEventListener: () => {} },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: FakeElement,
      HTMLFormElement: FakeFormElement,
    });
    const root = doc.querySelector("[data-sea-root]")!;
    const asked: { req: PanelHubRequest; resolve: (r: unknown) => void }[] = [];
    const nav = mountSeaNav(root as never, {
      ask: (req) => new Promise((resolve) => asked.push({ req, resolve })) as never,
      attach: () => {},
      mapProject: () => {},
      focusTabs: () => {},
      groupTabs: () => {},
      showTab: () => {},
      toast: () => {},
      showTimeline,
      now: () => NOW,
    });
    const sea: ChromeSeaSnapshot = { at: NOW, summary: { waiting: 0, sailing: 0, anchored: 0, shippedToday: 0 }, liveNow: [], projects: [], harbor: [], availableProjects: ["cuddy"] };
    const ctx: SeaNavContext = {
      connected: true,
      attachedKey: null,
      attachable: new Set(),
      mapping: new Set(),
      openTabs: { matched: [], bySession: new Map(), byProject: new Map(), deck: [] },
      projects: ["cuddy"],
      sessions: [],
      tickets: [{ slug: "cuddy-1", title: "DAG ticket", status: "in_progress", project: "cuddy" }],
      tasks: [task("tsk-plan", "build", { source: "agent", status: "todo", title: "Implement layout" })],
      annotations: [],
      loops: {},
    };
    nav.render(sea, ctx);
    const ticketDetail: ChromeTicketDetail = {
      slug: "cuddy-1",
      title: "DAG ticket",
      status: "in_progress",
      project: "cuddy",
      deliverable: "change",
      isEpic: false,
      description: "",
      requirements: "",
      technicalDetails: "",
      story: "",
      blockedReason: null,
      externalRef: null,
      filedBy: "you",
      createdAt: NOW,
      updatedAt: NOW,
      waitsOn: [],
      holdsUp: [],
      workspace: null,
      sessionKey: null,
      loop: loopOf([node("read", []), node("build", ["read"]), node("ship", ["build"], { kind: "handoff" })]),
      tasks: [],
      annotations: [],
    };
    return { doc, root, nav, asked, sea, ctx, ticketDetail };
  }

  test("showTimeline: true mounts interactive DAG even on unstarted loops and updates detail cleanly on LOOP_ACTION", async () => {
    const m = mountNav(true);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const getReq = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      getReq.resolve({ type: "TICKET_GET_RESULT", requestId: getReq.req.requestId, ok: true, ticket: m.ticketDetail });
      await flush();

      expect(m.doc.querySelector("[data-loop-dag]")).not.toBeNull();
      expect(m.doc.querySelector("[data-loop-toggle]")).toBeNull();

      // Clicking a linked agent task unfolds the collapsed Agent plan and flashes the row.
      m.doc.querySelector('[data-dag-step="build"]')!.click();
      expect(m.doc.querySelector(".td-plan")!.open).toBe(false);
      m.doc.querySelector('[data-dag-open-task="tsk-plan"]')!.click();
      expect(m.doc.querySelector(".td-plan")!.open).toBe(true);
      expect(m.doc.querySelector('[data-sv-task="tsk-plan"]')!.classList.contains("is-flash")).toBe(true);

      // Amend via DAG updates loop even for a non-workspace ticket (ctx.loops has no entry), surviving a subsequent push!
      m.doc.querySelector('[data-dag-action="rename"]')!.click();
      const label = m.doc.querySelector('[data-dag-field="renameLabel"]')!;
      label.value = "Implement";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", label);
      const reason = m.doc.querySelector('[data-dag-field="renameReason"]')!;
      reason.value = "Clearer";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", reason);
      // Clicking Save shifts focus out of the text input onto the confirm button.
      m.doc.querySelector("[data-dag-confirm]")!.focus();
      emit(m.doc.querySelector(".sv-loop-dag")!, "submit", m.doc.querySelector('[data-dag-form="rename"]')!);

      const loopReq = m.asked.find((a) => a.req.type === "LOOP_ACTION")!;
      const updated = loopOf(
        m.ticketDetail.loop.nodes.map((n) => (n.id === "build" ? { ...n, label: "Implement" } : n)),
        { revision: 2 },
      );
      loopReq.resolve({ type: "LOOP_ACTION_RESULT", requestId: loopReq.req.requestId, ok: true, loop: updated });
      await flush();
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Implement");
      // Subsequent threads.updated push (still with empty ctx.loops) must NOT revert back to rev 1!
      m.nav.render(m.sea, { ...m.ctx, loops: {} });
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Implement");
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");
    } finally {
      m.nav.destroy();
    }
  });

  test("showTimeline: false (the Side Panel's Ticket tab) mounts the same DAG, unstarted loops included, keeps typing through a push, and updates on LOOP_ACTION", async () => {
    const m = mountNav(false);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const getReq = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      // An unstarted loop (every step pending): the Side Panel draws it too, since the DAG is where steps are edited before a run.
      expect(m.ticketDetail.loop.nodes.every((n) => n.state === "pending")).toBe(true);
      getReq.resolve({ type: "TICKET_GET_RESULT", requestId: getReq.req.requestId, ok: true, ticket: m.ticketDetail });
      await flush();

      const host = m.doc.querySelector(".sv-loop-dag")!;
      expect(host.hidden).toBe(false);
      expect(m.doc.querySelector("[data-loop-dag]")).not.toBeNull();
      expect(m.doc.querySelectorAll("[data-dag-step]").length).toBe(3);
      expect(m.doc.querySelector(".loop-strip")).toBeNull();
      expect(m.doc.querySelector("[data-loop-toggle]")).toBeNull();
      // Still the narrow surface: no Timeline fold.
      expect(m.doc.querySelector("[data-td-timeline]")).toBeNull();

      // + Add step: his typing survives a push that redraws the ticket's body.
      m.doc.querySelector("[data-dag-add-toggle]")!.click();
      const label = m.doc.querySelector('[data-dag-field="addLabel"]')!;
      label.focus();
      label.value = "QA Sweep";
      emit(host, "input", label);
      m.nav.render(m.sea, { ...m.ctx, tasks: [...m.ctx.tasks, task("tsk-human", null, { source: "human", title: "Follow-up check" })] });
      expect(m.doc.querySelector('[data-dag-field="addLabel"]')).toBe(label);
      expect(label.value).toBe("QA Sweep");
      expect(m.doc.activeElement).toBe(label);
      const reason = m.doc.querySelector('[data-dag-field="addReason"]')!;
      reason.value = "Release checklist";
      emit(host, "input", reason);
      // Leaving the field for Add step draws the push he typed through, his composer kept.
      m.doc.querySelector("[data-dag-add-submit]")!.focus();
      emit(m.root, "focusout", reason);
      await flush();
      expect(m.doc.querySelector(".td-mine")!.textContent).toContain("Follow-up check");
      expect(m.doc.querySelector('[data-dag-field="addLabel"]')!.value).toBe("QA Sweep");
      expect(m.doc.querySelector('[data-dag-field="addReason"]')!.value).toBe("Release checklist");
      emit(host, "submit", m.doc.querySelector("[data-dag-add-form]")!);

      // The change goes through LOOP_ACTION, as on the full tab.
      const loopReq = m.asked.find((a) => a.req.type === "LOOP_ACTION")!;
      expect(loopReq.req).toMatchObject({
        type: "LOOP_ACTION",
        ticketSlug: "cuddy-1",
        action: {
          action: "amend",
          ops: [{ op: "add_step", step: { id: "qa_sweep", label: "QA Sweep", kind: "work", after: ["build"] } }],
          reason: "Release checklist",
          expectedRevision: 1,
        },
      });
      const added = loopOf([...m.ticketDetail.loop.nodes, node("qa_sweep", ["build"], { label: "QA Sweep", source: "human" })], { revision: 2 });
      loopReq.resolve({ type: "LOOP_ACTION_RESULT", requestId: loopReq.req.requestId, ok: true, loop: added });
      await flush();
      expect(m.doc.querySelector('[data-dag-step="qa_sweep"]')!.textContent).toContain("QA Sweep");
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");
    } finally {
      m.nav.destroy();
    }
  });

  test("newer live push during LOOP_ACTION wins over slower action response (recentLoops seenSig)", async () => {
    const m = mountNav(true);
    try {
      const rev3 = loopOf(LINEAR.nodes, { revision: 3, activeStepId: "build" });
      const liveCtx: SeaNavContext = { ...m.ctx, loops: { "cuddy-1": rev3 } };
      m.nav.render(m.sea, liveCtx);
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const getReq = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      getReq.resolve({ type: "TICKET_GET_RESULT", requestId: getReq.req.requestId, ok: true, ticket: { ...m.ticketDetail, loop: rev3 } });
      await flush();

      // User starts rename on `build` (rev 3 -> rev 4).
      m.doc.querySelector('[data-dag-step="build"]')!.click();
      m.doc.querySelector('[data-dag-action="rename"]')!.click();
      const label = m.doc.querySelector('[data-dag-field="renameLabel"]')!;
      label.value = "Action Rev 4";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", label);
      const reason = m.doc.querySelector('[data-dag-field="renameReason"]')!;
      reason.value = "Clearer";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", reason);
      // Clicking Save shifts focus out of the text input onto the confirm button.
      m.doc.querySelector("[data-dag-confirm]")!.focus();
      emit(m.doc.querySelector(".sv-loop-dag")!, "submit", m.doc.querySelector('[data-dag-form="rename"]')!);

      // While LOOP_ACTION is in flight, live push advances to rev 5!
      const rev5 = loopOf(
        rev3.nodes.map((n) => (n.id === "build" ? { ...n, label: "Live Rev 5" } : n)),
        { revision: 5, activeStepId: "build" },
      );
      m.nav.render(m.sea, { ...liveCtx, loops: { "cuddy-1": rev5 } });
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 5");

      // Now slower LOOP_ACTION resolves with rev 4 -> live rev 5 MUST win, and stay winning on later renders!
      const loopReq = m.asked.find((a) => a.req.type === "LOOP_ACTION")!;
      const rev4 = loopOf(
        rev3.nodes.map((n) => (n.id === "build" ? { ...n, label: "Action Rev 4" } : n)),
        { revision: 4, activeStepId: "build" },
      );
      loopReq.resolve({ type: "LOOP_ACTION_RESULT", requestId: loopReq.req.requestId, ok: true, loop: rev4 });
      await flush();

      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 5");
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Live Rev 5");
      m.nav.render(m.sea, { ...liveCtx, loops: { "cuddy-1": rev5 } });
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 5");
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Live Rev 5");
    } finally {
      m.nav.destroy();
    }
  });

  test("older in-flight TICKET_GET resolving after LOOP_ACTION cannot overwrite amended loop or clear recentLoops", async () => {
    const m = mountNav(true);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const get1 = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      get1.resolve({ type: "TICKET_GET_RESULT", requestId: get1.req.requestId, ok: true, ticket: m.ticketDetail });
      await flush();

      // Trigger a background TICKET_GET #2 (e.g. pushed ticket summary updatedAt moved) and leave it in flight.
      m.nav.render(m.sea, {
        ...m.ctx,
        tickets: [{ slug: "cuddy-1", title: "DAG ticket", status: "in_progress", project: "cuddy", updatedAt: NOW + 1000 }],
      });
      const get2 = m.asked.filter((a) => a.req.type === "TICKET_GET")[1]!;
      expect(get2).toBeDefined();

      // While TICKET_GET #2 is still in flight, user renames `build` -> `Implement` (rev 2).
      m.doc.querySelector('[data-dag-step="build"]')!.click();
      m.doc.querySelector('[data-dag-action="rename"]')!.click();
      const label = m.doc.querySelector('[data-dag-field="renameLabel"]')!;
      label.value = "Implement";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", label);
      const reason = m.doc.querySelector('[data-dag-field="renameReason"]')!;
      reason.value = "Clearer";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", reason);
      // Clicking Save shifts focus out of the text input onto the confirm button.
      m.doc.querySelector("[data-dag-confirm]")!.focus();
      emit(m.doc.querySelector(".sv-loop-dag")!, "submit", m.doc.querySelector('[data-dag-form="rename"]')!);

      const loopReq = m.asked.find((a) => a.req.type === "LOOP_ACTION")!;
      const rev2 = loopOf(
        m.ticketDetail.loop.nodes.map((n) => (n.id === "build" ? { ...n, label: "Implement" } : n)),
        { revision: 2 },
      );
      loopReq.resolve({ type: "LOOP_ACTION_RESULT", requestId: loopReq.req.requestId, ok: true, loop: rev2 });
      await flush();
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");

      // Now older TICKET_GET #2 resolves with pre-amend rev 1 -> must NOT revert rev 2!
      get2.resolve({
        type: "TICKET_GET_RESULT",
        requestId: get2.req.requestId,
        ok: true,
        ticket: { ...m.ticketDetail, updatedAt: NOW + 1000 },
      });
      await flush();

      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Implement");
      // Survives subsequent renders too (recentLoops was not wiped).
      m.nav.render(m.sea, { ...m.ctx, loops: {} });
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Implement");
    } finally {
      m.nav.destroy();
    }
  });

  test("non-live ticket conflict triggers TICKET_GET refresh, redraws new rev keeping drafts & focus, and retries cleanly", async () => {
    const m = mountNav(true);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const get1 = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      get1.resolve({ type: "TICKET_GET_RESULT", requestId: get1.req.requestId, ok: true, ticket: m.ticketDetail });
      await flush();

      m.doc.querySelector('[data-dag-step="build"]')!.click();
      m.doc.querySelector('[data-dag-action="rename"]')!.click();
      const label = m.doc.querySelector('[data-dag-field="renameLabel"]')!;
      label.value = "Implement";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", label);
      const reason = m.doc.querySelector('[data-dag-field="renameReason"]')!;
      reason.value = "Clearer";
      emit(m.doc.querySelector(".sv-loop-dag")!, "input", reason);
      label.focus();
      emit(m.doc.querySelector(".sv-loop-dag")!, "submit", m.doc.querySelector('[data-dag-form="rename"]')!);

      // Hub rejects with revision conflict (rev 2 != 1).
      const loopReq1 = m.asked.find((a) => a.req.type === "LOOP_ACTION")!;
      expect(loopReq1.req.type === "LOOP_ACTION" && loopReq1.req.action.action === "amend" ? loopReq1.req.action.expectedRevision : null).toBe(1);
      loopReq1.resolve({
        type: "LOOP_ACTION_RESULT",
        requestId: loopReq1.req.requestId,
        ok: false,
        error: "The loop is at revision 2, not 1: someone changed it since you read it.",
      });
      await flush();

      // sea-nav immediately triggered a fresh TICKET_GET to recover from the stale non-live revision!
      const refreshGets = m.asked.filter((a) => a.req.type === "TICKET_GET");
      expect(refreshGets.length).toBe(2);
      const rev2 = loopOf([...m.ticketDetail.loop.nodes, node("lint", ["build"], { label: "Lint" })], { revision: 2 });
      refreshGets[1]!.resolve({
        type: "TICKET_GET_RESULT",
        requestId: refreshGets[1]!.req.requestId,
        ok: true,
        ticket: { ...m.ticketDetail, loop: rev2 },
      });
      await flush();

      // Graph redrew to rev 2 even while focused in renameLabel, preserving drafts, focus, and showing inline notice.
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 2");
      expect(m.doc.querySelector('[data-dag-step="lint"]')).not.toBeNull();
      expect(m.doc.querySelector('[data-dag-field="renameLabel"]')!.value).toBe("Implement");
      expect(m.doc.querySelector('[data-dag-field="renameReason"]')!.value).toBe("Clearer");
      expect(m.doc.activeElement).toBe(m.doc.querySelector('[data-dag-field="renameLabel"]'));
      expect(m.doc.querySelector("[data-dag-notice]")!.textContent).toContain("rev 2");

      // Retrying now sends expectedRevision: 2 and succeeds!
      emit(m.doc.querySelector(".sv-loop-dag")!, "submit", m.doc.querySelector('[data-dag-form="rename"]')!);
      const loopReq2 = m.asked.filter((a) => a.req.type === "LOOP_ACTION")[1]!;
      expect(loopReq2.req.type === "LOOP_ACTION" && loopReq2.req.action.action === "amend" ? loopReq2.req.action.expectedRevision : null).toBe(2);
      const rev3 = loopOf(
        rev2.nodes.map((n) => (n.id === "build" ? { ...n, label: "Implement" } : n)),
        { revision: 3 },
      );
      loopReq2.resolve({ type: "LOOP_ACTION_RESULT", requestId: loopReq2.req.requestId, ok: true, loop: rev3 });
      await flush();
      expect(m.doc.querySelector("[data-dag-revision]")!.textContent).toBe("rev 3");
      expect(m.doc.querySelector('[data-dag-step="build"]')!.textContent).toContain("Implement");
    } finally {
      m.nav.destroy();
    }
  });

  test("sea-nav body redraw preserves DAG horizontal scrollLeft and keyboard focus", async () => {
    const m = mountNav(true);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const getReq = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      getReq.resolve({
        type: "TICKET_GET_RESULT",
        requestId: getReq.req.requestId,
        ok: true,
        ticket: { ...m.ticketDetail, loop: LINEAR },
      });
      await flush();

      const body = m.doc.querySelector(".sv-body")!;
      const wrap = m.doc.querySelector("[data-dag-canvas-wrap]") as FakeElement & { scrollLeft: number };
      const stepBtn = m.doc.querySelector('[data-dag-step="build"]')!;
      wrap.scrollLeft = 240;
      stepBtn.focus();
      expect(m.doc.activeElement).toBe(stepBtn);

      // Simulate Chromium resetting scrollLeft to 0 whenever loopHost is detached by `body.innerHTML = markup`.
      let detachCount = 0;
      const origReplaceChildren = body.replaceChildren.bind(body);
      body.replaceChildren = (...nodes: Parameters<typeof body.replaceChildren>) => {
        detachCount++;
        const currentWrap = body.querySelector("[data-dag-canvas-wrap]") as (FakeElement & { scrollLeft?: number }) | null;
        if (currentWrap) currentWrap.scrollLeft = 0;
        return origReplaceChildren(...nodes);
      };

      // Push a new human task on the ticket so sea-nav replaces `body.innerHTML` and re-hydrates `loopHost`.
      m.nav.render(m.sea, {
        ...m.ctx,
        tasks: [...m.ctx.tasks, task("tsk-human", null, { source: "human", title: "Follow-up check" })],
      });

      expect(detachCount).toBe(1);
      const wrapAfter = m.doc.querySelector("[data-dag-canvas-wrap]") as FakeElement & { scrollLeft: number };
      expect(wrapAfter.scrollLeft).toBe(240);
      expect(m.doc.activeElement).toBe(m.doc.querySelector('[data-dag-step="build"]'));
    } finally {
      m.nav.destroy();
    }
  });

  test.each([
    ["the full tab", true],
    ["the Side Panel", false],
  ])("seaNav.setVisible pauses and resumes the DAG's 30s clock in %s", async (_surface, showTimeline) => {
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
    (globalThis as Record<string, unknown>).setInterval = (fn: () => void, ms: number) => {
      intervals.push({ fn, ms, cleared: false });
      return intervals.length - 1;
    };
    (globalThis as Record<string, unknown>).clearInterval = (id: number) => {
      if (intervals[id]) intervals[id]!.cleared = true;
    };
    const m = mountNav(showTimeline);
    try {
      m.nav.open({ view: "ticket", slug: "cuddy-1" });
      const getReq = m.asked.find((a) => a.req.type === "TICKET_GET")!;
      getReq.resolve({ type: "TICKET_GET_RESULT", requestId: getReq.req.requestId, ok: true, ticket: { ...m.ticketDetail, loop: LINEAR } });
      await flush();
      expect(intervals.length).toBe(1);
      expect(intervals[0]!.cleared).toBe(false);

      m.nav.setVisible(false);
      expect(intervals[0]!.cleared).toBe(true);

      m.nav.setVisible(true);
      expect(intervals.length).toBe(2);
      expect(intervals[1]!.cleared).toBe(false);
    } finally {
      m.nav.destroy();
      (globalThis as Record<string, unknown>).setInterval = origSetInterval;
      (globalThis as Record<string, unknown>).clearInterval = origClearInterval;
    }
  });

  test("the Side Panel's Ticket tab follows the session's Dev Loop switch and tells the DAG when it is shown; the full tab does neither", () => {
    const panel = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    const app = readFileSync(resolve(EXT, "src", "app.ts"), "utf8");
    const mount = panel.slice(panel.indexOf("mountSeaNav(ticketRootEl, {"), panel.indexOf("\n});", panel.indexOf("mountSeaNav(ticketRootEl, {")));
    expect(mount).toContain("loopFollowsSession: true,");
    expect(app).not.toContain("loopFollowsSession");
    // Beside the line that hides the Ticket pane, so every tab switch (his, a fallback, a restore) reaches the DAG's clock.
    expect(panel).toMatch(/ticketPaneEl\.hidden = workspaceTab !== "ticket";\n(?:\s*\/\/.*\n)?\s*seaNav\.setVisible\(workspaceTab === "ticket"\);/);
  });

  test("sea-view.css highlights linked agent-plan tasks on .td-step.is-flash", () => {
    const css = readFileSync(resolve(EXT, "src", "sea-view.css"), "utf8");
    expect(css).toMatch(/\.td-item\.is-flash\s*,\s*\.td-step\.is-flash\s*\{[^}]*outline:\s*2px solid var\(--attention\)/);
  });
});
