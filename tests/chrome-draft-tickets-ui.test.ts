/**
 * Draft tickets and terminal hosts in the extension, against the hub's RPCs:
 *
 * - The background following a chat from `hc:t5` to `run:<id>` when he
 *   Tracks it, whichever of the hub's two messages lands first: the pure
 *   parts (session-follow.ts) with the panel's own resolution, and
 *   background.ts itself in an MV3 harness (his pick, the tab's, the site's
 *   and his tab binding follow; the requests' wire and answers).
 * - The Tasks tab's Track strip for an agent's chat on no ticket (never a
 *   shell's, an orchestrator's, offline, or on a ticket), and a ticket's bar:
 *   a draft's Promote (one click into its registered project, else an inline
 *   picker Escape closes), Give it a workspace (draft or promoted, never
 *   with one), focus held across the saves; run in tests/fake-dom.ts.
 * - The Sea's ticket view drawing the same bar and acting on it.
 * - The terminal backend switch (backend-choice.ts) in the full tab's
 *   Settings (app-views.ts): Herdr Core / tmux, aria-pressed, tmux's honest
 *   note, and nothing to switch with one choice or an older hub.
 *
 * None of these types into a terminal: they ask the hub only for
 * session.adopt_draft, ticket.promote, ticket.workspace_create,
 * backend.select and ticket.get.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "path";
import type { ChromeSessionSummary, ChromeTerminalBackendInfo, ChromeTicketDetail, ChromeTicketSummary, ChromeWorkspaceEntry } from "../src/core/chrome-protocol";
import { settingsViewHtml } from "../extension/src/app-views";
import { backendChoices, backendNote, backendSwitchHtml, pressedBackend } from "../extension/src/backend-choice";
import { createFocusKeeper } from "../extension/src/focus-keeper";
import type { ExtensionStateSnapshot, PanelHubRequest } from "../extension/src/messages";
import { mountSeaNav, ticketViewHtml, type SeaNav, type SeaNavContext, type TicketViewModel } from "../extension/src/sea-nav";
import { resolveTabSessionKey } from "../extension/src/session-format";
import { adoptedSessions, followSessionKeys, sessionKeyMoves } from "../extension/src/session-follow";
import { mountTasksView, type TasksView } from "../extension/src/tasks-view";
import { ThreadShotCache } from "../extension/src/thread-shots";
import { IDLE_BAR, offersWorkspace, ticketBarHtml, ticketBarShown, type TicketBarModel } from "../extension/src/ticket-bar";
import { FakeDocument, FakeElement, FakeEvent, FakeFormElement } from "./fake-dom";

const ROOT = resolve(import.meta.dir, "..");
const NOW = 1_800_000_000_000;
const tick = () => new Promise((r) => setTimeout(r, 0));

const session = (over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary => ({
  key: "hc:t5",
  target: "t5",
  backend: "hc",
  kind: "agent",
  terminalAddress: "t5",
  hcAddress: "t5",
  name: "styles chat",
  harness: "agy",
  machine: "dev-server",
  folder: "/scratch",
  ticketSlug: null,
  ticketTitle: null,
  status: "idle",
  blockedKind: null,
  message: null,
  controllable: true,
  reachable: true,
  ...over,
});
const chat = session();
const planner = session({ key: "hc:t4", target: "t4", terminalAddress: "t4", hcAddress: "t4", name: "planner", ticketSlug: "app-1", ticketTitle: "Weekly planner" });
const draft: ChromeTicketSummary = { slug: "chat-1", title: "Ship the styles", status: "in_progress", project: "chat", draft: true };
const run9 = session({ key: "run:9", ticketSlug: draft.slug, ticketTitle: draft.title, project: "chat" });

/** An event at `target`, heard by the listeners on `host` it bubbles to (fake-dom fires only its own element's). */
function emit(host: FakeElement, type: string, target: FakeElement, init: Partial<FakeEvent> & Record<string, unknown> = {}): FakeEvent {
  const e = Object.assign(new FakeEvent(type), init, { target });
  for (const fn of host.listeners.get(type) ?? []) fn(e);
  return e;
}

// ── Following a chat's session key ──────────────────────────────────────────

