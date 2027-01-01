/**
 * The Tasks tab's loop strip (extension/src/loop-view.ts, loop-strip.ts):
 * the pure layout and words, the strip's markup, its mount (the clock, his
 * Skip with the workspace-switch guard, Restore, opening a linked task)
 * against a stand-in root, the background's LOOP_ACTION plumbing run for
 * real with stand-in chrome and WebSocket, and the panel's wiring.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type { ChromeTaskSummary, LoopNodeSnapshot, LoopSnapshot } from "../src/core/chrome-protocol";
import { LOOP_CLOCK_MS, loopStripHtml, mountLoopStrip, type LoopStripAction, type LoopStripUi } from "../extension/src/loop-strip";
import { currentStep, formatEvidenceChip, loopLayers, loopStripSummary, plainWarning, shortAge, taskCountLabel, warningsFor } from "../extension/src/loop-view";

const ROOT = resolve(import.meta.dir, "..");
const EXT = resolve(ROOT, "extension");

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
  ticketSlug: "app-7",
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
  ticketSlug: "app-7",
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

const NOW = 10_000_000;
const CHANGE = loopOf(
  [
    node("read", [], { state: "done" }),
    node("plan", ["read"], { state: "done" }),
    node("build", ["plan"], { state: "active", enteredAt: NOW - 12 * 60_000, taskCounts: counts(3, 2) }),
    node("migrate", ["build"], { source: "agent" }),
    node("docs", ["build"], { source: "human" }),
    node("verify", ["migrate"], { evidenceKind: "tests", evidence: { kind: "tests", state: "failed", summary: "2 fail", source: "human" } }),
    node("ship", ["verify", "docs"], { kind: "handoff", evidenceKind: "pr", evidence: { kind: "pr", state: "passed", summary: "PR #12 open", artifact: "https://github.com/o/app/pull/12", source: "machine" } }),
  ],
  { activeStepId: "build", warnings: ["Verify (`verify`)'s tests evidence failed (2 fail) while Build (`build`) is under way."] },
);

// ── The pure model ──────────────────────────────────────────────────────────

describe("the loop's layout and words", () => {
  test("loopLayers: a step one stage below the deepest it waits on; steps waiting on the same stand side by side; a stranded one still drawn, last", () => {
    expect(loopLayers(CHANGE.nodes).map((layer) => layer.map((n) => n.id))).toEqual([["read"], ["plan"], ["build"], ["migrate", "docs"], ["verify"], ["ship"]]);
    const damaged = [node("a", []), node("b", ["c"]), node("c", ["b"]), node("d", ["gone"])];
    expect(loopLayers(damaged).map((layer) => layer.map((n) => n.id))).toEqual([["a", "d"], ["b"], ["c"]]);
  });

  test("the strip's summary: the step under way, done of the steps still part of the work, warnings, and how long it has run", () => {
    expect(loopStripSummary(CHANGE, NOW)).toMatchObject({ active: true, done: 2, applicable: 7, progress: "2/7", warnings: 1, elapsed: "12m" });
    expect(loopStripSummary(CHANGE, NOW).current?.id).toBe("build");
    const between = loopOf([node("read", [], { state: "done" }), node("plan", ["read"], { state: "skipped" }), node("build", ["plan"])]);
    expect(loopStripSummary(between, NOW)).toMatchObject({ active: false, progress: "1/2", elapsed: null });
    expect(currentStep(between)?.id).toBe("build");
    const settled = loopOf([node("read", [], { state: "done" }), node("ship", ["read"], { state: "done", kind: "handoff" }), node("docs", ["read"], { state: "not-needed" })]);
    expect(currentStep(settled)).toBeNull();
    expect(loopStripSummary(settled, NOW).progress).toBe("2/2");
    expect([shortAge(45_000), shortAge(3 * 3_600_000), shortAge(3 * 86_400_000), shortAge(-5)]).toEqual(["45s", "3h", "3d", "0s"]);
  });

  test("evidence chips, task counts, a step's warnings and plain words", () => {
    expect(formatEvidenceChip({ kind: "pr", state: "passed", source: "machine" })).toEqual({ text: "PR ✓", tone: "ok" });
    expect(formatEvidenceChip({ kind: "tests", state: "failed", source: "agent" })).toEqual({ text: "Tests ✗", tone: "fail" });
    expect(formatEvidenceChip({ kind: "manual", state: "missing", source: "human" })).toEqual({ text: "Check …", tone: "muted" });
    expect([taskCountLabel(counts()), taskCountLabel(counts(1)), taskCountLabel(counts(3, 2)), taskCountLabel(counts(2, 0))]).toEqual([null, "1 task", "2/3 tasks", "2 tasks"]);
    expect(warningsFor(CHANGE, "verify")).toHaveLength(1);
    expect(warningsFor(CHANGE, "read")).toEqual([]);
    expect(plainWarning(CHANGE.warnings[0]!)).toBe("Verify (verify)'s tests evidence failed (2 fail) while Build (build) is under way.");
  });
});

// ── The markup ──────────────────────────────────────────────────────────────

describe("the strip's markup", () => {
  const ui = (over: Partial<LoopStripUi> = {}): LoopStripUi => ({ open: false, selected: null, skipping: null, busy: false, ...over });
  const model = { ticketSlug: "app-7", loop: CHANGE, tasks: [task("tsk-1", "build", { status: "doing" }), task("tsk-2", "build", { blockedReason: "schema" }), task("tsk-3", null)] };

  test("closed: one line with the step, progress, elapsed time, a dot per step and the warnings; no rail", () => {
    const out = loopStripHtml(model, ui(), NOW);
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain('<span class="loop-current" data-role="loop-current">Build</span>');
    expect(out).toContain('title="2 of 7 steps done">2/7</span>');
    expect(out).toContain('data-role="loop-elapsed" title="On this step for">12m</span>');
    expect(out.match(/class="loop-pill /g)).toHaveLength(7);
    expect(out).toContain('data-role="loop-warnings"');
    expect(out).not.toContain('data-role="loop-rail"');
    expect(loopStripHtml({ ...model, loop: null }, ui(), NOW)).toBe("");
    expect(loopStripHtml(null, ui(), NOW)).toBe("");
  });

  test("open: the rail in stages, parallel steps in one stage as lanes, chips for evidence and tasks; the step picked inspected with its linked tasks and Skip", () => {
    const out = loopStripHtml(model, ui({ open: true, selected: "build" }), NOW);
    expect(out.match(/data-role="loop-stage"/g)).toHaveLength(6);
    expect(out).toContain('<div class="loop-stage lanes" data-role="loop-stage" data-stage="3"><button type="button" class="loop-node pending" data-loop-step="migrate"');
    expect(out).toContain('data-role="evidence" title="PR #12 open">PR ✓</span>');
    expect(out).toContain('data-role="task-count">2/3 tasks</span>');
    expect(out).toContain('data-loop-step="build" aria-pressed="true"');
    expect(out).toContain("<h4>Linked tasks (2)</h4>");
    expect(out).toContain('data-loop-task="tsk-1"');
    expect(out).toContain('class="loop-task-state blocked"');
    expect(out).not.toContain('data-loop-task="tsk-3"');
    expect(out).toContain('data-loop-skip="build"');
    const ship = loopStripHtml(model, ui({ open: true, selected: "ship" }), NOW);
    expect(ship).toContain('<a href="https://github.com/o/app/pull/12" target="_blank" rel="noopener noreferrer">');
    expect(ship).toContain("<dd>The default loop</dd>");
    expect(loopStripHtml(model, ui({ open: true, selected: "migrate" }), NOW)).toContain("<dd>Added by the agent</dd>");
  });

  test("Skip asks for a reason in a form that names its ticket; a skipped step offers Restore; nothing he or the agent wrote becomes markup", () => {
    const skipping = loopStripHtml(model, ui({ open: true, selected: "build", skipping: { id: "build", reason: 'it"s <b>done</b>' } }), NOW);
    expect(skipping).toContain('data-role="skip-form" data-loop-ticket="app-7" data-loop-step-form="build"');
    expect(skipping).toContain('value="it&quot;s &lt;b&gt;done&lt;/b&gt;"');
    const skipped = loopOf([node("read", [], { state: "skipped", skipReason: "<script>", skippedBy: "agent" })]);
    const out = loopStripHtml({ ...model, loop: skipped }, ui({ open: true, selected: "read" }), NOW);
    expect(out).toContain('data-loop-restore="read"');
    expect(out).toContain("<dd>&lt;script&gt; (by the agent)</dd>");
    expect(out).not.toContain("<script>");
  });
});

// ── The mount ───────────────────────────────────────────────────────────────

/** Just enough DOM for the mount: a root holding its listeners and markup, elements that are their data attributes. */
class FakeElement {
  dataset: Record<string, string>;
  constructor(readonly attrs: Record<string, string> = {}) {
    this.dataset = Object.fromEntries(
      Object.entries(attrs)
        .filter(([k]) => k.startsWith("data-"))
        .map(([k, v]) => [k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), v]),
    );
  }
  hasAttribute(name: string) {
    return name in this.attrs;
  }
  closest() {
    return this;
  }
}
class FakeForm extends FakeElement {
  querySelector() {
    return null;
  }
}

