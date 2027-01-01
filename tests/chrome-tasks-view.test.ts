/**
 * The Side Panel's Tasks tab (extension/src/tasks-view.ts), run for real in
 * tests/fake-dom.ts behind its TasksViewDeps seam: what it draws from a
 * state, and what it asks the background (a recording PanelClient). Covers
 * the ticket scope on and off a workspace's tab, the live Now strip and its
 * clock, agent step notes and the session's own to-dos, Reply & Unblock with
 * an attached screenshot (to the task's own session, and on a blocked pin's
 * card), reply screenshots and the Send that waits while one is read, pins
 * not on this view, the
 * moves that go to cuddy.db (never a Send), the render key, and list motion.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AnnotationThread, ChromeAnnotationSummary, ChromeSessionSummary, ChromeTaskSummary, ChromeWorkspaceEntry, LoopSnapshot } from "../src/core/chrome-protocol";
import type { ExtensionStateSnapshot, PanelHubRequest, PanelToBgMessage } from "../extension/src/messages";
import { formatElapsed, mountTasksView, nowStripModel, replyImageMime, sessionTodosLabel, unblockRecipient, unblockReplyNotice, type TasksView } from "../extension/src/tasks-view";
import { nowSessionFor, tasksScopeOf, threadHeadline } from "../extension/src/thread-format";
import { ThreadShotCache } from "../extension/src/thread-shots";
import { THREAD_EXIT_MS } from "../extension/src/list-motion";
import { FakeDocument, FakeElement, FakeFormElement } from "./fake-dom";

const NOW = 1_800_000_000_000;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const tick = () => new Promise((r) => setTimeout(r, 0));

const PANE = `<div data-ws-banner hidden></div><div data-ticket-bar hidden></div><div data-now-strip hidden></div><div data-loop-strip hidden></div>
<div class="threads-toolbar">
<div class="seg-group" data-thread-status-group><button data-thread-status="active"></button><button data-thread-status="resolved"></button></div>
<div data-thread-scope-group><button data-thread-scope="page"></button><button data-thread-scope="app"></button></div>
<div data-thread-view-group><button data-thread-view="list"></button><button data-thread-view="ticket"></button></div>
</div>
<span data-thread-active-n></span><span data-thread-resolved-n></span>
<div data-threads-empty hidden></div><div data-threads-list></div>`;

const session = (over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary => ({
  key: "hc:t4",
  target: "t4",
  backend: "hc",
  kind: "agent",
  terminalAddress: "t4",
  hcAddress: "t4",
  name: "planner agent",
  harness: "claude",
  machine: "dev-server",
  folder: "/ws/app/a",
  ticketSlug: "app-7",
  ticketTitle: "Weekly planner",
  status: "working",
  blockedKind: null,
  message: null,
  controllable: true,
  reachable: true,
  statusAt: NOW - 65_000,
  statusMessage: "Running bun test",
  turnCount: 3,
  ...over,
});

/** Another live agent, on no ticket: the session a task can belong to without being the ticket's Now strip agent. */
const helper = (over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary =>
  session({ key: "hc:t5", target: "t5", terminalAddress: "t5", hcAddress: "t5", name: "helper agent", folder: "/ws/helper", ticketSlug: null, ticketTitle: null, status: "idle", ...over });

const task = (id: string, over: Partial<ChromeTaskSummary> = {}): ChromeTaskSummary => ({
  id,
  ticketSlug: "app-7",
  title: `Task ${id}`,
  source: "human",
  kind: "task",
  status: "todo",
  blockedReason: null,
  position: 0,
  sessionId: null,
  pageUrl: null,
  pageTitle: "",
  createdAt: NOW - 10_000,
  updatedAt: NOW - 10_000,
  resolvedAt: null,
  messages: [],
  ...over,
});

const pin = (id: string, over: Partial<AnnotationThread> = {}): AnnotationThread => ({
  id,
  pageUrl: "http://localhost:30401/plan?tab=week",
  pageKey: "http://localhost:30401/plan",
  pageTitle: "Planner",
  kind: "element",
  selector: "button.save",
  targetText: "Save",
  anchor: { selector: "button.save", tag: "button", textSnippet: "Save", docX: 10, docY: 20, rect: { x: 10, y: 20, width: 80, height: 24 }, viewport: { width: 1280, height: 800, dpr: 1 } },
  sessionId: "hc:t4",
  ticketSlug: "app-7",
  status: "open",
  createdAt: NOW - 5_000,
  updatedAt: NOW - 5_000,
  resolvedAt: null,
  messages: [{ id: "tmsg-00000001", threadId: id, author: "user", body: "The save button is off", authorLabel: null, createdAt: NOW - 5_000 }],
  ...over,
});

const workspace: ChromeWorkspaceEntry = {
  uid: "ws-1",
  slug: "feat-planner",
  project: "app",
  branch: "feat-planner",
  dir: "/ws/app/a",
  ticketSlug: "app-7",
  ticketTitle: "Weekly planner",
  sessionId: "hc:t4",
  ports: [30401],
  hosts: [],
};

function snapshot(over: Partial<ExtensionStateSnapshot> = {}): ExtensionStateSnapshot {
  return {
    connection: "connected",
    connectionError: null,
    settings: { host: "127.0.0.1", port: 8558, token: "tok" },
    clientVersion: "0.2.0",
    clientBuildId: "dev",
    serverExtensionVersion: null,
    serverBuildId: null,
    updateAvailable: false,
    autoReloadOnUpdate: true,
    staleReloadFor: null,
    activeTab: { tabId: 9, windowId: 1, url: "http://localhost:30401/plan?tab=week", title: "Planner", active: true, updatedAt: NOW },
    activeTabAllowed: true,
    pickerActive: false,
    selectedSessionKey: null,
    includeScreenshot: true,
    sessions: [session()],
    projects: [],
    tabs: [],
    bindings: [],
    threads: [],
    tickets: [{ slug: "app-7", title: "Weekly planner", status: "in_progress", project: "app" }],
    tasks: [],
    loops: {},
    annotations: [],
    workspaces: [workspace],
    activeWorkspace: workspace,
    previewDomains: [],
    preferredSessions: {},
    tabSessions: {},
    terminalBackend: null,
    sea: null,
    waitingNotificationsEnabled: false,
    activeTabAgentAccess: null,
    sidePanelMode: "tab",
    activePinStates: {},
    ...over,
  } as ExtensionStateSnapshot;
}

interface Harness {
  doc: FakeDocument;
  view: TasksView;
  posted: PanelToBgMessage[];
  asked: PanelHubRequest[];
  toasts: [string, string][];
  /** Each Locate in panel: the view and selector it asked the panel to show. */
  located: [string, string][];
  set(over: Partial<ExtensionStateSnapshot>): void;
  selected: { value: ChromeSessionSummary | null };
  answer: (req: PanelHubRequest) => unknown;
  q(sel: string): FakeElement | null;
  qa(sel: string): FakeElement[];
  clock: { now: number; intervals: { fn: () => void; ms: number; cleared: boolean }[] };
}

const saved: Record<string, unknown> = {};
const GLOBALS = ["document", "window", "CSS", "requestAnimationFrame", "getComputedStyle", "setInterval", "clearInterval", "Element", "HTMLInputElement", "HTMLFormElement"] as const;

describe("the Tasks tab (tasks-view.ts)", () => {
  let reducedMotion = true;
  let h: Harness;

  beforeEach(() => {
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
    reducedMotion = true;
  });
  afterEach(() => {
    h?.view.destroy();
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  });

  function mount(over: Partial<ExtensionStateSnapshot> = {}, opts: { shown?: boolean } = {}): Harness {
    const doc = new FakeDocument(PANE, {});
    const clock = { now: NOW, intervals: [] as Harness["clock"]["intervals"] };
    Object.assign(globalThis, {
      document: doc,
      window: { matchMedia: () => ({ matches: reducedMotion }), addEventListener: () => {}, removeEventListener: () => {} },
      CSS: { escape: (s: string) => s },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLFormElement: FakeFormElement,
      requestAnimationFrame: (fn: () => void) => (fn(), 0),
      getComputedStyle: () => ({ rowGap: "6px" }),
      setInterval: (fn: () => void, ms: number) => clock.intervals.push({ fn, ms, cleared: false }) - 1,
      clearInterval: (id: number) => {
        if (clock.intervals[id]) clock.intervals[id]!.cleared = true;
      },
    });
    let state = snapshot(over);
    const posted: PanelToBgMessage[] = [];
    const asked: PanelHubRequest[] = [];
    const toasts: [string, string][] = [];
    const located: [string, string][] = [];
    const selected = { value: null as ChromeSessionSummary | null };
    const q = (sel: string) => doc.querySelector(sel);
    let view: TasksView;
    const harness: Harness = {
      doc,
      posted,
      asked,
      toasts,
      located,
      selected,
      clock,
      q,
      qa: (sel) => doc.querySelectorAll(sel),
      answer: (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true }),
      set(next) {
        state = { ...state, ...next };
        view.render();
      },
      view: undefined as unknown as TasksView,
    };
    view = mountTasksView({
      client: {
        post: (m) => void posted.push(m),
        ask: async (req) => (asked.push(req), harness.answer(req) as never),
      },
      els: {
        list: q("[data-threads-list]") as never,
        empty: q("[data-threads-empty]") as never,
        banner: q("[data-ws-banner]") as never,
        ticketBar: q("[data-ticket-bar]") as never,
        nowStrip: q("[data-now-strip]") as never,
        loopStrip: q("[data-loop-strip]") as never,
        statusBtns: doc.querySelectorAll("[data-thread-status]") as never,
        scopeGroup: q("[data-thread-scope-group]") as never,
        scopeBtns: doc.querySelectorAll("[data-thread-scope]") as never,
        viewGroup: q("[data-thread-view-group]") as never,
        viewBtns: doc.querySelectorAll("[data-thread-view]") as never,
        activeCount: q("[data-thread-active-n]") as never,
        resolvedCount: q("[data-thread-resolved-n]") as never,
      },
      state: () => state,
      selectedSession: () => selected.value,
      shown: () => opts.shown ?? true,
      showTab: () => view.render(),
      requestRender: () => view.render(),
      toast: (tone, text) => void toasts.push([tone, text]),
      shots: { hub: () => null, cache: new ThreadShotCache(), open: () => {} },
      ticketUrl: (slug) => `http://127.0.0.1:8558/t/${slug}`,
      openFile: () => {},
      locateInPanel: (page, selector) => void located.push([page.view, selector]),
      onViewModeChange: () => {},
      now: () => clock.now,
    });
    harness.view = view;
    view.render();
    h = harness;
    return harness;
  }

  const text = (el: FakeElement | null) => el?.textContent ?? null;
  const sendsAnything = (posted: PanelToBgMessage[], asked: PanelHubRequest[]) =>
    [...posted.map((m) => m.type), ...asked.map((r) => r.type)].filter((t) => ["THREAD_REPLY", "THREAD_DELIVER", "PANEL_ANNOTATION_SEND", "TASK_UNBLOCK_REPLY"].includes(t));

  // ── Pure parts ──

  test("pure: the Now strip's model and clock words, the session to-dos' label, and what Reply & Unblock's answer says", () => {
    expect(nowStripModel(session())).toEqual({ sessionKey: "hc:t4", name: "planner agent [t4]", state: "working", since: NOW - 65_000, message: "Running bun test", turns: 3 });
    expect(nowStripModel(session({ status: "done", statusMessage: null, message: "hc says" })).state).toBe("idle");
    expect(nowStripModel(session({ statusMessage: undefined, message: "older hub" })).message).toBe("older hub");
    expect([formatElapsed(42_400), formatElapsed(185_000), formatElapsed(3_725_000), formatElapsed(-5)]).toEqual(["42s", "3m 05s", "1h 02m", "0s"]);
    expect(sessionTodosLabel([{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }])).toBe("Session to-dos · 1/2 done");
    expect(unblockReplyNotice({ delivery: "sent" }, "planner")).toEqual({ tone: "info", text: "Replied and unblocked — sent to planner." });
    expect(unblockReplyNotice({ delivery: "blocked", message: "Saved and unblocked, not sent: waits." }, "planner")).toEqual({ tone: "warn", text: "Saved and unblocked, not sent: waits." });
    expect(replyImageMime({ type: "image/png", size: 10 })).toEqual({ mime: "image/png" });
    expect(replyImageMime({ type: "", name: "shot.webp", size: 10 })).toEqual({ mime: "image/webp" });
    expect(replyImageMime({ type: "image/gif", size: 10 })).toEqual({ refusal: "Attach a PNG, JPEG or WebP screenshot." });
    expect(replyImageMime({ type: "image/png", size: 9 << 20 })).toEqual({ refusal: "That screenshot is over the 8 MB limit." });
  });

  test("pure: the scope is the workspace's ticket, else (on a tab of no workspace) the picked session's; the Now strip follows the picked agent, else the workspace's, never a shell", () => {
    expect(tasksScopeOf(workspace, null)).toEqual({ ticketSlug: "app-7", ticketTitle: "Weekly planner", via: "workspace", key: "ws:ws-1" });
    expect(tasksScopeOf(null, session())).toEqual({ ticketSlug: "app-7", ticketTitle: "Weekly planner", via: "session", key: "session:hc:t4" });
    // A workspace with no ticket keeps its own (unscoped) list, whatever session is picked.
    expect(tasksScopeOf({ ...workspace, ticketSlug: null }, session())).toBeNull();
    expect(tasksScopeOf(null, session({ ticketSlug: null }))).toBeNull();
    const other = session({ key: "hc:t5", name: "other" });
    const shell = session({ key: "hc:t6", kind: "shell" });
    expect(nowSessionFor("app-7", [session(), other], other, "hc:t4")?.key).toBe("hc:t5");
    expect(nowSessionFor("app-7", [session(), other], shell, "hc:t4")?.key).toBe("hc:t4");
    expect(nowSessionFor("app-7", [shell, other], null, null)?.key).toBe("hc:t5");
    expect(nowSessionFor("app-9", [session()], null, null)).toBeNull();
  });

  // ── The Now strip stays hidden in Side Panel Tasks (session header already shows live state) ──

  test("the redundant Now strip stays hidden in the Side Panel Tasks tab and starts no timer", () => {
    const m = mount();
    const strip = m.q("[data-now-strip]")!;
    expect(strip.hidden).toBe(true);
    expect(m.clock.intervals).toEqual([]);
    m.set({ sessions: [session({ status: "blocked", statusMessage: "Approve rm?" })] });
    expect(strip.hidden).toBe(true);
    expect(m.clock.intervals).toEqual([]);
  });

  // ── Off a workspace's tab ──

  test("on a tab of no workspace, the picked session's ticket keeps its Now strip, loop strip, Pending triage, tasks and plan; with no ticket anywhere, every thread", () => {
    const annotation: ChromeAnnotationSummary = {
      id: "ann-00000001",
      ticketSlug: "app-7",
      taskId: null,
      triageState: "pending",
      kind: "element",
      sessionId: "hc:t4",
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      pageTitle: "Planner",
      selector: "h1",
      targetText: null,
      anchor: null,
      comment: "Header too big",
      attachments: [],
      deliveryState: "sent",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const loop: LoopSnapshot = {
      version: 1,
      ticketSlug: "app-7",
      revision: 1,
      activeStepId: "build",
      nodes: [{ id: "build", label: "Build", kind: "work", after: [], source: "default", state: "active", taskCounts: { total: 0, open: 0, inProgress: 0, blocked: 0, done: 0 } }],
      warnings: [],
    } as unknown as LoopSnapshot;
    const m = mount({
      activeTab: { tabId: 3, windowId: 1, url: "https://docs.example.com/api", title: "Docs", active: true, updatedAt: NOW },
      activeTabAllowed: false,
      activeWorkspace: null,
      annotations: [annotation],
      tasks: [task("tsk-000001"), task("tsk-000002", { source: "agent", title: "Write the API client", status: "doing" })],
      loops: { "app-7": loop },
      threads: [pin("tsk-000003")],
    });
    // No session picked yet: nothing ties this tab to a ticket.
    expect(m.q("[data-ws-banner]")!.hidden).toBe(true);
    expect(m.q("[data-task-section=\"human\"]")).toBeNull();
    m.selected.value = session();
    m.view.render();
    expect(m.q("[data-ws-banner]")!.hidden).toBe(false);
    expect(text(m.q(".ws-banner-slug"))).toBe("app-7");
    expect(text(m.q(".ws-banner-via"))).toBe("via session");
    expect(m.q("[data-now-strip]")!.hidden).toBe(true);
    expect(m.q("[data-loop-strip]")!.hidden).toBe(false);
    expect(m.q("[data-annotation-id=\"ann-00000001\"]")).not.toBeNull();
    expect(m.q("[data-task-section=\"human\"] [data-task-id=\"tsk-000001\"]")).not.toBeNull();
    expect(m.q("[data-task-section=\"human\"] [data-thread-id=\"tsk-000003\"]")).not.toBeNull();
    expect(m.q("[data-task-section=\"agent\"] [data-task-id=\"tsk-000002\"]")).not.toBeNull();
    // All tickets, then back.
    m.q("[data-tasks-scope=\"all\"]")!.click();
    expect(m.q("[data-task-section=\"human\"]")).toBeNull();
    expect(m.q("[data-now-strip]")!.hidden).toBe(true);
    m.q("[data-tasks-scope=\"ticket\"]")!.click();
    expect(m.q("[data-task-section=\"human\"]")).not.toBeNull();
  });

  // ── Pins on no ticket, and on the Side Panel itself ──

  const onNoTicket = (id: string, over: Partial<ChromeAnnotationSummary> = {}): ChromeAnnotationSummary => ({
    id,
    ticketSlug: null,
    taskId: null,
    triageState: "pending",
    kind: "element",
    sessionId: "hc:t5",
    pageUrl: "https://docs.example.com/api",
    pageKey: "https://docs.example.com/api",
    pageTitle: "Docs",
    selector: "h1",
    targetText: "API",
    anchor: null,
    comment: "Renamed in v2",
    attachments: [],
    deliveryState: "sent",
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });
  const PANEL_SEA = "http://127.0.0.1:8558/cuddy-sidepanel/sea";

  test("Pending triage on no ticket: a public page's and the Side Panel's own pins sent to the picked session wait there, with Create task and Dismiss, and nothing goes to a session", () => {
    const longText = `Sailing ${"x".repeat(200)} <img src=x onerror=alert(1)>`;
    const m = mount({
      activeTab: { tabId: 3, windowId: 1, url: "https://docs.example.com/api", title: "Docs", active: true, updatedAt: NOW },
      activeTabAllowed: false,
      activeWorkspace: null,
      sessions: [session(), helper()],
      annotations: [
        onNoTicket("ann-00000011"),
        onNoTicket("ann-00000012", { pageUrl: PANEL_SEA, pageKey: PANEL_SEA, pageTitle: "cuddy Side Panel · sea", selector: "div.sv-summary > div.sv-stat", targetText: longText, createdAt: NOW + 1 }),
        onNoTicket("ann-00000013", { sessionId: "hc:t9", createdAt: NOW + 2 }),
      ],
    });
    // Unscoped (no ticket): every pending annotation stays reachable, even with no session picked or when its session exited (hc:t9).
    expect(m.qa("[data-task-section=\"pending\"] [data-annotation-id]").map((r) => r.dataset.annotationId)).toEqual(["ann-00000011", "ann-00000012", "ann-00000013"]);
    m.selected.value = helper();
    m.view.render();
    expect(m.qa("[data-task-section=\"pending\"] [data-annotation-id]").map((r) => r.dataset.annotationId)).toEqual(["ann-00000011", "ann-00000012", "ann-00000013"]);
    expect(m.q("[data-threads-empty]")!.hidden).toBe(true);
    const row = (id: string) => m.q(`[data-annotation-id="${id}"]`)!;
    // On no ticket, so no task to attach it to here: Create task and Dismiss.
    expect(row("ann-00000011").querySelector("[data-triage-action=\"create_task\"]")).not.toBeNull();
    expect(row("ann-00000011").querySelector("[data-triage-action=\"dismiss\"]")).not.toBeNull();
    expect(row("ann-00000011").querySelector("[data-attach-for]")).toBeNull();
    // A public page's pin has its page: no panel card.
    expect(row("ann-00000011").querySelector("[data-panel-target]")).toBeNull();

    // The Side Panel's own: what it is on, as text, clipped, and Locate in panel.
    const card = row("ann-00000012").querySelector("[data-panel-target]")!;
    expect(card.dataset.panelTarget).toBe("sea");
    expect(text(card.querySelector(".panel-target-badge"))).toBe("Side Panel · sea");
    expect(text(card.querySelector("code.panel-target-sel"))).toBe("div.sv-summary > div.sv-stat");
    const quoted = text(card.querySelector(".panel-target-text"))!;
    expect(quoted.length).toBeLessThanOrEqual(142);
    expect(quoted.endsWith("…”")).toBe(true);
    expect(card.querySelector("img")).toBeNull();
    card.querySelector("[data-panel-pin-locate]")!.click();
    expect(m.located).toEqual([["sea", "div.sv-summary > div.sv-stat"]]);
    expect(sendsAnything(m.posted, m.asked)).toEqual([]);
  });

  test("on a ticket's board, its pins on no ticket sent to the picked session wait with the ticket's and may be attached to its tasks", () => {
    const m = mount({ annotations: [onNoTicket("ann-00000021", { sessionId: "hc:t4" }), onNoTicket("ann-00000022", { sessionId: "hc:t5" })], tasks: [task("tsk-000001")] });
    m.selected.value = session();
    m.view.render();
    expect(m.qa("[data-task-section=\"pending\"] [data-annotation-id]").map((r) => r.dataset.annotationId)).toEqual(["ann-00000021"]);
    expect(m.q("[data-attach-for=\"ann-00000021\"]")).not.toBeNull();
  });

  test("a Side Panel thread's card says what it is on and locates it in the panel, never opening its page in a tab; an expanded thread has no ticket bar", () => {
    const panelThread = pin("tsk-000031", { pageUrl: PANEL_SEA, pageKey: PANEL_SEA, pageTitle: "cuddy Side Panel · sea", selector: "div.sv-stat", targetText: "Sailing 1", ticketSlug: null });
    const pageThread = pin("tsk-000032", { pageUrl: "https://docs.example.com/api", pageKey: "https://docs.example.com/api", ticketSlug: null });
    // On no web page, every thread is listed.
    const m = mount({
      activeTab: { tabId: 3, windowId: 1, url: "chrome://newtab/", title: "New Tab", active: true, updatedAt: NOW },
      activeTabAllowed: false,
      activeWorkspace: null,
      threads: [panelThread, pageThread],
    });
    const card = (id: string) => m.q(`.thread-item[data-thread-id="${id}"]`)!;
    expect(card("tsk-000031").querySelector("[data-panel-target]")).not.toBeNull();
    expect(text(card("tsk-000031").querySelector(".panel-target-badge"))).toBe("Side Panel · sea");
    expect(card("tsk-000031").querySelector(".thread-open-page-btn")).toBeNull();
    expect(text(card("tsk-000032").querySelector(".thread-open-page-btn"))).toBe("Open page →");
    card("tsk-000031").querySelector("[data-panel-pin-locate]")!.click();
    expect(m.located).toEqual([["sea", "div.sv-stat"]]);
    expect(m.posted.some((p) => p.type === "THREAD_OPEN_PAGE")).toBe(false);

    // Expanded: its messages and reply, and no linked-ticket select, Split or Open.
    card("tsk-000031").querySelector(".thread-summary")!.click();
    expect(card("tsk-000031").querySelector(".thread-detail")).not.toBeNull();
    expect(card("tsk-000031").querySelector(".thread-ticket-bar, [data-thread-ticket-select], [data-thread-split], .thread-ticket-open")).toBeNull();
  });

  // ── The agent's plan ──

  test("each agent step shows its latest note; before the agent keeps a plan, the session's own to-dos stand in, read only", () => {
    const note = { id: "tmsg-00000009", threadId: "tsk-000002", author: "agent" as const, body: "Wiring the **client**", authorLabel: null, createdAt: NOW };
    const m = mount({ tasks: [task("tsk-000002", { source: "agent", status: "doing", messages: [note] })] });
    expect(text(m.q("[data-task-id=\"tsk-000002\"] .tb-step-note"))).toBe("Agent: Wiring the client");
    expect(m.q("[data-task-section=\"session-todos\"]")).toBeNull();

    const todos = [
      { content: "Read the spec", status: "completed" as const },
      { content: "Wire the strip", status: "in_progress" as const },
      { content: "Write tests", status: "pending" as const },
    ];
    const n = mount({ tasks: [], sessions: [session({ transcriptTodos: todos })] });
    const fold = n.q("[data-task-section=\"session-todos\"]")!;
    expect(text(fold.querySelector("summary"))!.startsWith("Session to-dos · 1/3 done")).toBe(true);
    expect(text(fold.querySelector(".tb-readonly"))).toBe("read only");
    expect(fold.querySelectorAll("[data-todo-status]").map((li) => [li.dataset.todoStatus, li.textContent])).toEqual([
      ["completed", "Read the spec"],
      ["in_progress", "Wire the strip"],
      ["pending", "Write tests"],
    ]);
    // Read only: nothing in it acts.
    expect(fold.querySelectorAll("button, input, textarea")).toEqual([]);
  });

  // ── Reply & Unblock ──

  test("Reply & Unblock on a blocked step: what it is blocked on, a form with a pasted screenshot, and one TASK_UNBLOCK_REPLY to its agent; the answer is said", async () => {
    const blocked = task("tsk-000002", {
      source: "agent",
      status: "doing",
      blockedReason: "Which API version?",
      messages: [{ id: "tmsg-00000002", threadId: "tsk-000002", author: "agent", body: "v1 or v2?", authorLabel: null, createdAt: NOW }],
    });
    const m = mount({ tasks: [blocked] });
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true, delivery: "sent" });
    const row = () => m.q("[data-task-id=\"tsk-000002\"]")!;
    expect(text(row().querySelector(".tb-blocked"))).toBe("Which API version?");
    expect(text(row().querySelector(".tb-step-note"))).toBe("Agent: v1 or v2?");
    row().querySelector("[data-task-action=\"unblock-reply\"]")!.click();
    const field = () => m.q("[data-task-input=\"unblock:tsk-000002\"]")!;
    expect(m.q("[data-unblock-send=\"tsk-000002\"]")!.disabled).toBe(true);
    field().value = "Use v2";
    field().fire("input");
    expect(m.q("[data-unblock-send=\"tsk-000002\"]")!.disabled).toBe(false);

    // A screenshot pasted into the field: its chip shows, and the remove button drops it.
    const shot = new File([PNG], "shot.png", { type: "image/png" });
    field().fire("paste", { clipboardData: { files: [shot], items: [], getData: () => "" }, preventDefault() {} });
    await tick();
    expect(text(m.q("[data-reply-shot-chip=\"unblock:tsk-000002\"] .reply-shot-name"))).toBe("shot.png · 1 KB");
    m.q("[data-reply-shot-remove=\"unblock:tsk-000002\"]")!.click();
    expect(m.q("[data-reply-shot-chip=\"unblock:tsk-000002\"]")).toBeNull();
    // A GIF is refused, saying why.
    field().fire("paste", { clipboardData: { files: [new File([PNG], "a.gif", { type: "image/gif" })], items: [], getData: () => "" }, preventDefault() {} });
    await tick();
    expect(m.toasts.at(-1)).toEqual(["warn", "Attach a PNG, JPEG or WebP screenshot."]);
    // Picked from the file picker instead.
    const picker = m.q("[data-reply-shot-input=\"unblock:tsk-000002\"]")!;
    Object.defineProperty(picker, "files", { value: [shot], configurable: true });
    picker.fire("change");
    await tick();
    expect(m.q("[data-reply-shot-chip=\"unblock:tsk-000002\"]")).not.toBeNull();

    m.q("[data-unblock-form=\"tsk-000002\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([
      { type: "TASK_UNBLOCK_REPLY", requestId: expect.stringMatching(/^unblock-/), taskId: "tsk-000002", body: "Use v2", sessionId: "hc:t4", imageBase64: Buffer.from(PNG).toString("base64"), imageMime: "image/png" },
    ]);
    expect(m.toasts.at(-1)).toEqual(["info", "Replied and unblocked — sent to planner agent [t4]."]);
    // Closed and cleared once it went.
    expect(m.q("[data-unblock-form=\"tsk-000002\"]")).toBeNull();
    expect(m.posted.map((p) => p.type)).not.toContain("THREAD_REPLY");
  });

  test("Reply & Unblock on his own blocked task: not sent to an unrelated picked session, and a refusal keeps the draft to fix", async () => {
    const m = mount({ tasks: [task("tsk-000001", { blockedReason: "Need the logo" })], sessions: [] });
    m.selected.value = session({ key: "hc:t9", ticketSlug: "other-1" });
    m.view.render();
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: false, error: "Task tsk-000001 is not blocked." });
    m.q("[data-task-id=\"tsk-000001\"] [data-task-action=\"unblock-reply\"]")!.click();
    expect(text(m.q(".tb-unblock-target"))).toBe("Saved for its agent (no live session)");
    const field = m.q("[data-task-input=\"unblock:tsk-000001\"]")!;
    field.value = "Here it is";
    field.fire("input");
    m.q("[data-unblock-form=\"tsk-000001\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([{ type: "TASK_UNBLOCK_REPLY", requestId: expect.any(String), taskId: "tsk-000001", body: "Here it is" }]);
    expect(m.toasts.at(-1)).toEqual(["error", "Task tsk-000001 is not blocked."]);
    expect(m.q("[data-task-input=\"unblock:tsk-000001\"]")!.value).toBe("Here it is");
  });

  test("pure: Reply & Unblock tells the task's own session while it is live and takes a reply, else the Now strip's agent", () => {
    const t4 = session();
    const t5 = helper();
    expect(unblockRecipient({ sessionId: "hc:t5" }, [t4, t5], t4)?.key).toBe("hc:t5");
    expect(unblockRecipient({ sessionId: "hc:t5" }, [t4], t4)?.key).toBe("hc:t4");
    expect(unblockRecipient({ sessionId: "hc:t5" }, [t4, helper({ controllable: false })], t4)?.key).toBe("hc:t4");
    expect(unblockRecipient({ sessionId: "hc:t5" }, [t4, helper({ kind: "shell" })], t4)?.key).toBe("hc:t4");
    expect(unblockRecipient({ sessionId: null }, [t4, t5], t4)?.key).toBe("hc:t4");
    expect(unblockRecipient({ sessionId: null }, [t4, t5], null)).toBeNull();
  });

  test("Reply & Unblock on a step another session blocked on: sent to that session, not the workspace's Now strip agent; gone, to the Now strip's", async () => {
    const step = task("tsk-000002", { source: "agent", status: "doing", blockedReason: "Which API version?", sessionId: "hc:t5" });
    const m = mount({ tasks: [step], sessions: [session(), helper()] });
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true, delivery: "sent" });
    m.q("[data-task-id=\"tsk-000002\"] [data-task-action=\"unblock-reply\"]")!.click();
    expect(text(m.q(".tb-unblock-target"))).toBe("→ helper agent [t5]");
    const field = m.q("[data-task-input=\"unblock:tsk-000002\"]")!;
    field.value = "Use v2";
    field.fire("input");
    m.q("[data-unblock-form=\"tsk-000002\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([{ type: "TASK_UNBLOCK_REPLY", requestId: expect.any(String), taskId: "tsk-000002", body: "Use v2", sessionId: "hc:t5" }]);
    expect(m.toasts.at(-1)).toEqual(["info", "Replied and unblocked — sent to helper agent [t5]."]);

    // Its own session is gone: the ticket's Now strip agent hears it.
    const n = mount({ tasks: [step], sessions: [session()] });
    n.q("[data-task-id=\"tsk-000002\"] [data-task-action=\"unblock-reply\"]")!.click();
    expect(text(n.q(".tb-unblock-target"))).toBe("→ planner agent [t4]");
  });

  test("a blocked pin's card: what it is blocked on, Reply & Unblock with a screenshot, one TASK_UNBLOCK_REPLY to the session it belongs to", async () => {
    const card = pin("tsk-000003");
    const pinTask = task("tsk-000003", { kind: "element", status: "doing", blockedReason: "Which shade of blue?", sessionId: "hc:t5", pageUrl: card.pageUrl });
    const m = mount({ threads: [card], tasks: [pinTask], sessions: [session(), helper()] });
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true, delivery: "sent" });
    const item = () => m.q("[data-thread-id=\"tsk-000003\"]")!;
    expect(item().dataset.blocked).toBe("true");
    expect(text(item().querySelector("[data-thread-blocked] .tb-blocked"))).toBe("Which shade of blue?");
    // A pin is not also listed as a plain task.
    expect(m.qa("[data-task-section=\"human\"] .tb-task")).toEqual([]);
    item().querySelector("[data-task-action=\"unblock-reply\"]")!.click();
    // Opening it leaves the card folded: the form is his, not a click on the card.
    expect(item().dataset.selected).toBe("false");
    expect(text(item().querySelector(".tb-unblock-target"))).toBe("→ helper agent [t5]");
    const field = m.q("[data-task-input=\"unblock:tsk-000003\"]")!;
    field.value = "The darker one";
    field.fire("input");
    const picker = m.q("[data-reply-shot-input=\"unblock:tsk-000003\"]")!;
    Object.defineProperty(picker, "files", { value: [new File([PNG], "blue.png", { type: "image/png" })], configurable: true });
    picker.fire("change");
    await tick();
    expect(text(m.q("[data-reply-shot-chip=\"unblock:tsk-000003\"] .reply-shot-name"))).toBe("blue.png · 1 KB");
    m.q("[data-unblock-form=\"tsk-000003\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([
      { type: "TASK_UNBLOCK_REPLY", requestId: expect.any(String), taskId: "tsk-000003", body: "The darker one", sessionId: "hc:t5", imageBase64: Buffer.from(PNG).toString("base64"), imageMime: "image/png" },
    ]);
    expect(m.q("[data-unblock-form=\"tsk-000003\"]")).toBeNull();
    // The hub's push unblocks it: the card loses its block.
    m.set({ tasks: [{ ...pinTask, blockedReason: null }] });
    expect(item().dataset.blocked).toBeUndefined();
    expect(item().querySelector("[data-thread-blocked]")).toBeNull();
  });

  test("a screenshot still being read holds its Send, saying so; once read it goes with the reply; a read removed or overtaken lands nowhere", async () => {
    const slowFile = (name: string) => {
      const file = new File([PNG], name, { type: "image/png" });
      let finish!: () => void;
      const read = new Promise<ArrayBuffer>((resolve) => (finish = () => resolve(PNG.slice().buffer)));
      Object.defineProperty(file, "arrayBuffer", { value: () => read });
      return { file, finish };
    };
    const m = mount({ tasks: [task("tsk-000002", { source: "agent", status: "doing", blockedReason: "Which API version?" })] });
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true, delivery: "sent" });
    m.q("[data-task-id=\"tsk-000002\"] [data-task-action=\"unblock-reply\"]")!.click();
    const key = "unblock:tsk-000002";
    const field = () => m.q(`[data-task-input="${key}"]`)!;
    const send = () => m.q("[data-unblock-send=\"tsk-000002\"]")!;
    const pick = (file: File) => {
      const picker = m.q(`[data-reply-shot-input="${key}"]`)!;
      Object.defineProperty(picker, "files", { value: [file], configurable: true });
      picker.fire("change");
    };
    field().value = "Use v2";
    field().fire("input");

    // Read under way: Send waits, and neither Send, ⌘↵ nor the form's submit sends.
    const first = slowFile("first.png");
    pick(first.file);
    await tick();
    expect(text(m.q(`[data-reply-shot-reading="${key}"] .reply-shot-name`))).toBe("Reading image…");
    expect(send().disabled).toBe(true);
    field().fire("keydown", { key: "Enter", metaKey: true, preventDefault() {} });
    m.q("[data-unblock-form=\"tsk-000002\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([]);
    // Read: its chip shows, Send is back.
    first.finish();
    await tick();
    expect(m.q(`[data-reply-shot-reading="${key}"]`)).toBeNull();
    expect(text(m.q(`[data-reply-shot-chip="${key}"] .reply-shot-name`))).toBe("first.png · 1 KB");
    expect(send().disabled).toBe(false);

    // Removed while read: it lands nowhere, the one before it gone too.
    const removed = slowFile("removed.png");
    pick(removed.file);
    await tick();
    m.q(`[data-reply-shot-remove="${key}"]`)!.click();
    expect(m.q(`[data-reply-shot-reading="${key}"]`)).toBeNull();
    expect(send().disabled).toBe(false);
    removed.finish();
    await tick();
    expect(m.q(`[data-reply-shot-chip="${key}"]`)).toBeNull();

    // Overtaken by a newer pick: the older read, landing last, changes nothing.
    const older = slowFile("older.png");
    pick(older.file);
    await tick();
    pick(new File([PNG], "newer.png", { type: "image/png" }));
    await tick();
    older.finish();
    await tick();
    expect(text(m.q(`[data-reply-shot-chip="${key}"] .reply-shot-name`))).toBe("newer.png · 1 KB");

    m.q("[data-unblock-form=\"tsk-000002\"]")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked).toEqual([{ type: "TASK_UNBLOCK_REPLY", requestId: expect.any(String), taskId: "tsk-000002", body: "Use v2", sessionId: "hc:t4", imageBase64: Buffer.from(PNG).toString("base64"), imageMime: "image/png" }]);

    // A task reply too: a read removed, the reply saved without it, and the read landing after brings no chip back.
    const n = mount({ tasks: [task("tsk-000001")] });
    n.q("[data-task-id=\"tsk-000001\"] [data-task-action=\"reply\"]")!.click();
    const late = slowFile("late.png");
    const replyPicker = n.q("[data-reply-shot-input=\"task:tsk-000001\"]")!;
    Object.defineProperty(replyPicker, "files", { value: [late.file], configurable: true });
    replyPicker.fire("change");
    await tick();
    expect(n.q("[data-task-id=\"tsk-000001\"] button[type=\"submit\"]")!.disabled).toBe(true);
    n.q("[data-reply-shot-remove=\"task:tsk-000001\"]")!.click();
    const input = n.q("[data-task-input=\"task:tsk-000001\"]")!;
    input.value = "Text only";
    input.fire("input");
    n.q("[data-task-id=\"tsk-000001\"] form")!.fire("submit", { preventDefault() {} });
    await tick();
    late.finish();
    await tick();
    expect(n.asked.map((r) => (r as { change: unknown }).change)).toEqual([{ op: "reply", taskId: "tsk-000001", body: "Text only" }]);
    n.q("[data-task-id=\"tsk-000001\"] [data-task-action=\"reply\"]")!.click();
    expect(n.q("[data-reply-shot-chip=\"task:tsk-000001\"]")).toBeNull();
  });

  // ── Reply screenshots on threads and tasks ──

  test("a thread reply carries its attached screenshot to THREAD_REPLY; once sent, the draft and chip clear", async () => {
    const m = mount({ threads: [pin("tsk-000003")] });
    m.selected.value = session();
    m.q("[data-thread-id=\"tsk-000003\"] .thread-summary")!.click();
    const box = () => m.q("[data-thread-reply-id=\"tsk-000003\"]")!;
    box().value = "Fixed?";
    box().fire("input");
    const picker = m.q("[data-reply-shot-input=\"thread:tsk-000003\"]")!;
    Object.defineProperty(picker, "files", { value: [new File([PNG], "after.png", { type: "image/png" })], configurable: true });
    picker.fire("change");
    await tick();
    m.q("[data-thread-reply-send=\"tsk-000003\"]")!.click();
    const reply = m.posted.find((p) => p.type === "THREAD_REPLY")!;
    expect(reply).toEqual({ type: "THREAD_REPLY", requestId: expect.any(String), threadId: "tsk-000003", body: "Fixed?", sessionId: "hc:t4", imageBase64: Buffer.from(PNG).toString("base64"), imageMime: "image/png" });
    m.view.handleMessage({ type: "THREAD_REPLY_RESULT", requestId: (reply as { requestId: string }).requestId, status: "sent" });
    expect(m.q("[data-reply-shot-chip=\"thread:tsk-000003\"]")).toBeNull();
    expect(box().value).toBe("");
    expect(m.toasts.at(-1)).toEqual(["info", "Reply sent to Herdr session."]);
  });

  test("his tasks move through the hub as TASK_CHANGE (add, status, reply with a screenshot), never as a Send; untrusted text is text", async () => {
    const m = mount({ tasks: [task("tsk-000001", { title: '<img src=x onerror="alert(1)">' })] });
    const add = m.q("[data-task-input=\"add\"]")!;
    add.value = "Write the copy";
    add.fire("input");
    m.q(".tb-add")!.fire("submit", { preventDefault() {} });
    await tick();
    m.q("[data-task-id=\"tsk-000001\"] [data-task-action=\"start\"]")!.click();
    await tick();
    m.q("[data-task-id=\"tsk-000001\"] [data-task-action=\"reply\"]")!.click();
    const reply = m.q("[data-task-input=\"task:tsk-000001\"]")!;
    reply.value = "Like this";
    reply.fire("input");
    reply.fire("paste", { clipboardData: { files: [new File([PNG], "x.png", { type: "image/png" })], items: [], getData: () => "" }, preventDefault() {} });
    await tick();
    m.q("[data-task-id=\"tsk-000001\"] form")!.fire("submit", { preventDefault() {} });
    await tick();
    expect(m.asked.map((r) => (r as { change: unknown }).change)).toEqual([
      { op: "create", ticketSlug: "app-7", title: "Write the copy" },
      { op: "status", taskId: "tsk-000001", action: "start" },
      { op: "reply", taskId: "tsk-000001", body: "Like this", imageBase64: Buffer.from(PNG).toString("base64"), imageMime: "image/png" },
    ]);
    expect(sendsAnything(m.posted, m.asked)).toEqual([]);
    expect(m.q("[data-task-id=\"tsk-000001\"] img")).toBeNull();
    expect(text(m.q("[data-task-id=\"tsk-000001\"] .tb-task-title"))).toBe('<img src=x onerror="alert(1)">');
    // Pins first, then his tasks, then + Add task, then the agent's plan.
    const human = m.q("[data-task-section=\"human\"]")!;
    expect(human.children.map((c) => (c as FakeElement).className)).toEqual(["tb-head", "tb-task", "tb-form tb-add"]);
  });

  test("a queued comment's Send now asks THREAD_DELIVER, once, on his click alone; while blocked it offers Send anyway (force: true)", async () => {
    const queued = pin("tsk-000007", { deliveryState: "queued", sessionId: "hc:t4" });
    const m = mount({ activeWorkspace: null, workspaces: [], threads: [queued] });
    expect(m.asked).toEqual([]);
    const sendBtn = m.q("[data-thread-send-now=\"tsk-000007\"]")!;
    expect(text(sendBtn)).toBe("Send now");
    sendBtn.click();
    await tick();
    expect(m.asked).toEqual([{ type: "THREAD_DELIVER", requestId: expect.any(String), threadId: "tsk-000007" }]);
    const waiting = mount({ activeWorkspace: null, workspaces: [], threads: [queued], sessions: [session({ status: "blocked" })] });
    const forceBtn = waiting.q("[data-thread-send-now=\"tsk-000007\"]")!;
    expect(forceBtn.disabled).toBe(false);
    expect(text(forceBtn)).toBe("Send anyway");
    forceBtn.click();
    await tick();
    expect(waiting.asked).toEqual([{ type: "THREAD_DELIVER", requestId: expect.any(String), threadId: "tsk-000007", force: true }]);
  });

  test("queued pending annotation on a blocked session offers Send anyway (force: true) and deliverQueued sends both threads and annotations", async () => {
    const queuedAnn = {
      id: "ann-000001",
      ticketSlug: "app-7",
      taskId: null,
      triageState: "pending" as const,
      kind: "element" as const,
      sessionId: "hc:t4",
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      pageTitle: "Planner",
      selector: "button.save",
      targetText: "Save",
      anchor: null,
      comment: "Fix padding",
      attachments: [],
      deliveryState: "queued" as const,
      triagedBy: null,
      dismissReason: null,
      createdAt: 100,
      updatedAt: 100,
    };
    const m = mount({ annotations: [queuedAnn], sessions: [session({ status: "blocked" })] });
    const sendBtn = m.q('[data-annotation-id="ann-000001"] [data-triage-action="deliver"]')!;
    expect(text(sendBtn)).toBe("Send anyway");
    sendBtn.click();
    await tick();
    expect(m.asked).toContainEqual({
      type: "ANNOTATION_TRIAGE",
      requestId: expect.any(String),
      annotationId: "ann-000001",
      action: "deliver",
      force: true,
    });

    const m2 = mount({ annotations: [queuedAnn], sessions: [session({ status: "working" })] });
    await m2.view.deliverQueued([], ["ann-000001"]);
    expect(m2.asked).toContainEqual({
      type: "ANNOTATION_TRIAGE",
      requestId: expect.any(String),
      annotationId: "ann-000001",
      action: "deliver",
    });
  });

  // ── Pins and this view ──

  test("a pin its page reports missing says Not on this view and offers Open captured view, never Locate; a visible one offers Locate", () => {
    const m = mount({ threads: [pin("tsk-000003"), pin("tsk-000004", { selector: "a.next" })], activePinStates: { "tsk-000003": "missing", "tsk-000004": "visible" } });
    const missing = m.q("[data-thread-id=\"tsk-000003\"]")!;
    expect(missing.dataset.pinMissing).toBe("true");
    expect(text(missing.querySelector(".thread-missing-badge"))).toBe("Not on this view");
    expect(missing.querySelector("[data-pin-locate]")).toBeNull();
    missing.querySelector("[data-pin-open-captured]")!.click();
    expect(m.posted.at(-1)).toEqual({ type: "THREAD_OPEN_PAGE", url: "http://localhost:30401/plan?tab=week" });
    const shown = m.q("[data-thread-id=\"tsk-000004\"]")!;
    expect(shown.querySelector(".thread-missing-badge")).toBeNull();
    shown.querySelector("[data-pin-locate]")!.click();
    expect(m.posted.at(-1)).toEqual({ type: "THREAD_HIGHLIGHT_PAGE", threadId: "tsk-000004" });
    // Its element came back: redrawn as shown.
    m.set({ activePinStates: { "tsk-000003": "visible", "tsk-000004": "visible" } });
    expect(m.q("[data-thread-id=\"tsk-000003\"] .thread-missing-badge")).toBeNull();
  });

  // ── Redrawing ──

  test("nothing it shows changed: nothing redrawn; a triage (his or the agent's), a new task or a pin's presence redraws at once", () => {
    const m = mount({ tasks: [task("tsk-000001")] });
    const first = m.q("[data-task-id=\"tsk-000001\"]");
    m.view.render();
    expect(m.q("[data-task-id=\"tsk-000001\"]")).toBe(first);
    m.set({ tasks: [task("tsk-000001"), task("tsk-000005")] });
    expect(m.q("[data-task-id=\"tsk-000001\"]")).not.toBe(first);
    const again = m.q("[data-task-id=\"tsk-000001\"]");
    m.set({ annotations: [{ id: "ann-00000002", ticketSlug: "app-7", taskId: null, triageState: "pending", kind: "region", sessionId: null, pageUrl: null, pageKey: null, pageTitle: "", selector: null, targetText: null, anchor: null, comment: "x", attachments: [], deliveryState: "sent", createdAt: NOW, updatedAt: NOW }] });
    expect(m.q("[data-task-id=\"tsk-000001\"]")).not.toBe(again);
    expect(m.q("[data-annotation-id=\"ann-00000002\"]")).not.toBeNull();
    // A push that changes only the loop (a step's evidence, a note) redraws its strip.
    const loop = (summary: string) =>
      ({
        version: 1,
        ticketSlug: "app-7",
        revision: 1,
        activeStepId: "build",
        nodes: [{ id: "build", label: "Build", kind: "work", after: [], source: "default", state: "active", taskCounts: { total: 0, open: 0, inProgress: 0, blocked: 0, done: 0 }, evidence: { kind: "tests", state: "failed", summary, source: "machine" } }],
        warnings: [],
      }) as unknown as LoopSnapshot;
    m.set({ loops: { "app-7": loop("2 fail") } });
    expect(m.q("[data-loop-strip]")!.hidden).toBe(false);
    m.q("[data-loop-toggle]")!.click();
    m.q("[data-loop-step=\"build\"]")!.click();
    expect(m.q("[data-loop-strip]")!.innerHTML).toContain("2 fail");
    m.set({ loops: { "app-7": loop("1 fail") } });
    expect(m.q("[data-loop-strip]")!.innerHTML).toContain("1 fail");
  });

  test("list motion: a thread new to the same view slides in; switching the filter moves nothing; one that leaves folds away inert, then goes", async () => {
    reducedMotion = false;
    const m = mount({ activeWorkspace: null, workspaces: [], threads: [pin("tsk-000003")] });
    expect(m.q("[data-thread-id=\"tsk-000003\"]")!.dataset.entering).toBeUndefined();
    m.set({ threads: [pin("tsk-000003"), pin("tsk-000006")] });
    expect(m.q("[data-thread-id=\"tsk-000006\"]")!.dataset.entering).toBe("true");
    m.set({ threads: [pin("tsk-000006")] });
    const leaving = m.q("[data-thread-id=\"tsk-000003\"]")!;
    expect([leaving.dataset.leaving, leaving.inert, leaving.getAttribute("aria-hidden"), leaving.style.maxHeight]).toEqual(["folding", true, "true", "0px"]);
    await new Promise((r) => setTimeout(r, THREAD_EXIT_MS + 20));
    expect(m.q("[data-thread-id=\"tsk-000003\"]")).toBeNull();
    m.q("[data-thread-status=\"resolved\"]")!.click();
    m.q("[data-thread-status=\"active\"]")!.click();
    expect(m.q("[data-thread-id=\"tsk-000006\"]")!.dataset.entering).toBeUndefined();
  });

  test("null-ticket pending annotation on a ticket board creates its task under that ticket; clicking an orphaned pin reveals it in All tickets", async () => {
    const pickedNote = {
      id: "ann-null-1",
      ticketSlug: null,
      taskId: null,
      triageState: "pending" as const,
      kind: "element" as const,
      sessionId: "hc:t4",
      pageUrl: "https://docs.example.com/api",
      pageKey: "https://docs.example.com/api",
      pageTitle: "Docs",
      selector: "h1",
      targetText: "API",
      anchor: null,
      comment: "Check docs wording",
      attachments: [],
      deliveryState: "sent" as const,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const orphaned = { ...pickedNote, id: "ann-orphan-2", sessionId: "hc:gone", comment: "Dropped before session exited", createdAt: NOW + 1, updatedAt: NOW + 1 };
    const m = mount({ sessions: [session()], annotations: [pickedNote, orphaned] });
    m.selected.value = session();
    m.view.render();
    // On app-7's board: null-ticket annotation to picked session shows; Create task targets app-7 so the new task stays on this board.
    expect(m.q('[data-annotation-id="ann-null-1"]')).not.toBeNull();
    expect(m.q('[data-annotation-id="ann-orphan-2"]')).toBeNull();
    m.q('[data-annotation-id="ann-null-1"] [data-triage-action="create_task"]')!.click();
    await tick();
    expect(m.asked.at(-1)).toEqual({
      type: "ANNOTATION_TRIAGE",
      requestId: expect.any(String),
      annotationId: "ann-null-1",
      action: "create_task",
      ticketSlug: "app-7",
    });
    // Clicking the orphaned pin switches to All tickets so it becomes visible and triagable.
    m.view.openThread("ann-orphan-2");
    expect(m.q('[data-annotation-id="ann-orphan-2"]')).not.toBeNull();
  });

  test("Tasks heading & empty state, Sent to agent · N waiting, Waiting/Queued pill, up-front Send now, and Manual override disclosure preserved across live redraws", () => {
    const waitingAnn = {
      id: "ann-wait-1",
      ticketSlug: "app-7",
      taskId: null,
      triageState: "pending" as const,
      kind: "element" as const,
      sessionId: "hc:t4",
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      pageTitle: "Planner",
      selector: "button.save",
      targetText: "Save",
      anchor: null,
      comment: "Tighten the spacing around Save",
      attachments: [],
      deliveryState: "sent" as const,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const queuedAnn = { ...waitingAnn, id: "ann-queue-2", deliveryState: "queued" as const, comment: "Check mobile breakpoint", createdAt: NOW + 1, updatedAt: NOW + 1 };

    // Empty board uses plain "Tasks" heading and agent-feedback empty copy.
    const emptyBoard = mount({ tasks: [], threads: [], annotations: [] });
    expect(text(emptyBoard.q('[data-task-section="human"] .tb-head'))).toBe("Tasks");
    expect(text(emptyBoard.q('[data-task-section="human"] .tb-empty'))).toBe(
      "No tasks yet on app-7 — add one below, or click Annotate to send page feedback to the agent.",
    );

    const backingDraftSession = session({ key: "run:9", ticketSlug: "chat-1", harnessStatus: "adopted" });
    const draftBoard = mount({
      activeWorkspace: null,
      sessions: [backingDraftSession],
      tickets: [{ slug: "chat-1", title: "Chat", status: "in_progress", project: "chat", draft: true }],
      tasks: [],
      threads: [],
      annotations: [],
    });
    draftBoard.selected.value = backingDraftSession;
    draftBoard.view.render();
    expect(text(draftBoard.q('[data-task-section="human"] .tb-head'))).toBe("Tasks");
    expect(text(draftBoard.q('[data-task-section="human"] .tb-empty'))).toBe(
      "No tasks yet — add one below, or click Annotate to send page feedback to the agent.",
    );

    // Pending annotations section says "Sent to agent · 2 waiting" with collapsed Manual override disclosures.
    const m = mount({
      sessions: [session()],
      tasks: [task("tsk-000001")],
      annotations: [waitingAnn, queuedAnn],
    });
    const pendingHead = m.q('[data-task-section="pending"] .tb-head')!;
    expect(text(pendingHead)).toBe("Sent to agent · 2 waiting");
    expect((pendingHead as unknown as { title?: string }).title).toContain("Feedback sent to the agent");

    const waitRow = m.q('[data-annotation-id="ann-wait-1"]')!;
    const queueRow = m.q('[data-annotation-id="ann-queue-2"]')!;
    expect(text(waitRow.querySelector(".tb-pill"))).toBe("Waiting");
    expect(text(queueRow.querySelector(".tb-pill"))).toBe("Queued");
    // Queued "Send now" sits up front outside Manual override, while Create task / Dismiss / Attach live inside <details>.
    const sendNow = queueRow.querySelector('[data-triage-action="deliver"]')!;
    expect(sendNow.closest("[data-triage-override]")).toBeNull();
    const waitDetails = waitRow.querySelector('[data-triage-override="ann-wait-1"]')!;
    expect(waitDetails.open).toBe(false);
    expect(text(waitDetails.querySelector('[data-triage-override-toggle="ann-wait-1"]'))).toBe("Manual override");
    expect(waitRow.querySelector('[data-triage-action="create_task"]')!.closest("[data-triage-override]")).toBe(waitDetails);
    expect(waitRow.querySelector('[data-triage-action="dismiss"]')!.closest("[data-triage-override]")).toBe(waitDetails);
    expect(waitRow.querySelector('[data-attach-for="ann-wait-1"]')!.closest("[data-triage-override]")).toBe(waitDetails);

    // Opening Manual override survives live STATE_SNAPSHOT redraws AND keeps focus on <summary> (even without CSS.escape)!
    const summaryBefore = m.q('[data-triage-override-toggle="ann-wait-1"]')!;
    summaryBefore.focus();
    waitDetails.open = true;
    waitDetails.fire("toggle");
    const prevCss = (globalThis as Record<string, unknown>).CSS;
    (globalThis as Record<string, unknown>).CSS = undefined;
    try {
      m.set({ tasks: [task("tsk-000001"), task("tsk-000009", { title: "New sibling task" })] });
      const waitDetailsAfterRedraw = m.q('[data-triage-override="ann-wait-1"]')!;
      const summaryAfterRedraw = m.q('[data-triage-override-toggle="ann-wait-1"]')!;
      expect(waitDetailsAfterRedraw).not.toBe(waitDetails);
      expect(waitDetailsAfterRedraw.open).toBe(true);
      expect(m.doc.activeElement).toBe(summaryAfterRedraw);
      expect(m.q('[data-triage-override="ann-queue-2"]')!.open).toBe(false);

      // Opening Dismiss form inside Manual override keeps it open across redraws; collapsing Manual override
      // via <summary> clears the Dismiss form, redraws, and preserves keyboard focus on the rebuilt <summary>.
      m.q('[data-annotation-id="ann-wait-1"] [data-triage-action="dismiss"]')!.click();
      expect(m.q('[data-task-input="dismiss:ann-wait-1"]')).not.toBeNull();
      expect(m.q('[data-triage-override="ann-wait-1"]')!.open).toBe(true);
      const openDetails = m.q('[data-triage-override="ann-wait-1"]')!;
      const summaryBeforeCollapse = m.q('[data-triage-override-toggle="ann-wait-1"]')!;
      summaryBeforeCollapse.focus();
      openDetails.open = false;
      openDetails.fire("toggle");
      const summaryAfterCollapse = m.q('[data-triage-override-toggle="ann-wait-1"]')!;
      expect(summaryAfterCollapse).not.toBe(summaryBeforeCollapse);
      expect(m.doc.activeElement).toBe(summaryAfterCollapse);
      expect(m.q('[data-task-input="dismiss:ann-wait-1"]')).toBeNull();
      m.set({ tasks: [task("tsk-000001"), task("tsk-000009", { title: "Updated sibling task" })] });
      expect(m.q('[data-triage-override="ann-wait-1"]')!.open).toBe(false);
      expect(m.doc.activeElement).toBe(m.q('[data-triage-override-toggle="ann-wait-1"]'));
    } finally {
      (globalThis as Record<string, unknown>).CSS = prevCss;
    }

    // Hiding Tasks & Pins on an adopted backing draft hides the entire .threads-toolbar (no empty strip/border) alongside [data-thread-status-group].
    const loopOnlyDraft = session({
      key: "run:11",
      ticketSlug: "chat-2",
      harnessStatus: "adopted",
      features: { tasks: false, loop: true, telemetry: true },
    });
    const toolbarView = mount({
      activeWorkspace: null,
      sessions: [loopOnlyDraft],
      tickets: [{ slug: "chat-2", title: "Loop chat", status: "in_progress", project: "chat", draft: true }],
      tasks: [],
      threads: [],
      annotations: [],
    });
    toolbarView.selected.value = loopOnlyDraft;
    toolbarView.view.render();
    expect(toolbarView.q(".threads-toolbar")!.hidden).toBe(true);
    expect(toolbarView.q("[data-thread-status-group]")!.hidden).toBe(true);
    expect(toolbarView.q("[data-tasks-feature-off]")).not.toBeNull();
    const tasksBackOn = { ...loopOnlyDraft, features: { tasks: true, loop: true, telemetry: true } };
    toolbarView.selected.value = tasksBackOn;
    toolbarView.set({ sessions: [tasksBackOn] });
    expect(toolbarView.q(".threads-toolbar")!.hidden).toBe(false);
    expect(toolbarView.q("[data-thread-status-group]")!.hidden).toBe(false);
  });

  // ── LLM task titles on pinned cards & inline dev rename override ──

  test("threadHeadline prefers t.title over first comment and falls back cleanly when absent or blank", () => {
    const withTitle = pin("tsk-000041", { title: "Fix clipped save button" });
    expect(threadHeadline(withTitle)).toBe("Fix clipped save button");
    expect(threadHeadline(pin("tsk-000042", { title: "   " }))).toBe("The save button is off");
    expect(threadHeadline(pin("tsk-000043", { title: undefined }))).toBe("The save button is off");
    expect(threadHeadline(pin("tsk-000044", { title: undefined, messages: [] }))).toBe("button.save");
  });

  test("pinned card leads with LLM title while expanded timeline keeps full comment; inline Rename works across pinned cards, plain human tasks, and agent steps with zero terminal sends", async () => {
    const pinnedCard = pin("tsk-000051", {
      title: "Fix save button alignment",
      messages: [
        {
          id: "tmsg-00000051",
          threadId: "tsk-000051",
          author: "user",
          body: "The save button sits 4px too low when the drawer is open on narrow screens",
          authorLabel: "via annotation ann-000051",
          createdAt: NOW - 5_000,
        },
      ],
    });
    const humanTask = task("tsk-000052", { title: "Check keyboard tab order" });
    const agentStep = task("tsk-000053", { source: "agent", status: "doing", title: "Wire focus ring styles" });

    const m = mount({ threads: [pinnedCard], tasks: [humanTask, agentStep] });

    // Pinned card shows crisp LLM title as headline, while expanded timeline still shows the full original user comment.
    const pinCard = () => m.q('[data-thread-id="tsk-000051"]')!;
    expect(text(pinCard().querySelector(".thread-headline"))).toBe("Fix save button alignment");
    pinCard().querySelector(".thread-summary")!.click();
    expect(pinCard().dataset.selected).toBe("true");
    expect(text(pinCard().querySelector(".thread-msg-body"))).toContain("The save button sits 4px too low");

    // 1. Inline Rename on expanded pinned thread card: open, preserve draft across live snapshots, Escape restores focus, blank error, Enter saves.
    pinCard().querySelector('[data-task-rename-open="tsk-000051"]')!.click();
    expect(pinCard().dataset.selected).toBe("true"); // Clicking Rename never collapses card.
    const pinInput = () => m.q('[data-task-rename-input="tsk-000051"]')!;
    expect(pinInput().value).toBe("Fix save button alignment");
    expect(m.doc.activeElement).toBe(pinInput());

    // Live STATE_SNAPSHOT mid-edit preserves draft + focus without clobbering.
    pinInput().value = "Align drawer save";
    pinInput().fire("input");
    m.set({ tasks: [task("tsk-000052", { title: "Check keyboard tab order", status: "doing" }), agentStep] });
    expect(pinInput().value).toBe("Align drawer save");
    expect(m.doc.activeElement).toBe(pinInput());

    // Escape cancels cleanly, restores focus to Rename trigger, and sends zero RPCs.
    pinInput().fire("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(m.q('[data-task-rename-form="tsk-000051"]')).toBeNull();
    expect(m.doc.activeElement).toBe(m.q('[data-task-rename-open="tsk-000051"]'));
    expect(m.asked).toEqual([]);

    // Submitting unchanged title closes cleanly without redundant RPC.
    pinCard().querySelector('[data-task-rename-open="tsk-000051"]')!.click();
    pinInput().value = "  Fix save button alignment  ";
    pinInput().fire("input");
    pinInput().fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.q('[data-task-rename-form="tsk-000051"]')).toBeNull();
    expect(m.asked).toEqual([]);

    // Blank title shows inline error without calling hub; typing clears error.
    pinCard().querySelector('[data-task-rename-open="tsk-000051"]')!.click();
    pinInput().value = "   ";
    pinInput().fire("input");
    pinInput().fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(text(m.q('[data-task-rename-error="tsk-000051"]'))).toBe("Title can't be empty.");
    expect(m.asked).toEqual([]);

    // Backend refusal keeps form + draft open with inline error.
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: false, error: "Rename refused" });
    pinInput().value = "Align drawer Save button";
    pinInput().fire("input");
    expect(m.q('[data-task-rename-error="tsk-000051"]')).toBeNull();
    pinInput().fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(text(m.q('[data-task-rename-error="tsk-000051"]'))).toBe("Rename refused");
    expect(pinInput().value).toBe("Align drawer Save button");

    // Backend success closes form and live snapshot updates headline (proving t.title is in renderKey).
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true });
    m.q('[data-task-rename-form="tsk-000051"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.q('[data-task-rename-form="tsk-000051"]')).toBeNull();
    expect(m.asked.at(-1)).toEqual({
      type: "TASK_CHANGE",
      requestId: expect.any(String),
      change: { op: "rename", taskId: "tsk-000051", title: "Align drawer Save button" },
    });
    m.set({ threads: [{ ...pinnedCard, title: "Align drawer Save button" }] });
    expect(text(pinCard().querySelector(".thread-headline"))).toBe("Align drawer Save button");

    // 2. Inline Rename on plain human task.
    m.q('[data-task-id="tsk-000052"] [data-task-rename-open="tsk-000052"]')!.click();
    const humanInput = m.q('[data-task-rename-input="tsk-000052"]')!;
    humanInput.value = "Audit keyboard tab order";
    humanInput.fire("input");
    humanInput.fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.asked.at(-1)).toEqual({
      type: "TASK_CHANGE",
      requestId: expect.any(String),
      change: { op: "rename", taskId: "tsk-000052", title: "Audit keyboard tab order" },
    });

    // 3. Inline Rename on agent plan step.
    m.q('[data-task-id="tsk-000053"] [data-task-rename-open="tsk-000053"]')!.click();
    const stepInput = m.q('[data-task-rename-input="tsk-000053"]')!;
    stepInput.value = "Polish focus ring contrast";
    stepInput.fire("input");
    m.q('[data-task-rename-form="tsk-000053"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.asked.at(-1)).toEqual({
      type: "TASK_CHANGE",
      requestId: expect.any(String),
      change: { op: "rename", taskId: "tsk-000053", title: "Polish focus ring contrast" },
    });

    // Zero terminal sends.
    expect(sendsAnything(m.posted, m.asked)).toEqual([]);
  });

  test("stale submitRename after deletedId/connectionLost, synchronous focus+caret across rapid async-rAF snapshots, card/filter/deletion lifecycle, and renaming done/resolved tasks", async () => {
    const pinA = pin("tsk-000061", { title: "Card A title" });
    const pinB = pin("tsk-000062", { title: "Card B title" });
    const resolvedPin = pin("tsk-000063", { title: "Resolved pin title", status: "resolved", resolvedAt: NOW - 1_000 });
    const humanOpen = task("tsk-000064", { title: "Open plain task" });
    const humanDone = task("tsk-000065", { title: "Done plain task", status: "done", resolvedAt: NOW - 1_000 });

    // 1. Stale in-flight submitRename after deletedId AND after connectionLost never clobbers another task's form;
    //    and Delete button on the pinned card is disabled while rename is busy.
    const m = mount({ threads: [pinA, pinB, resolvedPin], tasks: [humanOpen, humanDone] });
    const pendingAsks: { req: PanelHubRequest; resolve: (res: unknown) => void }[] = [];
    m.answer = (req) =>
      new Promise((resolve) => {
        pendingAsks.push({ req, resolve });
      });

    m.q('[data-thread-id="tsk-000061"] .thread-summary')!.click();
    m.q('[data-task-rename-open="tsk-000061"]')!.click();
    const delBtnBefore = m.q('[data-thread-delete="tsk-000061"]')!;
    expect(delBtnBefore.disabled).toBe(false);

    const inputA = m.q('[data-task-rename-input="tsk-000061"]')!;
    inputA.value = "Updated A while slow";
    inputA.fire("input");
    m.q('[data-task-rename-form="tsk-000061"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    // While rename RPC is in-flight, pinned card Delete button must be disabled.
    expect(m.q('[data-thread-delete="tsk-000061"]')!.disabled).toBe(true);
    expect(pendingAsks).toHaveLength(1);

    // Card A gets deleted while its rename is in-flight -> clears rename state, allowing us to edit humanOpen.
    m.view.handleMessage({ type: "THREAD_MUTATION_RESULT", requestId: "del-1", ok: true, deletedId: "tsk-000061" });
    expect(m.q('[data-task-rename-form="tsk-000061"]')).toBeNull();
    m.q('[data-task-id="tsk-000064"] [data-task-rename-open="tsk-000064"]')!.click();
    const openInput = m.q('[data-task-rename-input="tsk-000064"]')!;
    openInput.value = "User editing plain task";
    openInput.fire("input");

    // Stale RPC from deleted Card A now settles -> must NOT clobber humanOpen's form or draft!
    pendingAsks.shift()!.resolve({ type: "TASK_CHANGE_RESULT", requestId: "old", ok: false, error: "No task tsk-000061" });
    await tick();
    expect(m.q('[data-task-rename-form="tsk-000064"]')).not.toBeNull();
    expect(m.q('[data-task-rename-input="tsk-000064"]')!.value).toBe("User editing plain task");
    expect(m.q('[data-task-rename-error="tsk-000064"]')).toBeNull();

    // Now test stale submitRename across connectionLost: submit humanOpen, drop connection, start editing pinB, then resolve stale RPC.
    m.q('[data-task-rename-form="tsk-000064"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    expect(pendingAsks).toHaveLength(1);
    m.view.connectionLost();
    expect(m.q('[data-task-rename-error="tsk-000064"]')).not.toBeNull();
    // Cancel and open rename on pinB instead.
    m.q('[data-task-rename-cancel="tsk-000064"]')!.click();
    m.q('[data-thread-id="tsk-000062"] .thread-summary')!.click();
    m.q('[data-task-rename-open="tsk-000062"]')!.click();
    m.q('[data-task-rename-input="tsk-000062"]')!.value = "Editing B cleanly";
    m.q('[data-task-rename-input="tsk-000062"]')!.fire("input");

    pendingAsks.shift()!.resolve({ type: "TASK_CHANGE_RESULT", requestId: "old-2", ok: true });
    await tick();
    expect(m.q('[data-task-rename-form="tsk-000062"]')).not.toBeNull();
    expect(m.q('[data-task-rename-input="tsk-000062"]')!.value).toBe("Editing B cleanly");

    // 2. Two rapid back-to-back STATE_SNAPSHOT pushes with ASYNC rAF (never flushed) preserve focus & caret synchronously!
    const queuedRaf: (() => void)[] = [];
    globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => {
      queuedRaf.push(() => fn(0));
      return queuedRaf.length;
    }) as typeof requestAnimationFrame;

    // Give FakeElement inputs selectionStart/selectionEnd/setSelectionRange support for this check.
    const installSelection = (el: FakeElement) => {
      const inp = el as FakeElement & { selectionStart: number | null; selectionEnd: number | null; setSelectionRange: (a: number, b: number) => void };
      if (typeof inp.setSelectionRange !== "function") {
        inp.selectionStart = 0;
        inp.selectionEnd = 0;
        inp.setSelectionRange = (a: number, b: number) => {
          inp.selectionStart = a;
          inp.selectionEnd = b;
        };
      }
      return inp;
    };
    const origCreate = m.doc.createElement.bind(m.doc);
    m.doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      if (tag === "input") installSelection(el);
      return el;
    };

    // Re-open rename on humanOpen to get an instrumented input and set caret range (4, 9).
    m.q('[data-task-rename-cancel="tsk-000062"]')!.click();
    m.q('[data-task-id="tsk-000064"] [data-task-rename-open="tsk-000064"]')!.click();
    const inp0 = installSelection(m.q('[data-task-rename-input="tsk-000064"]')!);
    expect(m.doc.activeElement).toBe(inp0);
    inp0.value = "Draft with caret";
    inp0.fire("input");
    inp0.setSelectionRange(4, 9);

    // Push TWO rapid snapshots WITHOUT running any queued rAF callbacks!
    m.set({ tasks: [task("tsk-000064", { title: "Open plain task", status: "doing" }), humanDone] });
    const inp1 = m.q('[data-task-rename-input="tsk-000064"]') as FakeElement & { selectionStart: number | null; selectionEnd: number | null };
    expect(inp1).not.toBe(inp0);
    expect(m.doc.activeElement).toBe(inp1);
    expect([inp1.selectionStart, inp1.selectionEnd]).toEqual([4, 9]);

    m.set({ tasks: [task("tsk-000064", { title: "Open plain task", status: "review" }), humanDone] });
    const inp2 = m.q('[data-task-rename-input="tsk-000064"]') as FakeElement & { selectionStart: number | null; selectionEnd: number | null };
    expect(inp2).not.toBe(inp1);
    expect(m.doc.activeElement).toBe(inp2);
    expect([inp2.selectionStart, inp2.selectionEnd]).toEqual([4, 9]);

    // 3. Expanding card B while editing card A collapses A cleanly without an orphaned rename form (and re-expanding A doesn't resurrect draft).
    m.q('[data-task-rename-cancel="tsk-000064"]')!.click();
    m.q('[data-thread-id="tsk-000061"] .thread-summary')!.click();
    m.q('[data-task-rename-open="tsk-000061"]')!.click();
    m.q('[data-task-rename-input="tsk-000061"]')!.value = "Unsaved A draft";
    m.q('[data-task-rename-input="tsk-000061"]')!.fire("input");
    expect(m.q('[data-task-rename-form="tsk-000061"]')).not.toBeNull();
    // Click card B summary -> A collapses and its rename form is gone (never orphaned on collapsed A).
    m.q('[data-thread-id="tsk-000062"] .thread-summary')!.click();
    expect(m.q('[data-thread-id="tsk-000061"]')!.dataset.selected).toBe("false");
    expect(m.q('[data-thread-id="tsk-000062"]')!.dataset.selected).toBe("true");
    expect(m.q('[data-task-rename-form="tsk-000061"]')).toBeNull();
    // Re-expanding A does NOT resurrect the old rename form.
    m.q('[data-thread-id="tsk-000061"] .thread-summary')!.click();
    expect(m.q('[data-task-rename-form="tsk-000061"]')).toBeNull();

    // 4. Remote deletion clears non-busy rename state cleanly (even if a new snapshot later restores an id or switches view).
    m.q('[data-task-id="tsk-000064"] [data-task-rename-open="tsk-000064"]')!.click();
    expect(m.q('[data-task-rename-form="tsk-000064"]')).not.toBeNull();
    m.set({ tasks: [humanDone] }); // tsk-000064 remotely deleted!
    expect(m.q('[data-task-rename-form="tsk-000064"]')).toBeNull();
    // Even if a task with that id reappeared, zombie draft was already cleared.
    m.set({ tasks: [humanOpen, humanDone] });
    expect(m.q('[data-task-rename-form="tsk-000064"]')).toBeNull();

    // 5. Switching status filter clears non-busy rename state; and renaming a resolved/done task works end-to-end!
    m.answer = (req) => ({ type: `${req.type}_RESULT`, requestId: req.requestId, ok: true });
    m.q('[data-task-id="tsk-000064"] [data-task-rename-open="tsk-000064"]')!.click();
    expect(m.q('[data-task-rename-form="tsk-000064"]')).not.toBeNull();
    m.q('[data-thread-status="resolved"]')!.click();
    expect(m.q('[data-task-rename-form="tsk-000064"]')).toBeNull();

    // Rename done plain task in Resolved filter.
    m.q('[data-task-id="tsk-000065"] [data-task-rename-open="tsk-000065"]')!.click();
    const doneInput = m.q('[data-task-rename-input="tsk-000065"]')!;
    doneInput.value = "Renamed done plain task";
    doneInput.fire("input");
    m.q('[data-task-rename-form="tsk-000065"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.asked.at(-1)).toEqual({
      type: "TASK_CHANGE",
      requestId: expect.any(String),
      change: { op: "rename", taskId: "tsk-000065", title: "Renamed done plain task" },
    });

    // Rename resolved pinned card in Resolved filter.
    m.q('[data-thread-id="tsk-000063"] .thread-summary')!.click();
    m.q('[data-task-rename-open="tsk-000063"]')!.click();
    const resPinInput = m.q('[data-task-rename-input="tsk-000063"]')!;
    resPinInput.value = "Renamed resolved pin";
    resPinInput.fire("input");
    m.q('[data-task-rename-form="tsk-000063"]')!.fire("submit", { preventDefault() {}, stopPropagation() {} });
    await tick();
    expect(m.asked.at(-1)).toEqual({
      type: "TASK_CHANGE",
      requestId: expect.any(String),
      change: { op: "rename", taskId: "tsk-000063", title: "Renamed resolved pin" },
    });

    // Switching ticket scope clears non-busy rename state too.
    m.q('[data-task-rename-open="tsk-000065"]')!.click();
    expect(m.q('[data-task-rename-form="tsk-000065"]')).not.toBeNull();
    m.set({
      activeWorkspace: { ...workspace, uid: "ws-2", ticketSlug: "app-8", ticketTitle: "Other ticket" },
      tickets: [
        { slug: "app-7", title: "Weekly planner", status: "in_progress", project: "app" },
        { slug: "app-8", title: "Other ticket", status: "in_progress", project: "app" },
      ],
    });
    expect(m.q('[data-task-rename-form="tsk-000065"]')).toBeNull();
    // Returning to app-7 does not resurrect the old draft.
    m.set({ activeWorkspace: workspace });
    expect(m.q('[data-task-rename-form="tsk-000065"]')).toBeNull();
  });
});