describe("a Tracked chat's session key: hc:t5 becomes run:<id>, and the panel follows it", () => {
  test("pure: a key that left the list for a new key on the same terminal moved; nothing else does", () => {
    expect([...sessionKeyMoves([planner, chat], [planner, run9])]).toEqual([["hc:t5", "run:9"]]);
    // Its run ended with the terminal still open: back the other way.
    expect([...sessionKeyMoves([planner, run9], [planner, chat])]).toEqual([["run:9", "hc:t5"]]);
    // The same list, a chat that ended, another terminal's new chat, or one with no terminal to tell: no move.
    expect(sessionKeyMoves([planner, chat], [planner, chat]).size).toBe(0);
    expect(sessionKeyMoves([planner, chat], [planner]).size).toBe(0);
    expect(sessionKeyMoves([chat], [session({ key: "run:9", terminalAddress: "t6", hcAddress: "t6" })]).size).toBe(0);
    expect(sessionKeyMoves([session({ terminalAddress: null })], [session({ key: "run:9", terminalAddress: null })]).size).toBe(0);
    // Another machine's t5 is another terminal.
    expect(sessionKeyMoves([chat], [session({ key: "run:9", terminalAddress: "thinkpad/t5" })]).size).toBe(0);
  });

  test("pure: his pick, each tab's and each site's follow; his own tab binding is bound again, an agent's left to the hub; nothing moved keeps every object", () => {
    const picks = {
      selected: "hc:t5",
      tabSessions: { 42: "hc:t5", 7: "hc:t4" },
      preferredSessions: { "http://localhost:3000": "hc:t5", "http://localhost:4000": "hc:t4" },
      bindings: [
        { tabId: 42, sessionKey: "hc:t5", boundBy: "user" as const, boundAt: 1, url: "http://localhost:3000/", title: "App" },
        { tabId: 8, sessionKey: "hc:t5", boundBy: "agent" as const, boundAt: 1, url: "http://localhost:3000/b", title: "B" },
        { tabId: 7, sessionKey: "hc:t4", boundBy: "user" as const, boundAt: 1, url: "http://localhost:4000/", title: "Planner" },
      ],
    };
    const followed = followSessionKeys(picks, new Map([["hc:t5", "run:9"]]));
    expect(followed.selected).toBe("run:9");
    expect(followed.tabSessions).toEqual({ 42: "run:9", 7: "hc:t4" });
    expect(followed.preferredSessions).toEqual({ "http://localhost:3000": "run:9", "http://localhost:4000": "hc:t4" });
    expect(followed.bindings.map((b) => [b.tabId, b.sessionKey, b.boundBy])).toEqual([
      [42, "run:9", "user"],
      [8, "hc:t5", "agent"],
      [7, "hc:t4", "user"],
    ]);
    expect(followed.rebound.map((b) => [b.tabId, b.sessionKey])).toEqual([[42, "run:9"]]);
    const still = followSessionKeys(picks, new Map([["hc:t9", "run:2"]]));
    expect(still.tabSessions).toBe(picks.tabSessions);
    expect(still.preferredSessions).toBe(picks.preferredSessions);
    expect(still.bindings).toBe(picks.bindings);
    expect(still.rebound).toEqual([]);
  });

  test("pure: the answer to his Track puts the chat under its run on its ticket until the hub's list does; a list that came first stays as it is", () => {
    const patched = adoptedSessions([planner, chat], "hc:t5", "run:9", draft);
    expect(patched.map((s) => [s.key, s.ticketSlug, s.project ?? null, s.terminalAddress])).toEqual([
      ["hc:t4", "app-1", null, "t4"],
      ["run:9", "chat-1", "chat", "t5"],
    ]);
    const listed = [planner, run9];
    expect(adoptedSessions(listed, "hc:t5", "run:9", draft)).toBe(listed);
  });

  test("both orders over the socket, and a stale list in between: the panel's pick on a tab of no workspace is never lost and ends on run:9", () => {
    const tab = { tabId: 1, url: "https://docs.example.test/" };
    const shown = (selected: string | null, sessions: ChromeSessionSummary[]) =>
      resolveTabSessionKey({ tab, bindings: [], preferredSessions: {}, sessions, currentSessionKey: selected });
    const follow = (selected: string, moves: Map<string, string>) =>
      followSessionKeys({ selected, tabSessions: {}, preferredSessions: {}, bindings: [] }, moves).selected!;

    // The answer first, then the hub's list.
    let sessions = [planner, chat];
    let selected = "hc:t5";
    sessions = adoptedSessions(sessions, "hc:t5", "run:9", draft);
    selected = follow(selected, new Map([["hc:t5", "run:9"]]));
    expect(shown(selected, sessions)).toBe("run:9");
    expect(sessions.find((s) => s.key === selected)?.ticketSlug).toBe("chat-1");
    // A list read before the adoption lands late: back on hc:t5, still the same chat, never nothing.
    const stale = [planner, chat];
    selected = follow(selected, sessionKeyMoves(sessions, stale));
    sessions = stale;
    expect(shown(selected, sessions)).toBe("hc:t5");
    const fresh = [planner, run9];
    selected = follow(selected, sessionKeyMoves(sessions, fresh));
    sessions = fresh;
    expect(shown(selected, sessions)).toBe("run:9");

    // The hub's list first, then the answer, which finds nothing left to move.
    sessions = [planner, chat];
    selected = "hc:t5";
    selected = follow(selected, sessionKeyMoves(sessions, [planner, run9]));
    sessions = [planner, run9];
    expect(shown(selected, sessions)).toBe("run:9");
    const answered = adoptedSessions(sessions, "hc:t5", "run:9", draft);
    expect(answered).toBe(sessions);
    expect(follow(selected, new Map([["hc:t5", "run:9"]]))).toBe("run:9");
  });

  test("MV3 background: his Track's wire, the chat followed from hc:t5 to run:9 when the answer lands first and from hc:t6 to run:10 when the list does, his tab bound again; Promote, Give it a workspace and the backend switch round-trip by requestId", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const stored = [];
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
      const tab = { id: 42, windowId: 1, url: "http://localhost:3000/plan", title: "Planner", active: true, status: "complete" };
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
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc-42", result: tab.url }] : [{}]) },
        tabs: { query: async () => [tab], get: async () => tab, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async (o) => void stored.push(o) },
          session: { get: async () => ({}), set: async (o) => void stored.push(o) },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      const base = { backend: "hc", kind: "agent", harness: "agy", machine: "home", folder: "/scratch", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true };
      const t5 = { ...base, key: "hc:t5", target: "t5", terminalAddress: "t5", hcAddress: "t5" };
      const t6 = { ...base, key: "hc:t6", target: "t6", terminalAddress: "t6", hcAddress: "t6" };
      const hcInfo = { id: "hc", label: "Herdr Core", version: "0.9.1", daemon: null, machines: [], availableBackends: ["hc", "tmux"],
        capabilities: { status: true, machines: true, events: true, attach: true, manageHosts: true, daemonControl: true } };
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [t5, t6], threads: [], bindings: [], tickets: [], tasks: [], terminalBackend: hcInfo });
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
      const fromPanel = (m) => portMsg[0](m);
      const lastState = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;

      // He picks the chat t5 on the app's tab: his pick, the tab's, the site's, and his binding on the hub.
      fromPanel({ type: "SESSION_BIND", tabId: 42, sessionKey: "hc:t5", url: tab.url, title: tab.title });
      await sleep(5);
      const fromBind = panelMsgs.length;

      // 1. His Track with a first task; the answer lands before the hub's list.
      fromPanel({ type: "SESSION_ADOPT_DRAFT", requestId: "adopt-1", sessionKey: "hc:t5", initialTask: { title: "Ship the styles" } });
      await sleep(5);
      const adoptWire = ws.sent.filter((m) => m.type === "session.adopt_draft");
      const ticket = { slug: "chat-1", title: "Ship the styles", status: "in_progress", project: "chat", draft: true };
      const task = { id: "tsk-1", ticketSlug: "chat-1", title: "Ship the styles", source: "human", kind: "task", status: "todo", blockedReason: null,
        position: 0, sessionId: null, pageUrl: null, pageTitle: "", createdAt: 1, updatedAt: 1, resolvedAt: null, messages: [] };
      const beforeAnswer = panelMsgs.length;
      ws.serve({ type: "session.adopt_draft.result", requestId: "adopt-1", ok: true, ticket, runId: 9, task });
      await sleep(5);
      const answerOrder = panelMsgs.slice(beforeAnswer).map((m) => m.type);
      const afterAnswer = lastState();
      const rebound = ws.sent.filter((m) => m.type === "session.bind" && m.sessionKey === "run:9");
      const run9 = { ...t5, key: "run:9", ticketSlug: "chat-1", ticketTitle: "Ship the styles", project: "chat" };
      ws.serve({ type: "sessions.updated", sessions: [run9, t6] });
      await sleep(5);
      const afterList = lastState();

      // 2. He picks t6 and Tracks it; the hub's list lands before the answer.
      fromPanel({ type: "SESSION_SELECT", sessionKey: "hc:t6" });
      fromPanel({ type: "SESSION_ADOPT_DRAFT", requestId: "adopt-2", sessionKey: "hc:t6" });
      await sleep(5);
      const run10 = { ...t6, key: "run:10", ticketSlug: "chat-2", ticketTitle: "Chat in t6", project: "chat" };
      ws.serve({ type: "sessions.updated", sessions: [run9, run10] });
      await sleep(5);
      const listFirst = lastState();
      ws.serve({ type: "session.adopt_draft.result", requestId: "adopt-2", ok: true, ticket: { ...ticket, slug: "chat-2", title: "Chat in t6" }, runId: 10 });
      await sleep(5);
      const answerSecond = lastState();
      const snapshots = panelMsgs.slice(fromBind).filter((m) => m.type === "STATE_SNAPSHOT").map((m) => m.state);
      const lostPicks = snapshots.filter((s) => s.selectedSessionKey === null || !s.sessions.some((x) => x.key === s.selectedSessionKey)).length;

      // 3. Promote, Give it a workspace and the backend switch: their wire, and their answers by requestId.
      fromPanel({ type: "TICKET_PROMOTE", requestId: "promote-1", slug: "chat-1", project: "app" });
      fromPanel({ type: "TICKET_WORKSPACE_CREATE", requestId: "ws-1", slug: "chat-1" });
      fromPanel({ type: "BACKEND_SELECT", requestId: "backend-1", backend: "tmux" });
      await sleep(5);
      const wires = ws.sent.filter((m) => ["ticket.promote", "ticket.workspace_create", "backend.select"].includes(m.type));
      ws.serve({ type: "ticket.promote.result", requestId: "promote-1", ok: true, ticket: { ...ticket, project: "app", draft: false } });
      ws.serve({ type: "backend.select.result", requestId: "backend-1", ok: true, terminalBackend: { ...hcInfo, id: "tmux", label: "tmux",
        capabilities: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false } } });
      await sleep(5);
      const afterMoves = lastState();
      // The socket closes with the workspace unanswered: the panel hears it failed.
      ws.readyState = 3;
      ws.emit("close", { code: 1006, reason: "" });
      await sleep(5);

      console.log(JSON.stringify({
        adoptWire, answerOrder, afterAnswer, rebound, afterList, listFirst, answerSecond, lostPicks, wires, afterMoves,
        results: panelMsgs.filter((m) => /^(SESSION_ADOPT_DRAFT|TICKET_PROMOTE|TICKET_WORKSPACE_CREATE|BACKEND_SELECT)_RESULT$/.test(m.type)),
        stored,
        typed: ws.sent.filter((m) => ["session.send", "thread.deliver", "feedback.send", "task.unblock_reply"].includes(m.type)).length,
      }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`MV3 harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    type Snap = ExtensionStateSnapshot;
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      adoptWire: unknown[];
      answerOrder: string[];
      afterAnswer: Snap;
      rebound: { tabId: number; sessionKey: string }[];
      afterList: Snap;
      listFirst: Snap;
      answerSecond: Snap;
      lostPicks: number;
      wires: unknown[];
      afterMoves: Snap;
      results: Record<string, unknown>[];
      stored: Record<string, unknown>[];
      typed: number;
    };

    expect(out.adoptWire).toEqual([{ type: "session.adopt_draft", requestId: "adopt-1", sessionKey: "hc:t5", initialTask: { title: "Ship the styles" } }]);
    // The state moves first, so the panel already shows the chat on its ticket when his Track's answer resolves.
    expect(out.answerOrder.indexOf("STATE_SNAPSHOT")).toBeGreaterThanOrEqual(0);
    expect(out.answerOrder.indexOf("STATE_SNAPSHOT")).toBeLessThan(out.answerOrder.indexOf("SESSION_ADOPT_DRAFT_RESULT"));
    const a = out.afterAnswer;
    expect(a.selectedSessionKey).toBe("run:9");
    expect(a.sessions.map((s) => [s.key, s.ticketSlug])).toEqual([
      ["run:9", "chat-1"],
      ["hc:t6", null],
    ]);
    expect(a.tabSessions).toEqual({ 42: "run:9" });
    expect(a.preferredSessions).toEqual({ "http://localhost:3000": "run:9" });
    expect(a.bindings.map((b) => [b.tabId, b.sessionKey, b.boundBy])).toEqual([[42, "run:9", "user"]]);
    expect(a.tickets.map((t) => [t.slug, t.draft])).toEqual([["chat-1", true]]);
    expect(a.tasks.map((t) => t.id)).toEqual(["tsk-1"]);
    expect(out.rebound).toEqual([{ type: "session.bind", tabId: 42, sessionKey: "run:9", url: "http://localhost:3000/plan", title: "Planner" }] as never);
    expect(out.afterList.selectedSessionKey).toBe("run:9");
    expect(out.afterList.sessions.map((s) => s.key)).toEqual(["run:9", "hc:t6"]);
    // The list first: followed by it alone; the answer after finds nothing left to move and adds no second entry.
    expect(out.listFirst.selectedSessionKey).toBe("run:10");
    expect(out.answerSecond.selectedSessionKey).toBe("run:10");
    expect(out.answerSecond.sessions.map((s) => s.key)).toEqual(["run:9", "run:10"]);
    expect(out.answerSecond.tickets.map((t) => t.slug)).toEqual(["chat-1", "chat-2"]);
    expect(out.lostPicks).toBe(0);
    // His pick, the tab's and the site's were stored as they moved.
    expect(out.stored).toContainEqual({ cuddy_selected_session: "run:9" });
    expect(out.stored).toContainEqual({ cuddy_tab_sessions: { 42: "run:9" } });
    expect(out.stored).toContainEqual({ cuddy_preferred_sessions: { "http://localhost:3000": "run:9" } });

    expect(out.wires).toEqual([
      { type: "ticket.promote", requestId: "promote-1", slug: "chat-1", project: "app" },
      { type: "ticket.workspace_create", requestId: "ws-1", slug: "chat-1" },
      { type: "backend.select", requestId: "backend-1", backend: "tmux" },
    ]);
    expect(out.afterMoves.tickets.find((t) => t.slug === "chat-1")).toMatchObject({ project: "app", draft: false });
    expect(out.afterMoves.terminalBackend?.id).toBe("tmux");
    const result = (type: string) => out.results.find((r) => r.type === type);
    expect(result("SESSION_ADOPT_DRAFT_RESULT")).toMatchObject({ requestId: "adopt-1", ok: true, runId: 9 });
    expect(result("TICKET_PROMOTE_RESULT")).toMatchObject({ requestId: "promote-1", ok: true });
    expect(result("BACKEND_SELECT_RESULT")).toMatchObject({ requestId: "backend-1", ok: true });
    expect(result("TICKET_WORKSPACE_CREATE_RESULT")).toMatchObject({ requestId: "ws-1", ok: false });
    expect(out.typed).toBe(0);
  });
});

// ── The Tasks tab: Track strip and ticket bar ────────────────────────────────

const PANE = `<div data-ws-banner hidden></div><div data-ticket-bar hidden></div><div data-now-strip hidden></div><div data-loop-strip hidden></div>
<button data-thread-status="active"></button><button data-thread-status="resolved"></button>
<div data-thread-scope-group><button data-thread-scope="page"></button><button data-thread-scope="app"></button></div>
<div data-thread-view-group><button data-thread-view="list"></button><button data-thread-view="ticket"></button></div>
<span data-thread-active-n></span><span data-thread-resolved-n></span>
<div data-threads-empty hidden></div><div data-threads-list></div>`;

const DOCS_TAB = { tabId: 9, windowId: 1, url: "https://docs.example.test/guide", title: "Guide", active: true, updatedAt: NOW };

function snapshot(over: Partial<ExtensionStateSnapshot> = {}): ExtensionStateSnapshot {
  return {
    connection: "connected",
    connectionError: null,
    settings: { host: "127.0.0.1", port: 8558, token: "tok" },
    activeTab: DOCS_TAB,
    activeTabAllowed: false,
    selectedSessionKey: null,
    sessions: [chat, planner],
    projects: [{ name: "app", path: "/repos/app" }],
    tabs: [],
    bindings: [],
    threads: [],
    tickets: [],
    tasks: [],
    loops: {},
    annotations: [],
    workspaces: [],
    activeWorkspace: null,
    previewDomains: [],
    preferredSessions: {},
    tabSessions: {},
    activePinStates: {},
    ...over,
  } as ExtensionStateSnapshot;
}

interface TasksHarness {
  doc: FakeDocument;
  view: TasksView;
  bar: FakeElement;
  asked: PanelHubRequest[];
  toasts: [string, string][];
  selected: { value: ChromeSessionSummary | null };
  set(over: Partial<ExtensionStateSnapshot>): void;
  /** Answers each request in turn: a reply waits until the test gives it. */
  reply(type: PanelHubRequest["type"], res: Record<string, unknown>): Promise<void>;
  /** A press ends: the window's pointerup, then a tick for what waited on it. */
  pointerUp(): Promise<void>;
  q(sel: string): FakeElement | null;
}

const GLOBALS = ["document", "window", "CSS", "requestAnimationFrame", "getComputedStyle", "setInterval", "clearInterval", "Element", "HTMLInputElement", "HTMLFormElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement"] as const;
const saved: Record<string, unknown> = {};

describe("the Tasks tab: the Track strip for a chat on no ticket, and a ticket's Draft / workspace bar", () => {
  let h: TasksHarness;
  beforeEach(() => {
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    h?.view.destroy();
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  });

  function mount(over: Partial<ExtensionStateSnapshot> = {}, selected: ChromeSessionSummary | null = chat): TasksHarness {
    const doc = new FakeDocument(PANE, {});
    const windowListeners = new Map<string, (() => void)[]>();
    Object.assign(globalThis, {
      document: doc,
      window: {
        matchMedia: () => ({ matches: true }),
        addEventListener: (type: string, fn: () => void) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
        removeEventListener: (type: string, fn: () => void) => windowListeners.set(type, (windowListeners.get(type) ?? []).filter((x) => x !== fn)),
      },
      CSS: { escape: (s: string) => s },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: class {},
      HTMLFormElement: FakeFormElement,
      requestAnimationFrame: (fn: () => void) => (fn(), 0),
      getComputedStyle: () => ({ rowGap: "6px" }),
      setInterval: () => 0,
      clearInterval: () => {},
    });
    let state = snapshot(over);
    const asked: PanelHubRequest[] = [];
    const waiting: { req: PanelHubRequest; resolve: (r: unknown) => void }[] = [];
    const toasts: [string, string][] = [];
    const sel = { value: selected };
    const q = (s: string) => doc.querySelector(s);
    let view: TasksView;
    const harness: TasksHarness = {
      doc,
      bar: q("[data-ticket-bar]")!,
      asked,
      toasts,
      selected: sel,
      q,
      set(next) {
        state = { ...state, ...next };
        view.render();
      },
      async reply(type, res) {
        const i = waiting.findIndex((w) => w.req.type === type);
        if (i < 0) throw new Error(`nothing asked of ${type}`);
        const [w] = waiting.splice(i, 1);
        w!.resolve({ type: `${type}_RESULT`, requestId: w!.req.requestId, ...res });
        await tick();
      },
      async pointerUp() {
        for (const fn of windowListeners.get("pointerup") ?? []) fn();
        await tick();
      },
      view: undefined as unknown as TasksView,
    };
    view = mountTasksView({
      client: {
        post: () => {},
        ask: (req) => new Promise((resolve) => (asked.push(req), waiting.push({ req, resolve }))) as never,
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
      selectedSession: () => sel.value,
      shown: () => true,
      showTab: () => view.render(),
      requestRender: () => view.render(),
      toast: (tone, text) => void toasts.push([tone, text]),
      shots: { hub: () => null, cache: new ThreadShotCache(), open: () => {} },
      ticketUrl: (slug) => `http://127.0.0.1:8558/t/${slug}`,
      openFile: () => {},
      locateInPanel: () => {},
      onViewModeChange: () => {},
      now: () => NOW,
    });
    harness.view = view;
    view.render();
    h = harness;
    return harness;
  }

  test("an unticketed chat on a tab of no workspace draws no buried Track strip (adopting lives in the Harness pill modal); a chat on a ticket draws its Draft / workspace bar", () => {
    const m = mount();
    expect(m.bar.hidden).toBe(true);
    expect(m.q("[data-chat-track-bar]")).toBeNull();

    m.selected.value = session({ kind: "shell", harness: "shell" });
    m.view.render();
    expect(m.bar.hidden).toBe(true);
    expect(m.q("[data-chat-track-bar]")).toBeNull();

    m.selected.value = session({ role: "orchestrator" });
    m.view.render();
    expect(m.q("[data-chat-track-bar]")).toBeNull();

    m.selected.value = chat;
    m.set({ connection: "disconnected" });
    expect(m.q("[data-chat-track-bar]")).toBeNull();

    // On a ticket (its board shows instead): no Track strip, and no bar once it has a live workspace.
    m.set({ connection: "connected", tickets: [{ slug: "app-1", title: "Weekly planner", status: "in_progress", project: "app" }], workspaces: [{ uid: "ws-1", ticketSlug: "app-1" } as ChromeWorkspaceEntry] });
    m.selected.value = planner;
    m.view.render();
    expect(m.q("[data-chat-track-bar]")).toBeNull();
    expect(m.asked).toEqual([]);
  });

  test("focusNewTicketTask hands focus to the new board's \"+ Add task\" and highlights the newly created task once the chat moves onto its backing draft (hiding ticket banner and loud Draft bar)", () => {
    const m = mount();
    const firstTask = {
      id: "tsk-first",
      ticketSlug: draft.slug,
      title: "Ship the styles",
      source: "human" as const,
      kind: "task" as const,
      status: "todo" as const,
      blockedReason: null,
      position: 0,
      sessionId: null,
      pageUrl: null,
      pageTitle: "",
      createdAt: NOW,
      updatedAt: NOW,
      resolvedAt: null,
      messages: [],
    };
    m.view.focusNewTicketTask(draft.slug, firstTask.id);
    m.selected.value = run9;
    m.set({ sessions: [run9, planner], tickets: [draft], tasks: [firstTask] });
    expect(m.q("[data-ws-banner]")?.hidden).toBe(true);
    expect(m.bar.hidden).toBe(true);
    expect(m.q("[data-turn-into-ticket]")).toBeNull();
    expect(m.q('[data-task-id="tsk-first"]')?.classList.contains("tb-highlight")).toBe(true);
    expect(m.doc.activeElement?.getAttribute("data-task-input")).toBe("add");
  });

  const onDraft = (over: Partial<ChromeTicketSummary> = {}, state: Partial<ExtensionStateSnapshot> = {}) =>
    mount({ sessions: [run9, planner], tickets: [{ ...draft, ...over }], ...state }, run9);

  test("an adopted backing draft hides both the Draft bar and ticket banner (Turn into ticket lives solely in Harness Configuration), then unlocks workspace controls once promoted", async () => {
    const m = onDraft({ project: "app" });
    // Backing draft does not fire needless TICKET_GET or show any Draft bar or toolbar button.
    expect(m.q("[data-ws-banner]")?.hidden).toBe(true);
    expect(m.bar.hidden).toBe(true);
    expect(m.q(".draft-pill")).toBeNull();
    expect(m.q("[data-turn-into-ticket]")).toBeNull();
    expect(m.q("[data-ticket-workspace-create]")).toBeNull();
    expect(m.asked).toEqual([]);

    // Once promoted (`draft: false`, e.g. from the Harness Configuration popover), the real ticket banner and Give it a workspace unlock!
    m.set({ tickets: [{ ...draft, project: "app", draft: false }] });
    expect(m.q("[data-ws-banner]")?.hidden).toBe(false);
    await m.reply("TICKET_GET", { ok: true, ticket: { slug: "chat-1", workspace: null } as unknown as ChromeTicketDetail });
    const ws = m.q("[data-ticket-workspace-create]")!;
    expect(ws.textContent).toBe("Give it a workspace");
    ws.focus();
    ws.click();
    expect(m.asked.at(-1)).toEqual({ type: "TICKET_WORKSPACE_CREATE", requestId: expect.any(String), slug: "chat-1" } as never);
    expect(m.q("[data-ticket-workspace-create]")?.textContent).toBe("Creating…");
    await m.reply("TICKET_WORKSPACE_CREATE", { ok: true, workspace: { branch: "chat-1" } });
    expect(m.toasts.at(-1)).toEqual(["info", "Created workspace chat-1."]);
    expect(m.q("[data-ticket-workspace-create]")).toBeNull();
  });

  test("a refused workspace says why and offers it again, his focus back on it; a promoted ticket in his project keeps Give it a workspace, and none with a live one", async () => {
    const m = onDraft({ project: "app", draft: false });
    // Until ticket.get says, no offer: a promoted ticket has no bar of its own.
    expect(m.q("[data-draft-bar]")).toBeNull();
    await m.reply("TICKET_GET", { ok: true, ticket: { workspace: null } as unknown as ChromeTicketDetail });
    expect(m.q("[data-draft-bar]")?.hasAttribute("data-draft")).toBe(false);
    expect(m.q(".draft-pill")).toBeNull();
    expect(m.q(".draft-where")?.textContent).toBe("No workspace yet · app");
    expect(m.q("[data-draft-promote]")).toBeNull();
    const make = m.q("[data-ticket-workspace-create]")!;
    make.focus();
    make.click();
    expect(m.doc.activeElement).toBe(m.doc.body);
    await m.reply("TICKET_WORKSPACE_CREATE", { ok: false, error: "app already has 3 workspaces (max_workspaces: 3)." });
    expect(m.toasts.at(-1)).toEqual(["error", "app already has 3 workspaces (max_workspaces: 3)."]);
    expect(m.doc.activeElement?.hasAttribute("data-ticket-workspace-create")).toBe(true);

    // One with a served workspace live: nothing to offer, so no bar.
    const served = onDraft({ project: "app", draft: false }, { workspaces: [{ uid: "ws-9", ticketSlug: "chat-1" } as ChromeWorkspaceEntry] });
    expect(served.q("[data-draft-bar]")).toBeNull();
    expect(served.bar.hidden).toBe(true);
    // One ticket.get says has a workspace: none either.
    const known = onDraft({ project: "app", draft: false });
    await known.reply("TICKET_GET", { ok: true, ticket: { workspace: { branch: "chat-1", slug: null, machine: null } } as unknown as ChromeTicketDetail });
    expect(known.q("[data-draft-bar]")).toBeNull();
  });

  test("a press under way in the bar holds a redraw until it ends, so its click lands on the control it was on", async () => {
    const m = onDraft({ project: "app", draft: false });
    await m.reply("TICKET_GET", { ok: true, ticket: { workspace: null } as unknown as ChromeTicketDetail });
    const pressed = m.q("[data-ticket-workspace-create]")!;
    emit(m.bar, "pointerdown", pressed);
    m.set({ connection: "disconnected" });
    expect(m.q("[data-ticket-workspace-create]")).toBe(pressed);
    expect(pressed.disabled).toBe(false);
    await m.pointerUp();
    expect(m.q("[data-ticket-workspace-create]")).not.toBe(pressed);
    expect(m.q("[data-ticket-workspace-create]")?.disabled).toBe(true);
  });
});