describe("the strip's mount", () => {
  const saved = { document: (globalThis as any).document, Element: (globalThis as any).Element, HTMLInputElement: (globalThis as any).HTMLInputElement, HTMLFormElement: (globalThis as any).HTMLFormElement, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  let timers: { ms: number; cleared: boolean }[];

  beforeEach(() => {
    timers = [];
    Object.assign(globalThis, { document: { activeElement: null }, Element: FakeElement, HTMLInputElement: class {}, HTMLFormElement: FakeForm });
    (globalThis as any).setInterval = (_fn: () => void, ms: number) => timers.push({ ms, cleared: false }) - 1;
    (globalThis as any).clearInterval = (id: number) => {
      if (timers[id]) timers[id]!.cleared = true;
    };
  });
  afterEach(() => Object.assign(globalThis, saved));

  function mount() {
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const root = {
      hidden: true,
      innerHTML: "",
      isConnected: true,
      classList: { toggle: () => {} },
      addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] ??= []).push(fn),
      contains: () => true,
      querySelector: () => null,
    };
    const acted: [string, LoopStripAction][] = [];
    const opened: string[] = [];
    let answer: { ok: boolean; error?: string } = { ok: true };
    const toasts: string[] = [];
    const strip = mountLoopStrip(root as unknown as HTMLElement, {
      act: async (slug, action) => (acted.push([slug, action]), answer),
      toast: (t) => toasts.push(t),
      openTask: (id) => opened.push(id),
      now: () => NOW,
    });
    const fire = (type: string, target: unknown) => {
      for (const fn of listeners[type] ?? []) fn({ target, preventDefault: () => {}, stopPropagation: () => {}, key: "" });
    };
    const click = (attrs: Record<string, string>) => fire("click", new FakeElement(attrs));
    return { root, strip, acted, opened, toasts, fire, click, answerWith: (a: typeof answer) => (answer = a) };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("drawn on update, hidden with no loop; the clock ticks every 30s while a step is under way, and stops when none is, or on destroy", () => {
    const m = mount();
    m.strip.update({ ticketSlug: "app-7", loop: CHANGE, tasks: [] });
    expect([m.root.hidden, m.root.innerHTML.includes("Build")]).toEqual([false, true]);
    expect(timers).toEqual([{ ms: LOOP_CLOCK_MS, cleared: false }]);
    m.strip.update({ ticketSlug: "app-7", loop: { ...CHANGE, activeStepId: null }, tasks: [] });
    expect(timers[0]!.cleared).toBe(true);
    m.strip.update({ ticketSlug: "app-7", loop: CHANGE, tasks: [] });
    m.strip.destroy();
    expect(timers.map((t) => t.cleared)).toEqual([true, true]);
    m.strip.update(null);
    expect([m.root.hidden, m.root.innerHTML]).toEqual([true, ""]);
  });

  test("opened, a step picked, Skip with a reason goes to the hub as his skip of that ticket's step; Restore as require; a linked task opens", async () => {
    const m = mount();
    m.strip.update({ ticketSlug: "app-7", loop: CHANGE, tasks: [task("tsk-1", "build")] });
    m.click({ "data-loop-toggle": "" });
    m.click({ "data-loop-step": "build" });
    expect(m.root.innerHTML).toContain('data-role="loop-inspect" data-step="build"');
    m.click({ "data-loop-skip": "build" });
    expect(m.root.innerHTML).toContain('data-role="skip-form"');
    // An empty reason sends nothing.
    m.fire("submit", new FakeForm({ "data-role": "skip-form", "data-loop-ticket": "app-7", "data-loop-step-form": "build" }));
    expect(m.acted).toEqual([]);
    const input = Object.assign(new (globalThis as any).HTMLInputElement(), { dataset: { role: "skip-reason" }, value: "tests run in CI" });
    m.fire("input", input);
    m.fire("submit", new FakeForm({ "data-role": "skip-form", "data-loop-ticket": "app-7", "data-loop-step-form": "build" }));
    await flush();
    expect(m.acted).toEqual([["app-7", { action: "skip", stepId: "build", reason: "tests run in CI" }]]);
    expect(m.root.innerHTML).not.toContain('data-role="skip-form"');
    m.click({ "data-loop-restore": "plan" });
    await flush();
    expect(m.acted.at(-1)).toEqual(["app-7", { action: "require", stepId: "plan" }]);
    m.click({ "data-loop-task": "tsk-1" });
    expect(m.opened).toEqual(["tsk-1"]);
  });

  test("a refusal is said, and the reason stays to fix; a switch to another workspace's ticket drops the form, and its stale submit sends nothing", async () => {
    const m = mount();
    m.strip.update({ ticketSlug: "app-7", loop: CHANGE, tasks: [] });
    m.click({ "data-loop-toggle": "" });
    m.click({ "data-loop-step": "build" });
    m.click({ "data-loop-skip": "build" });
    m.fire("input", Object.assign(new (globalThis as any).HTMLInputElement(), { dataset: { role: "skip-reason" }, value: "nope" }));
    m.answerWith({ ok: false, error: "No step `build` in this loop." });
    m.fire("submit", new FakeForm({ "data-role": "skip-form", "data-loop-ticket": "app-7", "data-loop-step-form": "build" }));
    await flush();
    expect(m.toasts).toEqual(["No step `build` in this loop."]);
    expect(m.root.innerHTML).toContain('value="nope"');

    m.strip.update({ ticketSlug: "app-9", loop: { ...CHANGE, ticketSlug: "app-9" }, tasks: [] });
    expect(m.root.innerHTML).not.toContain('data-role="loop-rail"');
    // The form drawn for app-7, submitted after the switch: dropped.
    m.fire("submit", new FakeForm({ "data-role": "skip-form", "data-loop-ticket": "app-7", "data-loop-step-form": "build" }));
    await flush();
    expect(m.acted).toHaveLength(1);
  });

  test("a deferred update during focusout while pressing a button inside the strip never destroys the form before submit", async () => {
    const m = mount();
    m.strip.update({ ticketSlug: "app-7", loop: CHANGE, tasks: [] });
    m.click({ "data-loop-toggle": "" });
    m.click({ "data-loop-step": "build" });
    m.click({ "data-loop-skip": "build" });
    const input = Object.assign(new (globalThis as any).HTMLInputElement(), { dataset: { role: "skip-reason" }, value: "covered in CI" });
    m.fire("input", input);
    (globalThis as any).document.activeElement = input;
    // Live update arrives while typing: deferred so the field stays intact.
    m.strip.update({ ticketSlug: "app-7", loop: { ...CHANGE, revision: 2 }, tasks: [] });
    const htmlBeforePress = m.root.innerHTML;
    // Pointer presses the Skip button: input blurs before click/submit, yet DOM stays intact.
    m.fire("pointerdown", {});
    (globalThis as any).document.activeElement = null;
    m.fire("focusout", {});
    await flush();
    expect(m.root.innerHTML).toBe(htmlBeforePress);
    m.fire("submit", new FakeForm({ "data-role": "skip-form", "data-loop-ticket": "app-7", "data-loop-step-form": "build" }));
    await flush();
    expect(m.acted).toEqual([["app-7", { action: "skip", stepId: "build", reason: "covered in CI" }]]);
  });
});