// ── The Sea's ticket view: the same bar ─────────────────────────────────────

describe("the Sea's ticket view draws the ticket's bar and acts on it", () => {
  const bar = (over: Partial<TicketBarModel> = {}): TicketBarModel => ({ slug: "chat-1", draft: true, project: "chat", projects: ["app"], hasWorkspace: null, connected: true, ui: IDLE_BAR, ...over });

  test("pure: when there is a bar, what it says, and its escaping", () => {
    expect(ticketBarShown(bar())).toBe(true);
    expect(ticketBarShown(bar({ draft: false }))).toBe(false);
    expect(offersWorkspace(bar({ project: "app", hasWorkspace: false }))).toBe(true);
    expect(offersWorkspace(bar({ project: "app", hasWorkspace: null }))).toBe(false);
    expect(offersWorkspace(bar({ project: "app", hasWorkspace: true }))).toBe(false);
    expect(offersWorkspace(bar({ project: "chat", hasWorkspace: false }))).toBe(false);
    expect(ticketBarShown(bar({ draft: false, project: "app", hasWorkspace: false }))).toBe(true);
    expect(ticketBarHtml(bar({ draft: false }))).toBe("");
    const hostile = ticketBarHtml(bar({ slug: 'x"><img src=y>', project: "<p>" }));
    expect(hostile).not.toContain("<img");
    expect(hostile).not.toContain("<p>");
    expect(ticketBarHtml(bar({ connected: false }))).toMatch(/data-draft-promote title="[^"]*" disabled>/);
    const picking = ticketBarHtml(bar({ projects: ["app", "cuddy"], ui: { picking: true, pick: "cuddy", busy: null } }));
    expect(picking).toContain('<option value="cuddy" selected>cuddy</option>');
    expect(picking).not.toContain("data-draft-promote ");
  });

  test("ticketViewHtml: the bar under the head", () => {
    const m = {
      slug: "chat-1",
      summary: draft,
      detail: null,
      session: null,
      bar: bar(),
      mine: [],
      pending: [],
      plan: [],
      recipients: new Map(),
      ui: { descOpen: true, planOpen: false, unblockOpen: null, sending: null, drafts: new Map() },
      timeline: null,
      connected: true,
      now: NOW,
    } satisfies TicketViewModel;
    const out = ticketViewHtml(m);
    expect(out.indexOf("data-draft-bar")).toBeGreaterThan(out.indexOf("</header>"));
    expect(out.indexOf("data-draft-bar")).toBeLessThan(out.indexOf("Loading the ticket"));
    expect(ticketViewHtml({ ...m, bar: null })).not.toContain("data-draft-bar");
  });

  describe("mounted", () => {
    let nav: SeaNav | null = null;
    const savedSea: Record<string, unknown> = {};
    const SEA_GLOBALS = ["document", "window", "Element", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement", "HTMLInputElement", "HTMLFormElement"] as const;
    beforeEach(() => {
      for (const k of SEA_GLOBALS) savedSea[k] = (globalThis as Record<string, unknown>)[k];
    });
    afterEach(() => {
      nav?.destroy();
      for (const k of SEA_GLOBALS) (globalThis as Record<string, unknown>)[k] = savedSea[k];
    });

    test("Promote's picker, Escape and Promote in it, then Give it a workspace: the ticket read again after each", async () => {
      const doc = new FakeDocument(`<div data-sea-root></div>`, {});
      Object.assign(globalThis, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        Element: FakeElement,
        HTMLTextAreaElement: class {},
        HTMLSelectElement: class {},
        HTMLDetailsElement: class {},
        HTMLInputElement: class {},
        HTMLFormElement: class {},
      });
      const root = doc.querySelector("[data-sea-root]")!;
      const asked: { req: PanelHubRequest; resolve: (r: unknown) => void }[] = [];
      const toasts: [string, string][] = [];
      nav = mountSeaNav(root as never, {
        ask: (req) => new Promise((resolve) => asked.push({ req, resolve })) as never,
        attach: () => {},
        mapProject: () => {},
        focusTabs: () => {},
        groupTabs: () => {},
        showTab: () => {},
        toast: (tone, text) => void toasts.push([tone, text]),
        now: () => NOW,
      });
      let ctx: SeaNavContext = {
        connected: true,
        attachedKey: null,
        attachable: new Set(),
        mapping: new Set(),
        openTabs: { matched: [], bySession: new Map(), byProject: new Map(), deck: [] },
        projects: ["app"],
        sessions: [run9],
        tickets: [draft],
        tasks: [],
        annotations: [],
        loops: {},
      };
      nav.render(null, ctx);
      nav.open({ view: "ticket", slug: "chat-1" });
      const answer = async (type: string, res: Record<string, unknown>) => {
        const i = asked.findIndex((a) => a.req.type === type);
        const [a] = asked.splice(i, 1);
        a!.resolve({ type: `${type}_RESULT`, requestId: a!.req.requestId, ...res });
        await tick();
      };
      const detail = (over: Partial<ChromeTicketDetail> = {}) => ({
        ok: true,
        ticket: { slug: "chat-1", title: draft.title, status: "in_progress", project: "chat", draft: true, deliverable: "change", isEpic: false, description: "", requirements: "", technicalDetails: "", story: "", blockedReason: null, externalRef: null, filedBy: "you", createdAt: NOW, updatedAt: NOW, waitsOn: [], holdsUp: [], workspace: null, sessionKey: "run:9", loop: { ticketSlug: "chat-1", nodes: [] }, tasks: [], annotations: [], ...over },
      });
      await answer("TICKET_GET", detail());
      const q = (s: string) => doc.querySelector(s);
      expect(q("[data-draft-bar]")?.getAttribute("data-slug")).toBe("chat-1");
      expect(q(".draft-where")?.textContent).toBe("Unassigned draft · hidden from backlog");

      q("[data-draft-promote]")!.click();
      const select = q("[data-draft-promote-project]")!;
      expect(doc.activeElement).toBe(select);
      emit(root, "keydown", select, { key: "Escape" });
      expect(q("[data-draft-promote-picker]")).toBeNull();
      expect(doc.activeElement?.hasAttribute("data-draft-promote")).toBe(true);
      q("[data-draft-promote]")!.click();
      emit(root, "change", q("[data-draft-promote-project]")!);
      q("[data-draft-promote-confirm]")!.click();
      expect(asked.map((a) => a.req)).toEqual([{ type: "TICKET_PROMOTE", requestId: expect.any(String), slug: "chat-1", project: "app" }] as never);
      await answer("TICKET_PROMOTE", { ok: true, ticket: { ...draft, project: "app", draft: false } });
      expect(toasts).toEqual([["info", "Promoted chat-1 to app."]]);
      // Promoted: the ticket is read again, and so is it when the push of its summary lands; the bar moves on with it.
      expect(asked.map((a) => a.req.type)).toEqual(["TICKET_GET"]);
      ctx = { ...ctx, tickets: [{ ...draft, project: "app", draft: false }] };
      nav.render(null, ctx);
      expect(q(".draft-pill")).toBeNull();
      while (asked.some((a) => a.req.type === "TICKET_GET")) await answer("TICKET_GET", detail({ project: "app", draft: false }));
      expect(q(".draft-where")?.textContent).toBe("No workspace yet · app");

      q("[data-ticket-workspace-create]")!.click();
      expect(asked.map((a) => a.req)).toEqual([{ type: "TICKET_WORKSPACE_CREATE", requestId: expect.any(String), slug: "chat-1" }] as never);
      expect(q("[data-ticket-workspace-create]")?.textContent).toBe("Creating…");
      await answer("TICKET_WORKSPACE_CREATE", { ok: true, workspace: { branch: "chat-1" } });
      expect(toasts.at(-1)).toEqual(["info", "Created workspace chat-1."]);
      expect(q("[data-draft-bar]")).toBeNull();
      expect(asked.map((a) => a.req.type)).toEqual(["TICKET_GET"]);
      // Workspace later removed: an authoritative TICKET_GET returning workspace: null reconciles the optimistic cache and restores the button.
      await answer("TICKET_GET", detail({ project: "app", draft: false, workspace: null }));
      expect(q("[data-ticket-workspace-create]")).not.toBeNull();
    });
  });
});