// ── The background, run for real ────────────────────────────────────────────

describe("the background's loop plumbing", () => {
  test("welcome's loops reach the panel; LOOP_ACTION becomes loop.action (nothing that types into a terminal); its result returns by requestId with the loop at once; a push without loops keeps them; a closed socket fails one waiting", () => {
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
      const tab = { id: 9, windowId: 1, url: "http://localhost:30401/plan", title: "Planner", active: true, status: "complete" };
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
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc", result: tab.url }] : [{}]) },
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
      const loop = (rev) => ({ version: 1, ticketSlug: "app-7", revision: rev, profile: "change", activeStepId: null, nodes: [], warnings: [], problems: [] });
      const planner = { uid: "w1", slug: "feat-planner", project: "app", branch: "feat-planner", dir: "/w", ticketSlug: "app-7", ticketTitle: "Weekly planner", sessionId: "hc:t4", ports: [30401], hosts: [] };
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [], threads: [], bindings: [], tasks: [], loops: { "app-7": loop(1) }, workspaces: [planner] });
      await sleep(10);
      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const snapshot = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;
      const welcomed = snapshot().loops;
      const fromPanel = (m) => portMsg[0](m);

      fromPanel({ type: "LOOP_ACTION", requestId: "l-1", ticketSlug: "app-7", action: { action: "skip", stepId: "plan", reason: "a one-line fix" } });
      fromPanel({ type: "LOOP_ACTION", requestId: "l-2", ticketSlug: "app-7", action: { action: "require", stepId: "plan" } });
      fromPanel({ type: "LOOP_ACTION", requestId: "l-3", ticketSlug: "app-7", action: { action: "require", stepId: "read" } });
      await sleep(10);
      const wire = ws.sent.filter((m) => m.type === "loop.action");
      ws.serve({ type: "loop.action.result", requestId: "l-1", ok: true, loop: loop(2) });
      ws.serve({ type: "loop.action.result", requestId: "l-2", ok: false, error: "\`plan\` is pending, not skipped." });
      await sleep(10);
      const afterResult = snapshot().loops["app-7"].revision;
      ws.serve({ type: "threads.updated", threads: [], tasks: [] });
      await sleep(10);
      const afterOldPush = snapshot().loops["app-7"].revision;
      const results = panelMsgs.filter((m) => m.type === "LOOP_ACTION_RESULT");

      ws.readyState = 3;
      ws.emit("close", { code: 1008, reason: "" });
      await sleep(5);
      const failed = panelMsgs.filter((m) => m.type === "LOOP_ACTION_RESULT" && m.requestId === "l-3");
      const typedIntoTerminal = ws.sent.filter((m) => ["feedback.send", "selection.send", "thread.reply", "thread.deliver", "session.prompt.respond"].includes(m.type));
      console.log(JSON.stringify({ welcomed, wire, results, afterResult, afterOldPush, failed, typedIntoTerminal }));
      // The folder watcher's poll (auto-reload.ts) never stops here, as no panel disconnects: exit once the result is out.
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`LOOP_ACTION harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as Record<string, any>;
    expect(Object.keys(out.welcomed)).toEqual(["app-7"]);
    expect(out.wire).toEqual([
      { type: "loop.action", requestId: "l-1", ticketSlug: "app-7", action: "skip", stepId: "plan", reason: "a one-line fix" },
      { type: "loop.action", requestId: "l-2", ticketSlug: "app-7", action: "require", stepId: "plan" },
      { type: "loop.action", requestId: "l-3", ticketSlug: "app-7", action: "require", stepId: "read" },
    ]);
    expect(out.results).toEqual([
      { type: "LOOP_ACTION_RESULT", requestId: "l-1", ok: true, loop: expect.objectContaining({ revision: 2 }) },
      { type: "LOOP_ACTION_RESULT", requestId: "l-2", ok: false, error: "`plan` is pending, not skipped." },
    ]);
    // The answered loop shows at once; a push from an older hub, without loops, leaves them as they were.
    expect([out.afterResult, out.afterOldPush]).toEqual([2, 2]);
    expect(out.failed).toEqual([expect.objectContaining({ type: "LOOP_ACTION_RESULT", requestId: "l-3", ok: false })]);
    expect(out.typedIntoTerminal).toEqual([]);
  });
});

// ── The panel's wiring ──────────────────────────────────────────────────────

describe("the panel's wiring (read as source: sidepanel.ts never runs under test)", () => {
  const panel = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
  const page = readFileSync(resolve(EXT, "src", "sidepanel.html"), "utf8");
  const css = readFileSync(resolve(EXT, "src", "sidepanel.css"), "utf8");

  test("the strip sits pinned in the Tasks pane, under the banner and above the toolbar, never squeezed by its column", () => {
    const pane = page.slice(page.indexOf('data-threads-pane'), page.indexOf("data-threads-list"));
    expect(pane.indexOf("data-ws-banner")).toBeLessThan(pane.indexOf("data-loop-strip"));
    expect(pane.indexOf("data-loop-strip")).toBeLessThan(pane.indexOf("threads-toolbar"));
    expect(pane.indexOf("data-loop-strip")).toBeLessThan(pane.indexOf("threads-scroll"));
    expect(css).toMatch(/\.loop-strip \{[^}]*flex: none;/);
    expect(css).toMatch(/\.loop-rail \{[^}]*overflow-y: auto;/);
  });

  test("the Tasks tab feeds the strip its ticket's loop and tasks, sends his overrides as LOOP_ACTION, and destroys it with itself; the panel hands back the result", () => {
    const tasks = readFileSync(resolve(EXT, "src", "tasks-view.ts"), "utf8");
    expect(tasks).toContain("const loopFeatureOn = featureSession?.features ? featureSession.features.loop : !isBackingDraft;");
    expect(tasks).toContain("loopStrip.update(showLoop && scopeTicket ? { ticketSlug: scopeTicket, loop, tasks: allTasks.filter((t) => t.ticketSlug === scopeTicket) } : null);");
    expect(tasks).toContain('client.ask({ type: "LOOP_ACTION", requestId: hubRequestId("loop"), ticketSlug, action })');
    expect(tasks).toMatch(/destroy\(\) \{[^}]*loopStrip\.destroy\(\);/);
    // The panel's port (panel-port.ts) hands each result back to the ask that sent it.
    expect(panel).toContain("connectPanelPort(");
    expect(readFileSync(resolve(EXT, "src", "panel-port.ts"), "utf8")).toMatch(/TASK_CHANGE_RESULT: true,\s*TASK_UNBLOCK_REPLY_RESULT: true,\s*LOOP_ACTION_RESULT: true,/);
    // A push that changes only the loop redraws the tab: drawn for real in chrome-tasks-view.test.ts.
  });
});