describe("focus-keeper value preservation and cold-reconnect sessionKeyMoves", () => {
  test("createFocusKeeper preserves attribute values so [data-backend-select=\"tmux\"] restores focus to tmux rather than hc", () => {
    const html = '<div id="root"><button data-backend-select="hc">Herdr Core</button><button data-backend-select="tmux">tmux</button></div>';
    const doc = new FakeDocument(html, {});
    const prevDoc = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = doc;
    try {
      const root = doc.querySelector("#root")!;
      const keeper = createFocusKeeper(["data-backend-select"]);
      doc.querySelector('[data-backend-select="tmux"]')!.focus();
      keeper.note(root as never);
      expect(keeper.intent()).toBe('[data-backend-select="tmux"]');
      // Redraw disabled (saving): focus drops to body, intent stays preserved.
      root.innerHTML = '<button data-backend-select="hc" disabled>Herdr Core</button><button data-backend-select="tmux" disabled>tmux</button>';
      doc.activeElement = doc.body;
      keeper.restore(root as never, true);
      expect(keeper.intent()).toBe('[data-backend-select="tmux"]');
      // Redraw enabled after save: focus lands back on tmux, not hc.
      root.innerHTML = '<button data-backend-select="hc">Herdr Core</button><button data-backend-select="tmux" aria-pressed="true">tmux</button>';
      keeper.restore(root as never, false);
      expect(doc.activeElement?.getAttribute("data-backend-select")).toBe("tmux");
      expect(keeper.intent()).toBeNull();
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
  });

  test("sessionKeyMoves recovers saved terminal-addressed keys even on a cold reconnect (empty prev)", () => {
    const next = [{ key: "run:42", backend: "hc" as const, terminalAddress: "t5" }];
    const moves = sessionKeyMoves([], next, ["hc:t5", "hc:t9", "run:42"]);
    expect([...moves.entries()]).toEqual([["hc:t5", "run:42"]]);
  });
});

// ── The terminal backend switch ─────────────────────────────────────────────

describe("the terminal backend new runs start in: Herdr Core or tmux", () => {
  const info = (over: Partial<ChromeTerminalBackendInfo> = {}): ChromeTerminalBackendInfo => ({
    id: "hc",
    label: "Herdr Core",
    version: "0.9.1",
    capabilities: { status: true, machines: true, events: true, attach: true, manageHosts: true, daemonControl: true },
    daemon: null,
    machines: [],
    availableBackends: ["hc", "tmux"],
    ...over,
  });
  const tmux = info({ id: "tmux", label: "tmux", version: null, capabilities: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false } });

  test("pure: a segmented switch with the chosen one pressed, held while a choice saves; none to switch with one choice or an older hub", () => {
    const hc = backendSwitchHtml(info(), null, true)!.text;
    expect(hc).toContain('data-backend-select="hc" aria-pressed="true">Herdr Core</button>');
    expect(hc).toContain('data-backend-select="tmux" aria-pressed="false">tmux</button>');
    expect(hc).not.toContain("disabled");
    const saving = backendSwitchHtml(info(), "tmux", true)!.text;
    expect(saving).toContain('aria-busy="true"');
    expect(saving.match(/ disabled/g)?.length).toBe(2);
    expect(saving).toContain('class="backend-seg is-saving" data-backend-select="tmux"');
    expect(backendSwitchHtml(info(), null, false)!.text.match(/ disabled/g)?.length).toBe(2);
    expect(backendSwitchHtml(tmux, null, true)!.text).toContain('data-backend-select="tmux" aria-pressed="true"');
    expect(backendSwitchHtml(info({ availableBackends: undefined }), null, true)).toBeNull();
    expect(backendSwitchHtml(info({ availableBackends: ["hc"] }), null, true)).toBeNull();
    expect(backendSwitchHtml(null, null, true)).toBeNull();
    expect(backendChoices(info())).toEqual(["hc", "tmux"]);
    expect(backendNote(info())).toBeNull();
    expect(backendNote(tmux)).toBe("New runs start in tmux; live terminal attach in the browser and remote machines need Herdr Core.");
  });

  test("pure: a press asks for the other backend only: never the one chosen, a held one, or one not offered", () => {
    const doc = new FakeDocument(backendSwitchHtml(info(), null, true)!.text, {});
    expect(pressedBackend(doc.querySelector('[data-backend-select="tmux"]') as never, info())).toBe("tmux");
    expect(pressedBackend(doc.querySelector('[data-backend-select="hc"]') as never, info())).toBeNull();
    expect(pressedBackend(doc.querySelector('[data-backend-select="tmux"]') as never, info({ availableBackends: ["hc"] }))).toBeNull();
    const held = new FakeDocument(backendSwitchHtml(info(), "tmux", true)!.text, {});
    expect(pressedBackend(held.querySelector('[data-backend-select="tmux"]') as never, info())).toBeNull();
    expect(pressedBackend(null, info())).toBeNull();
  });

  test("the full tab's Settings: the switch beside the backend, tmux's note by the capability chips, and the footer saying the switch is here", () => {
    const state = (tb: ChromeTerminalBackendInfo | null) =>
      ({
        connection: "connected",
        connectionError: null,
        settings: { host: "127.0.0.1", port: 8558, token: "tok" },
        clientVersion: "0.2.0",
        clientBuildId: "abcdef1",
        serverBuildId: "abcdef1",
        updateAvailable: false,
        sidePanelMode: "per-tab",
        terminalBackend: tb,
      }) as ExtensionStateSnapshot;
    const hc = settingsViewHtml(state(info()), "id");
    expect(hc).toContain("<dt>New runs in</dt>");
    expect(hc).toContain('data-backend-select="hc" aria-pressed="true"');
    expect(hc).not.toContain("data-backend-note");
    expect(hc).toContain("The terminal backend for new runs can be switched right here too.");
    expect(hc).toContain("hub connection, its token, site access");
    const onTmux = settingsViewHtml(state(tmux), "id");
    expect(onTmux).toContain('data-backend-select="tmux" aria-pressed="true"');
    expect(onTmux).toMatch(/data-cap="attach" data-supported="false">Live attach<\/span>/);
    expect(onTmux).toMatch(/Daemon control<\/span><span class="backend-note" data-backend-note>New runs start in tmux;[^<]*<\/span><\/dd>/);
    expect(settingsViewHtml(state(tmux), "id", "hc")).toContain('class="backend-seg is-saving" data-backend-select="hc"');
    expect(settingsViewHtml(state(info({ availableBackends: undefined })), "id")).not.toContain("data-backend-select");
  });
});
