/**
 * The extension's UI for proposal-mode orchestration:
 *
 * - Shared pure lineage helpers (`extension/src/lineage-badge.ts`):
 *   `lineageBadgesHtml` (orchestrator live & gone, agent parent slug, human
 *   omitted, XSS escaping, compact mode) and `isTicketStartable` matching
 *   backend `startable()` + `!draft` + `!hasLiveRun`.
 * - Side Panel Session Context Picker search (`extension/src/session-format.ts`):
 *   `sessionSearchHaystack` & `groupAndFilterSessions` match `lineageLabel`
 *   and `"orchestrator gone"`.
 * - Full-Tab Sea / Fleet (`extension/src/sea-view.ts`):
 *   lineage chips + `orchestrator gone` on `Live now` and `Harbor` cards, and
 *   `N proposed` pill on `Projects` cards (`agentInboxCount`).
 * - Project Ticket List & Ticket Detail (`extension/src/sea-nav.ts`,
 *   `extension/src/sea-actions.ts`):
 *   lineage chips, inbox `filedReason` snippet, one-click `Start` (no row
 *   navigation, busy state, keyboard focus preservation via `createFocusKeeper`,
 *   no `tabId` hijacking, error handling), Ticket Detail `Proposed:` note,
 *   `Restart orchestrator` (`ORCHESTRATOR_START` with `preserveSelection`), and
 *   live `orchestratorGone` push refresh.
 * - MV3 background worker (`extension/src/background.ts`):
 *   `TICKET_START` -> `ticket.start` wire, `ticket.start.result` session merge
 *   + terminal dedup + `knownRunTerminals` + `STATE_SNAPSHOT` before result,
 *   no unsolicited `selectedSessionKey` / tab hijack, disconnect cleanup, and
 *   `ORCHESTRATOR_START` with `preserveSelection: true`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "path";
import type {
  ChromeSeaProject,
  ChromeSeaSession,
  ChromeSeaSnapshot,
  ChromeSessionSummary,
  ChromeTicketDetail,
  ChromeTicketList,
  ChromeTicketRow,
} from "../src/core/chrome-protocol";
import type { LoopSnapshot } from "../src/core/loop-schema";
import { isTicketStartable, lineageBadgesHtml } from "../extension/src/lineage-badge";
import type { ExtensionStateSnapshot, PanelHubRequest, PanelToBgMessage } from "../extension/src/messages";
import { createSeaActions } from "../extension/src/sea-actions";
import {
  mountSeaNav,
  projectViewHtml,
  ticketViewHtml,
  type ProjectViewModel,
  type SeaNav,
  type SeaNavContext,
  type SeaNavDeps,
  type TicketViewModel,
} from "../extension/src/sea-nav";
import { seaViewHtml, type SeaViewContext } from "../extension/src/sea-view";
import { groupAndFilterSessions, sessionSearchHaystack } from "../extension/src/session-format";
import type { OpenTabIndex } from "../extension/src/tab-focus";
import { FakeDocument, FakeElement } from "./fake-dom";

const ROOT = resolve(import.meta.dir, "..");
const NOW = 1_800_000_000_000;
const tick = () => new Promise((r) => setTimeout(r, 0));
const noTabs: OpenTabIndex = { matched: [], bySession: new Map(), byProject: new Map(), deck: [] };

const session = (over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary => ({
  key: "run:42",
  target: "t7",
  backend: "hc",
  kind: "agent",
  isHome: true,
  terminalAddress: "t7",
  hcAddress: "t7",
  name: "Add dark mode toggle",
  project: "app",
  harness: "claude",
  machine: "dev-server",
  folder: "/workspaces/app/app-2",
  ticketSlug: "app-2",
  ticketTitle: "Add dark mode toggle",
  status: "working",
  blockedKind: null,
  message: "Implementing toggle",
  controllable: true,
  reachable: true,
  harnessStatus: "workspace",
  ...over,
});

const seaSession = (over: Partial<ChromeSeaSession> = {}): ChromeSeaSession => ({
  key: "run:42",
  target: "t7",
  name: "Add dark mode toggle",
  project: "app",
  harness: "claude",
  letter: "C",
  machine: "dev-server",
  machineIconKind: "home",
  machineTitle: "dev-server (home machine)",
  isHome: true,
  status: "sailing",
  attention: false,
  role: null,
  ticketSlug: "app-2",
  ticketTitle: "Add dark mode toggle",
  turns: 2,
  ageLabel: "1m",
  message: "Implementing toggle",
  outOfReach: false,
  canMapProject: false,
  ...over,
});

const seaProject = (over: Partial<ChromeSeaProject> = {}): ChromeSeaProject => ({
  key: "project:app",
  slug: "app",
  name: "app",
  chartHref: "/chart?project=app",
  counts: { todo: 2, ready: 1, inProgress: 1, inReview: 0, blocked: 0, doneToday: 0 },
  activeTickets: [{ slug: "app-1", title: "Weekly planner", status: "in_progress", waiting: 0 }],
  activeBoats: [],
  threadCount: 0,
  readyThreadCount: 0,
  ...over,
});

const seaSnapshot = (over: Partial<ChromeSeaSnapshot> = {}): ChromeSeaSnapshot => ({
  at: NOW,
  summary: { waiting: 0, sailing: 1, anchored: 1, shippedToday: 0 },
  liveNow: [seaSession()],
  projects: [seaProject()],
  harbor: [],
  availableProjects: ["app"],
  ...over,
});

const seaViewCtx = (over: Partial<SeaViewContext> = {}): SeaViewContext => ({
  connected: true,
  attachedKey: null,
  attachable: new Set(["run:42"]),
  mapping: new Set(),
  openTabs: noTabs,
  liveOpen: true,
  harborOpen: true,
  ...over,
});

const ticketRow = (slug: string, status: ChromeTicketRow["status"], over: Partial<ChromeTicketRow> = {}): ChromeTicketRow => ({
  slug,
  title: `Ticket ${slug}`,
  status,
  project: "app",
  updatedAt: NOW - 60_000,
  threadCount: 0,
  ...over,
});

const emptyLoop = (ticketSlug: string): LoopSnapshot => ({
  ticketSlug,
  templateId: "change",
  revision: 0,
  updatedAt: NOW,
  nodes: [{ id: "read", label: "Read", state: "pending", optional: false, skippedReason: null, enteredAt: null, completedAt: null, edges: [] }],
});

const ticketDetail = (over: Partial<ChromeTicketDetail> = {}): ChromeTicketDetail => ({
  slug: "app-2",
  title: "Add dark mode toggle",
  status: "inbox",
  project: "app",
  deliverable: "change",
  isEpic: false,
  description: "Add a theme toggle in settings.",
  requirements: "- Persist preference",
  technicalDetails: "",
  story: "",
  blockedReason: null,
  externalRef: null,
  filedBy: "agent",
  filedByKind: "orchestrator",
  filedByLabel: "app Orchestrator",
  filedByProject: "app",
  filedByTicketSlug: null,
  filedByOrchestratorLive: true,
  orchestratorGone: false,
  filedReason: "Requested by user during planning review",
  createdAt: NOW - 120_000,
  updatedAt: NOW - 60_000,
  waitsOn: [],
  holdsUp: [],
  workspace: null,
  sessionKey: null,
  loop: emptyLoop("app-2"),
  tasks: [],
  annotations: [],
  ...over,
});

// ── 1. Shared pure lineage helper ───────────────────────────────────────────

describe("lineage-badge: lineageBadgesHtml and isTicketStartable", () => {
  test("lineageBadgesHtml renders orchestrator live, orchestrator gone, agent parent slug, compact mode, escaping, and empty for human", () => {
    const liveOrch = lineageBadgesHtml({ kind: "orchestrator", label: "app Orchestrator", orchestratorGone: false }).text;
    expect(liveOrch).toBe('<span class="lineage-chip" data-lineage-kind="orchestrator" title="Filed by app Orchestrator">↳ app Orchestrator</span>');
    expect(liveOrch).not.toContain("orchestrator gone");

    const goneOrch = lineageBadgesHtml({ kind: "orchestrator", label: "app Orchestrator", orchestratorGone: true }).text;
    expect(goneOrch).toContain('data-lineage-kind="orchestrator"');
    expect(goneOrch).toContain("↳ app Orchestrator");
    expect(goneOrch).toContain('<span class="orch-gone-badge" data-orchestrator-gone title="The orchestrator that filed this ticket is no longer running">orchestrator gone</span>');

    const agent = lineageBadgesHtml({ kind: "agent", label: "app-1", orchestratorGone: false }).text;
    expect(agent).toBe('<span class="lineage-chip" data-lineage-kind="agent" title="Filed by app-1">↳ app-1</span>');

    const compact = lineageBadgesHtml({ kind: "orchestrator", label: "payroll-api Orchestrator", orchestratorGone: true, compact: true }).text;
    expect(compact).toContain('class="lineage-chip is-compact"');
    expect(compact).toContain('class="orch-gone-badge is-compact"');

    // Escapes untrusted label text (zero XSS).
    const xss = lineageBadgesHtml({ kind: "orchestrator", label: '<img onerror="alert(1)">' }).text;
    expect(xss).not.toContain("<img");
    expect(xss).toContain("&lt;img onerror=&quot;alert(1)&quot;&gt;");

    // Human-filed or blank label without orchestratorGone renders empty.
    expect(lineageBadgesHtml({ kind: "you", label: "anything" }).text).toBe("");
    expect(lineageBadgesHtml({ kind: "orchestrator", label: "   ", orchestratorGone: false }).text).toBe("");
    expect(lineageBadgesHtml({ kind: null, label: null, orchestratorGone: false }).text).toBe("");
    expect(lineageBadgesHtml({}).text).toBe("");
  });

  test("isTicketStartable mirrors backend startable() + !draft + !blocked + !hasLiveRun", () => {
    expect(isTicketStartable({ status: "inbox" }, false)).toBe(true);
    expect(isTicketStartable({ status: "refined" }, false)).toBe(true);
    expect(isTicketStartable({ status: "in_progress" }, false)).toBe(true);
    expect(isTicketStartable({ status: "in_review" }, false)).toBe(true);

    // Non-startable statuses, flags, and unregistered projects.
    expect(isTicketStartable({ status: "blocked" }, false)).toBe(false);
    expect(isTicketStartable({ status: "done" }, false)).toBe(false);
    expect(isTicketStartable({ status: "archived" }, false)).toBe(false);
    expect(isTicketStartable({ status: "inbox", draft: true }, false)).toBe(false);
    expect(isTicketStartable({ status: "inbox", blocked: true }, false)).toBe(false);
    expect(isTicketStartable({ status: "inbox" }, true)).toBe(false);
    expect(isTicketStartable({ status: "refined" }, true)).toBe(false);
    expect(isTicketStartable({ status: "in_progress" }, true)).toBe(false);
    expect(isTicketStartable({ status: "unknown" }, false)).toBe(false);
    expect(isTicketStartable({ status: "inbox" }, false, false)).toBe(false);
    expect(isTicketStartable({ status: "refined" }, false, false)).toBe(false);
    expect(isTicketStartable({ status: "in_progress" }, false, false)).toBe(false);
    expect(isTicketStartable({ status: "inbox" }, false, true)).toBe(true);
  });
});

// ── 2. Side Panel session picker search ─────────────────────────────────────

describe("session-format: lineage search matching", () => {
  test("sessionSearchHaystack and groupAndFilterSessions match lineageLabel and orchestrator gone", () => {
    const liveChild = session({
      key: "run:42",
      name: "Dark mode",
      ticketSlug: "app-2",
      lineageKind: "orchestrator",
      lineageLabel: "payroll-api Orchestrator",
      orchestratorGone: false,
    });
    const goneChild = session({
      key: "run:43",
      name: "Audit logs",
      ticketSlug: "app-3",
      lineageKind: "orchestrator",
      lineageLabel: "billing Orchestrator",
      orchestratorGone: true,
    });
    const agentChild = session({
      key: "run:44",
      name: "Followup fix",
      ticketSlug: "app-4",
      lineageKind: "agent",
      lineageLabel: "app-1",
      orchestratorGone: false,
    });
    const humanSess = session({
      key: "run:45",
      name: "Manual task",
      ticketSlug: "app-5",
    });

    expect(sessionSearchHaystack(liveChild)).toContain("payroll-api orchestrator");
    expect(sessionSearchHaystack(liveChild)).not.toContain("orchestrator gone");
    expect(sessionSearchHaystack(goneChild)).toContain("billing orchestrator");
    expect(sessionSearchHaystack(goneChild)).toContain("orchestrator gone");
    expect(sessionSearchHaystack(agentChild)).toContain("app-1");

    const all = [liveChild, goneChild, agentChild, humanSess];
    const matchPayroll = groupAndFilterSessions(all, "payroll-api orchestrator").flatMap((g) => g.items);
    expect(matchPayroll.map((s) => s.key)).toEqual(["run:42"]);

    const matchGone = groupAndFilterSessions(all, "gone").flatMap((g) => g.items);
    expect(matchGone.map((s) => s.key)).toEqual(["run:43"]);

    const matchParentSlug = groupAndFilterSessions(all, "app-1").flatMap((g) => g.items);
    expect(matchParentSlug.map((s) => s.key)).toEqual(["run:44"]);
  });
});

// ── 3. Full-Tab Sea / Fleet (sea-view.ts) ───────────────────────────────────

describe("sea-view: lineage chips, orchestrator gone, and N proposed badge", () => {
  test("renders lineage chips and orchestrator gone on Live now and Harbor cards", () => {
    const live = seaSession({
      key: "run:42",
      lineageKind: "orchestrator",
      lineageLabel: "app Orchestrator",
      orchestratorGone: true,
    });
    const harbor = seaSession({
      key: "run:43",
      target: "t8",
      name: "Child follow-up",
      status: "anchored",
      lineageKind: "agent",
      lineageLabel: "app-1",
      orchestratorGone: false,
    });
    const out = seaViewHtml(seaSnapshot({ liveNow: [live], harbor: [harbor] }), seaViewCtx());
    expect(out).toMatch(/data-sv-key="run:42".*<span class="lineage-chip" data-lineage-kind="orchestrator" title="Filed by app Orchestrator">↳ app Orchestrator<\/span><span class="orch-gone-badge" data-orchestrator-gone/s);
    expect(out).toMatch(/data-sv-key="run:43".*<span class="lineage-chip" data-lineage-kind="agent" title="Filed by app-1">↳ app-1<\/span>/s);
  });

  test("renders N proposed pill on Projects cards only when agentInboxCount > 0", () => {
    const withProposals = seaViewHtml(
      seaSnapshot({
        projects: [
          seaProject({ name: "app", key: "project:app", agentInboxCount: 3 }),
          seaProject({ name: "docs", key: "project:docs", slug: "docs", agentInboxCount: 0 }),
          seaProject({ name: "ops", key: "project:ops", slug: "ops" }),
        ],
      }),
      seaViewCtx(),
    );
    expect(withProposals).toContain('<span class="sv-proposed-pill" data-project-proposed title="Agent-proposed tickets waiting in Inbox">3 proposed</span>');
    expect(withProposals.match(/data-project-proposed/g)?.length).toBe(1);
  });
});

// ── 4. Sea Navigation: Project Ticket List & Ticket Detail ──────────────────

describe("sea-nav pure markup: Project Ticket List & Ticket Detail", () => {
  test("projectViewHtml shows lineage, inbox-only filedReason, and Start only on startable rows without live runs", () => {
    const model: ProjectViewModel = {
      project: "app",
      filter: "open",
      counts: { open: 6, blocked: 1, doing: 2, review: 1, queued: 2, doneToday: 1 },
      connected: true,
      liveSlugs: new Set(["app-3"]),
      startingSlugs: new Set(["app-2"]),
      list: {
        state: "ok",
        total: 7,
        nextCursor: null,
        more: "idle",
        rows: [
          ticketRow("app-1", "inbox", {
            filedBy: "agent",
            filedByKind: "orchestrator",
            filedByLabel: "app Orchestrator",
            orchestratorGone: true,
            filedReason: "Detected failing health check <prod>",
          }),
          ticketRow("app-2", "refined", {
            filedBy: "agent",
            filedByKind: "agent",
            filedByLabel: "app-0",
            filedReason: "Should not display on refined row",
          }),
          ticketRow("app-3", "in_progress"),
          ticketRow("app-4", "in_progress"),
          ticketRow("app-5", "blocked"),
          ticketRow("app-6", "done"),
          ticketRow("app-7", "archived"),
        ],
      },
    };
    const out = projectViewHtml(model);
    // app-1: inbox orchestrator-filed + gone + reason snippet + enabled Start
    expect(out).toContain('data-lineage-kind="orchestrator" title="Filed by app Orchestrator">↳ app Orchestrator</span>');
    expect(out).toContain("data-orchestrator-gone");
    expect(out).toContain('<span class="pd-row-reason" data-ticket-reason title="Detected failing health check &lt;prod&gt;">Detected failing health check &lt;prod&gt;</span>');
    expect(out).toMatch(/data-ticket-start="app-1" title="[^"]+">Start<\/button>/);
    // app-2: refined agent-filed, NO inbox reason snippet, Starting… disabled
    expect(out).toContain('data-lineage-kind="agent" title="Filed by app-0">↳ app-0</span>');
    expect(out).not.toContain("Should not display on refined row");
    expect(out).toMatch(/data-ticket-start="app-2" disabled title="[^"]+">Starting…<\/button>/);
    // app-3: live run -> NO Start button
    expect(out).not.toContain('data-ticket-start="app-3"');
    // app-4: in_progress without live run -> Start offered
    expect(out).toContain('data-ticket-start="app-4"');
    // blocked, done, archived -> NO Start button
    expect(out).not.toContain('data-ticket-start="app-5"');
    expect(out).not.toContain('data-ticket-start="app-6"');
    expect(out).not.toContain('data-ticket-start="app-7"');
  });

  test("ticketViewHtml renders lineage, Proposed reason, Restart orchestrator when gone, and Start when startable with no live run", () => {
    const baseModel = (over: Partial<TicketViewModel> = {}): TicketViewModel => ({
      slug: "app-2",
      summary: null,
      detail: { state: "ok", ticket: ticketDetail({ orchestratorGone: true }) },
      session: null,
      bar: null,
      mine: [],
      pending: [],
      plan: [],
      recipients: new Map(),
      ui: { descOpen: true, planOpen: false, unblockOpen: null, sending: null, drafts: new Map() },
      timeline: null,
      connected: true,
      now: NOW,
      ...over,
    });

    const out = ticketViewHtml(baseModel());
    expect(out).toContain('data-lineage-kind="orchestrator" title="Filed by app Orchestrator">↳ app Orchestrator</span>');
    expect(out).toContain("data-orchestrator-gone");
    expect(out).toContain('data-orch-restart="app"');
    expect(out).toContain(">Restart orchestrator</button>");
    expect(out).toContain('<p class="td-filed-reason" data-filed-reason><span class="td-filed-reason-label">Proposed:</span> Requested by user during planning review</p>');
    expect(out).toContain('data-ticket-start="app-2"');
    expect(out).toContain(">Start</button>");

    // Busy states disable buttons with Starting…
    const busy = ticketViewHtml(baseModel({ starting: true, restartingOrch: true }));
    expect(busy).toMatch(/data-ticket-start="app-2" disabled[^>]*>Starting…<\/button>/);
    expect(busy).toMatch(/data-orch-restart="app" disabled[^>]*>Starting…<\/button>/);

    // Live orchestrator hides Restart orchestrator & gone badge; live session replaces Start with Attach terminal.
    const live = ticketViewHtml(
      baseModel({
        detail: { state: "ok", ticket: ticketDetail({ orchestratorGone: false, status: "in_progress" }) },
        session: { key: "run:42", label: "Add dark mode toggle", attachable: true, attached: false },
      }),
    );
    expect(live).not.toContain("data-orchestrator-gone");
    expect(live).not.toContain("data-orch-restart");
    expect(live).not.toContain("data-ticket-start");
    expect(live).toContain('data-sv-attach="run:42"');

    // Draft / blocked / done tickets do NOT show Start; human-filed tickets do NOT show Proposed reason or lineage.
    const humanDone = ticketViewHtml(
      baseModel({
        detail: {
          state: "ok",
          ticket: ticketDetail({
            status: "done",
            filedBy: "you",
            filedByKind: "you",
            filedByLabel: null,
            filedByProject: null,
            orchestratorGone: false,
            filedReason: "should stay hidden for you",
          }),
        },
      }),
    );
    expect(humanDone).not.toContain("data-ticket-start");
    expect(humanDone).not.toContain("data-lineage-kind");
    expect(humanDone).not.toContain("data-filed-reason");

    const draftModel = ticketViewHtml(
      baseModel({
        detail: { state: "ok", ticket: ticketDetail({ status: "in_progress", draft: true, orchestratorGone: false }) },
      }),
    );
    expect(draftModel).not.toContain("data-ticket-start");

    // Unregistered project hides Start on both Project Ticket List and Ticket Detail.
    const unregTicket = ticketViewHtml(baseModel({ projectRegistered: false }));
    expect(unregTicket).not.toContain("data-ticket-start");

    // Live-pushed summary takes precedence over stale detail for draft and orchestratorGone.
    const summaryPromotedAndGone = ticketViewHtml(
      baseModel({
        detail: { state: "ok", ticket: ticketDetail({ status: "inbox", draft: true, orchestratorGone: false, filedByOrchestratorLive: true }) },
        summary: {
          slug: "app-2",
          title: "Add dark mode toggle",
          status: "inbox",
          project: "app",
          // Promoted: hub omits `draft` (not true) and flips orchestratorGone: true.
          filedBy: "agent",
          filedByKind: "orchestrator",
          filedByLabel: "app Orchestrator",
          filedByProject: "app",
          filedByOrchestratorLive: false,
          orchestratorGone: true,
        },
      }),
    );
    expect(summaryPromotedAndGone).toContain('data-ticket-start="app-2"');
    expect(summaryPromotedAndGone).toContain("data-orchestrator-gone");
    expect(summaryPromotedAndGone).toContain('data-orch-restart="app"');

    const summaryDraftAndLive = ticketViewHtml(
      baseModel({
        detail: { state: "ok", ticket: ticketDetail({ status: "inbox", draft: false, orchestratorGone: true, filedByOrchestratorLive: false }) },
        summary: {
          slug: "app-2",
          title: "Add dark mode toggle",
          status: "inbox",
          project: "app",
          draft: true,
          filedBy: "agent",
          filedByKind: "orchestrator",
          filedByLabel: "app Orchestrator",
          filedByProject: "app",
          filedByOrchestratorLive: true,
          orchestratorGone: false,
        },
      }),
    );
    expect(summaryDraftAndLive).not.toContain("data-ticket-start");
    expect(summaryDraftAndLive).not.toContain("data-orchestrator-gone");
    expect(summaryDraftAndLive).not.toContain("data-orch-restart");
  });
});

// ── 5. Mounted sea-nav (FakeDOM) + sea-actions interactions ─────────────────

const GLOBALS = ["document", "window", "Element", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement", "HTMLInputElement", "HTMLFormElement"] as const;

describe("sea-nav mounted: one-click Start, focus preservation, Restart orchestrator, and live orchestratorGone updates", () => {
  const saved: Record<string, unknown> = {};
  let nav: SeaNav | null = null;

  beforeEach(() => {
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    nav?.destroy();
    nav = null;
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  });

  function setup(overDeps: Partial<SeaNavDeps> = {}) {
    const doc = new FakeDocument(`<section class="sea-pane"><div class="sea-scroll" data-sea-root></div></section>`, {});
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
    const root = doc.querySelector("[data-sea-root]") as FakeElement & { scrollTop: number };
    const asked: { req: PanelHubRequest; resolve: (r: unknown) => void }[] = [];
    const orchCalls: { project: string; resolve: (r: { ok: boolean; created?: boolean; error?: string } | null) => void }[] = [];
    const toasts: [string, string][] = [];
    const startedHook: [string, ChromeSessionSummary][] = [];

    nav = mountSeaNav(root as never, {
      ask: (req) => new Promise((resolve) => asked.push({ req, resolve: resolve as (r: unknown) => void })) as never,
      attach: () => {},
      mapProject: () => {},
      focusTabs: () => {},
      groupTabs: () => {},
      restartOrchestrator: (project) => new Promise((resolve) => orchCalls.push({ project, resolve })),
      onTicketStarted: (slug, s) => startedHook.push([slug, s]),
      showTab: () => {},
      toast: (tone, text) => void toasts.push([tone, text]),
      now: () => NOW,
      ...overDeps,
    });

    const baseCtx: SeaNavContext = {
      connected: true,
      attachedKey: null,
      attachable: new Set(["run:42"]),
      mapping: new Set(),
      openTabs: noTabs,
      projects: ["app"],
      sessions: [],
      tickets: [
        {
          slug: "app-2",
          title: "Add dark mode toggle",
          status: "inbox",
          project: "app",
          filedBy: "agent",
          filedByKind: "orchestrator",
          filedByLabel: "app Orchestrator",
          filedByProject: "app",
          orchestratorGone: false,
          filedReason: "Requested by user during planning review",
        },
      ],
      tasks: [],
      annotations: [],
      loops: {},
    };
    let last = { sea: seaSnapshot({ liveNow: [] }), ctx: baseCtx };
    const render = (nextSea = last.sea, overCtx: Partial<SeaNavContext> = {}) => {
      last = { sea: nextSea, ctx: { ...last.ctx, ...overCtx } };
      nav!.render(last.sea, last.ctx);
    };
    const answer = async (type: PanelHubRequest["type"], res: Record<string, unknown>, newest = false) => {
      const i = newest ? asked.findLastIndex((p) => p.req.type === type) : asked.findIndex((p) => p.req.type === type);
      if (i < 0) throw new Error(`no pending ${type}`);
      const [p] = asked.splice(i, 1);
      p!.resolve({ type: `${type}_RESULT`, requestId: p!.req.requestId, ...res });
      await tick();
    };
    const pending = (type: PanelHubRequest["type"]) => asked.filter((p) => p.req.type === type).map((p) => p.req);

    render();
    return { doc, root, nav, asked, orchCalls, toasts, startedHook, render, answer, pending };
  }

  test("Project Ticket List: clicking Start never opens the ticket row, fires TICKET_START without tabId, preserves focus across redraws, toasts, and refreshes", async () => {
    const h = setup();
    h.nav.open({ view: "project", project: "app", filter: "open" });
    const inboxRow = ticketRow("app-2", "inbox", {
      title: "Add dark mode toggle",
      filedBy: "agent",
      filedByKind: "orchestrator",
      filedByLabel: "app Orchestrator",
      filedReason: "Requested by user during planning review",
    });
    const listResp: ChromeTicketList = {
      tickets: [inboxRow],
      total: 1,
      nextCursor: null,
      counts: { open: 1, blocked: 0, doing: 0, review: 0, queued: 1, doneToday: 0 },
    };
    await h.answer("TICKETS_LIST", { ok: true, ...listResp });

    // 1. Click Start -> route stays project, button disables with Starting…, focus stays tracked on failure.
    const startBtn = h.doc.querySelector('[data-ticket-start="app-2"]')!;
    startBtn.focus();
    startBtn.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "app", filter: "open" });
    expect(h.pending("TICKET_START")).toHaveLength(1);
    expect(h.pending("TICKET_START")[0]).toMatchObject({ type: "TICKET_START", slug: "app-2" });
    expect("tabId" in h.pending("TICKET_START")[0]!).toBe(false);
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')!.disabled).toBe(true);
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')!.textContent).toBe("Starting…");

    // Simulate Chromium dropping focus to body while disabled + an unrelated background push redraw.
    h.doc.activeElement = h.doc.body;
    h.render(seaSnapshot({ at: NOW + 1_000, liveNow: [] }));
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')!.disabled).toBe(true);

    // Failure re-enables Start, toasts error, and restores keyboard focus directly onto Start.
    await h.answer("TICKET_START", { ok: false, slug: "app-2", error: "Project WIP cap reached", code: "MAX_WORKSPACES" });
    expect(h.toasts.at(-1)).toEqual(["error", "Project WIP cap reached"]);
    const restoredBtn = h.doc.querySelector('[data-ticket-start="app-2"]')!;
    expect(restoredBtn.disabled).toBe(false);
    expect(restoredBtn.textContent).toBe("Start");
    expect(h.doc.activeElement).toBe(restoredBtn);

    // 2. Click Start again and succeed -> toast "Started app-2.", refreshes list, fires hook, hides Start once live session appears.
    restoredBtn.click();
    const newSess = session({ key: "run:42", ticketSlug: "app-2" });
    h.render(seaSnapshot({ liveNow: [seaSession({ key: "run:42", ticketSlug: "app-2" })] }), { sessions: [newSess] });
    await h.answer("TICKET_START", { ok: true, slug: "app-2", session: newSess, runId: 42, createdWorkspace: true });
    expect(h.toasts.at(-1)).toEqual(["info", "Started app-2."]);
    expect(h.startedHook).toEqual([["app-2", newSess]]);
    expect(h.pending("TICKETS_LIST")).toHaveLength(1);
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')).toBeNull();
    // Focus handed cleanly to the ticket row button after Start succeeded.
    expect(h.doc.activeElement?.getAttribute("data-sv-ticket")).toBe("app-2");
  });

  test("Ticket Detail: Start, Restart orchestrator, and live orchestratorGone push refresh", async () => {
    const h = setup();
    h.nav.open({ view: "ticket", slug: "app-2" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ orchestratorGone: false }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).toBeNull();
    expect(h.doc.querySelector("[data-orch-restart]")).toBeNull();
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')).not.toBeNull();

    // Orchestrator stops externally -> pushed tickets flip orchestratorGone: true -> triggers TICKET_GET refresh!
    h.render(undefined, {
      tickets: [
        {
          slug: "app-2",
          title: "Add dark mode toggle",
          status: "inbox",
          project: "app",
          filedBy: "agent",
          filedByKind: "orchestrator",
          filedByLabel: "app Orchestrator",
          filedByProject: "app",
          orchestratorGone: true,
          filedReason: "Requested by user during planning review",
        },
      ],
    });
    expect(h.pending("TICKET_GET")).toHaveLength(1);
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ orchestratorGone: true }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")!.textContent).toBe("orchestrator gone");
    const restartBtn = h.doc.querySelector('[data-orch-restart="app"]')!;
    expect(restartBtn.textContent).toBe("Restart orchestrator");

    // Click Restart orchestrator -> busy state "Starting…", failure restores focus, success toasts & refreshes ticket detail.
    restartBtn.focus();
    restartBtn.click();
    expect(h.orchCalls).toHaveLength(1);
    expect(h.orchCalls[0]!.project).toBe("app");
    expect(h.doc.querySelector('[data-orch-restart="app"]')!.disabled).toBe(true);
    expect(h.doc.querySelector('[data-orch-restart="app"]')!.textContent).toBe("Starting…");

    h.doc.activeElement = h.doc.body;
    h.orchCalls.shift()!.resolve({ ok: false, error: "hc unreachable" });
    await tick();
    expect(h.toasts.at(-1)).toEqual(["error", "hc unreachable"]);
    expect(h.doc.activeElement?.getAttribute("data-orch-restart")).toBe("app");

    // Retry Restart orchestrator and succeed.
    h.doc.querySelector('[data-orch-restart="app"]')!.click();
    h.orchCalls.shift()!.resolve({ ok: true, created: true });
    await tick();
    expect(h.toasts.at(-1)).toEqual(["info", "Restarted app orchestrator."]);
    expect(h.pending("TICKET_GET")).toHaveLength(1);
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ orchestratorGone: false }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).toBeNull();
    expect(h.doc.querySelector("[data-orch-restart]")).toBeNull();
  });

  test("Ticket Detail Start hands focus to Attach terminal even when STATE_SNAPSHOT precedes TICKET_START_RESULT (markup === shownBody), never steals focus on later redraws, and clears aimed focus on navigation", async () => {
    const h = setup();
    h.nav.open({ view: "ticket", slug: "app-2" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ workspace: null }) });

    const startBtn = h.doc.querySelector('[data-ticket-start="app-2"]')!;
    startBtn.focus();
    startBtn.click();
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')!.disabled).toBe(true);
    // Focus drops to body while Start is disabled (Chromium behavior).
    h.doc.activeElement = h.doc.body;

    // Exact MV3 order: STATE_SNAPSHOT arrives with live run:42 BEFORE TICKET_START_RESULT resolves.
    const newSess = session({ key: "run:42", ticketSlug: "app-2", harnessStatus: "workspace" });
    h.render(seaSnapshot({ liveNow: [seaSession({ key: "run:42", ticketSlug: "app-2" })] }), { sessions: [newSess] });
    // Markup has already flipped Start -> Attach terminal; focus is still on body until TICKET_START_RESULT settles.
    expect(h.doc.querySelector('[data-sv-attach="run:42"]')).not.toBeNull();
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')).toBeNull();

    // TICKET_START_RESULT resolves -> markup === shownBody, yet focus moves cleanly to Attach terminal and clears aimed!
    await h.answer("TICKET_START", { ok: true, slug: "app-2", session: newSess, runId: 42, createdWorkspace: true, workspaceDir: "/ws/app-2" });
    const attachBtn = h.doc.querySelector('[data-sv-attach="run:42"]')!;
    expect(h.doc.activeElement).toBe(attachBtn);

    // Move focus to another control (Description summary) and trigger an unrelated redraw -> focus must NOT be stolen back to Attach terminal!
    const descSummary = h.doc.querySelector('[data-sv-fold="desc"] > summary')!;
    descSummary.focus();
    h.render(seaSnapshot({ at: NOW + 5_000, liveNow: [seaSession({ key: "run:42", ticketSlug: "app-2" })] }), {
      tasks: [
        {
          id: "t-new",
          ticketSlug: "app-2",
          title: "Unrelated task push",
          source: "human",
          kind: "task",
          status: "todo",
          blockedReason: null,
          position: 0,
          sessionId: null,
          pageUrl: null,
          pageTitle: "",
          createdAt: NOW,
          updatedAt: NOW,
          resolvedAt: null,
          messages: [],
        },
      ],
    });
    expect(h.doc.activeElement?.matches("summary")).toBe(true);
    expect(h.doc.activeElement?.getAttribute("data-sv-attach")).toBeNull();

    // Navigating away (go / back / setRoot) while Start is in flight clears aimed/tracked focus so it never hijacks the destination view, even when focus is on body.
    h.nav.setRoot({ view: "ticket", slug: "app-3" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ slug: "app-3", workspace: null }) }, true);
    const start3 = h.doc.querySelector('[data-ticket-start="app-3"]')!;
    start3.focus();
    start3.click();
    h.doc.activeElement = h.doc.body;
    h.nav.open({ view: "project", project: "app", filter: "open" });
    await h.answer("TICKETS_LIST", {
      ok: true,
      tickets: [ticketRow("app-3", "inbox")],
      total: 1,
      nextCursor: null,
      counts: { open: 1, blocked: 0, doing: 0, review: 0, queued: 1, doneToday: 0 },
    });
    h.doc.activeElement = h.doc.body;
    await h.answer("TICKET_START", { ok: true, slug: "app-3", session: session({ key: "run:43", ticketSlug: "app-3" }), runId: 43 });
    expect(h.doc.activeElement).toBe(h.doc.body);
    expect(h.doc.activeElement?.getAttribute("data-sv-ticket")).toBeNull();
    expect(h.doc.activeElement?.getAttribute("data-ticket-start")).toBeNull();
  });

  test("Ticket Detail flips Attach terminal -> Start immediately when run stops (stale detail.sessionKey), and prefers new liveSession over stale detail.sessionKey on restart", async () => {
    const h = setup();
    const run42 = session({ key: "run:42", ticketSlug: "app-2", name: "First run" });
    h.render(seaSnapshot({ liveNow: [seaSession({ key: "run:42", ticketSlug: "app-2" })] }), {
      sessions: [run42],
      attachable: new Set(["run:42", "run:99"]),
    });
    h.nav.open({ view: "ticket", slug: "app-2" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ status: "in_progress", sessionKey: "run:42" }) });
    expect(h.doc.querySelector('[data-sv-attach="run:42"]')).not.toBeNull();
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')).toBeNull();

    // Run stops -> sessions & sea drop run:42 without any TICKET_GET re-fetch -> immediately flips to Start!
    h.render(seaSnapshot({ liveNow: [], harbor: [] }), { sessions: [] });
    expect(h.pending("TICKET_GET")).toHaveLength(0);
    expect(h.doc.querySelector("[data-sv-attach]")).toBeNull();
    expect(h.doc.querySelector('[data-ticket-start="app-2"]')).not.toBeNull();

    // Restarted run:99 appears while cached detail.sessionKey is still stale "run:42" (even if run:42 lingers detached in sessions) -> run:99 wins!
    const run99 = session({ key: "run:99", ticketSlug: "app-2", name: "Second run" });
    const stale42 = session({ key: "run:42", ticketSlug: null, name: "Detached old run" });
    h.render(seaSnapshot({ liveNow: [], harbor: [] }), { sessions: [stale42, run99] });
    expect(h.doc.querySelector('[data-sv-attach="run:99"]')).not.toBeNull();
    expect(h.doc.querySelector('[data-sv-attach="run:42"]')).toBeNull();

    // Cold-start fallback: when no live snapshot has arrived yet (sea === null && sessions === []), detail.sessionKey is still trusted.
    h.render(null as never, { sessions: [] });
    expect(h.doc.querySelector('[data-sv-attach="run:42"]')).not.toBeNull();
  });

  test("tickets outside the 100-ticket push cap refresh orchestratorGone promptly when live reachable orchestrators change in ctx.sessions", async () => {
    const h = setup();
    const appOrch = session({ key: "hc:t9", role: "orchestrator", project: "app", ticketSlug: null, reachable: true, name: "app Orchestrator" });
    // Empty ctx.tickets simulates tickets beyond the 100-ticket push cap.
    h.render(seaSnapshot({ liveNow: [] }), { tickets: [], sessions: [appOrch] });

    // 1. Ticket Detail for out-of-cap ticket app-120.
    h.nav.open({ view: "ticket", slug: "app-120" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ slug: "app-120", orchestratorGone: false, filedByOrchestratorLive: true }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).toBeNull();

    // Orchestrator stops -> sessions drops appOrch -> triggers TICKET_GET even though app-120 is NOT in ctx.tickets!
    h.render(seaSnapshot({ liveNow: [] }), { tickets: [], sessions: [] });
    expect(h.pending("TICKET_GET")).toHaveLength(1);
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ slug: "app-120", orchestratorGone: true, filedByOrchestratorLive: false }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).not.toBeNull();
    expect(h.doc.querySelector('[data-orch-restart="app"]')).not.toBeNull();

    // Unreachable orchestrator does not count as live -> no spurious refresh; becoming reachable triggers refresh!
    h.render(seaSnapshot({ liveNow: [] }), { tickets: [], sessions: [{ ...appOrch, reachable: false }] });
    expect(h.pending("TICKET_GET")).toHaveLength(0);
    h.render(seaSnapshot({ liveNow: [] }), { tickets: [], sessions: [appOrch] });
    expect(h.pending("TICKET_GET")).toHaveLength(1);
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ slug: "app-120", orchestratorGone: false, filedByOrchestratorLive: true }) });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).toBeNull();

    // 2. Project Ticket List for "app" with empty ctx.tickets also refreshes on orchestrator liveness change.
    h.nav.open({ view: "project", project: "app", filter: "open" });
    await h.answer("TICKETS_LIST", {
      ok: true,
      tickets: [ticketRow("app-120", "inbox", { filedBy: "agent", filedByKind: "orchestrator", filedByLabel: "app Orchestrator", orchestratorGone: false })],
      total: 1,
      nextCursor: null,
      counts: { open: 1, blocked: 0, doing: 0, review: 0, queued: 1, doneToday: 0 },
    });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).toBeNull();

    h.render(seaSnapshot({ liveNow: [] }), { tickets: [], sessions: [] });
    expect(h.pending("TICKETS_LIST")).toHaveLength(1);
    await h.answer("TICKETS_LIST", {
      ok: true,
      tickets: [ticketRow("app-120", "inbox", { filedBy: "agent", filedByKind: "orchestrator", filedByLabel: "app Orchestrator", orchestratorGone: true })],
      total: 1,
      nextCursor: null,
      counts: { open: 1, blocked: 0, doing: 0, review: 0, queued: 1, doneToday: 0 },
    });
    expect(h.doc.querySelector("[data-orchestrator-gone]")).not.toBeNull();
  });

  test("unregistered/removed project hides Start on open non-draft tickets in both Project View and Ticket Detail", async () => {
    const h = setup();
    // Only "app" is registered; "legacy" is unregistered.
    h.nav.open({ view: "project", project: "legacy", filter: "open" });
    await h.answer("TICKETS_LIST", {
      ok: true,
      tickets: [ticketRow("legacy-1", "inbox", { project: "legacy" })],
      total: 1,
      nextCursor: null,
      counts: { open: 1, blocked: 0, doing: 0, review: 0, queued: 1, doneToday: 0 },
    });
    expect(h.doc.querySelector('[data-sv-ticket="legacy-1"]')).not.toBeNull();
    expect(h.doc.querySelector('[data-ticket-start="legacy-1"]')).toBeNull();

    h.nav.open({ view: "ticket", slug: "legacy-1" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ slug: "legacy-1", project: "legacy", status: "inbox", draft: false }) });
    expect(h.doc.querySelector('[data-ticket-start="legacy-1"]')).toBeNull();

    // Once "legacy" is registered, Start appears immediately.
    h.render(undefined, { projects: ["app", "legacy"] });
    expect(h.doc.querySelector('[data-ticket-start="legacy-1"]')).not.toBeNull();
  });

  test("No workspace yet / Give it a workspace bar vanishes immediately after TICKET_START on both initiating and sibling views", async () => {
    // 1. Initiating view: markWorkspaceCreated clears the bar immediately on TICKET_START result (even before TICKET_GET or harnessStatus push) and reconciles cleanly.
    const h = setup();
    h.nav.open({ view: "ticket", slug: "app-2" });
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ workspace: null }) });
    expect(h.doc.querySelector("[data-draft-bar]")).not.toBeNull();
    expect(h.doc.querySelector("[data-ticket-workspace-create]")).not.toBeNull();

    h.doc.querySelector('[data-ticket-start="app-2"]')!.click();
    await h.answer("TICKET_START", {
      ok: true,
      slug: "app-2",
      session: session({ key: "run:42", ticketSlug: "app-2", harnessStatus: undefined }),
      runId: 42,
      createdWorkspace: true,
      workspaceDir: "/ws/app-2",
    });
    // Bar vanished immediately BEFORE the triggered TICKET_GET even answered!
    expect(h.doc.querySelector("[data-draft-bar]")).toBeNull();
    expect(h.doc.querySelector("[data-ticket-workspace-create]")).toBeNull();
    expect(h.pending("TICKET_GET")).toHaveLength(1);
    // Authoritative TICKET_GET with workspace keeps bar hidden; a later read with workspace: null reconciles honestly.
    await h.answer("TICKET_GET", { ok: true, ticket: ticketDetail({ workspace: { branch: "app-2", slug: "app-2", machine: null } }) });
    expect(h.doc.querySelector("[data-draft-bar]")).toBeNull();

    // 2. Sibling view (never called startTicket): live workspace-managed session in STATE_SNAPSHOT clears the bar immediately without TICKET_GET!
    const siblingRoot = h.doc.createElement("div") as FakeElement & { scrollTop: number };
    const sibAsked: { req: PanelHubRequest; resolve: (r: unknown) => void }[] = [];
    const sibNav = mountSeaNav(siblingRoot as never, {
      ask: (req) => new Promise((resolve) => sibAsked.push({ req, resolve: resolve as (r: unknown) => void })) as never,
      attach: () => {},
      mapProject: () => {},
      focusTabs: () => {},
      groupTabs: () => {},
      showTab: () => {},
      toast: () => {},
      now: () => NOW,
    });
    try {
      const sibCtx: SeaNavContext = {
        connected: true,
        attachedKey: null,
        attachable: new Set(["run:42"]),
        mapping: new Set(),
        openTabs: noTabs,
        projects: ["app"],
        sessions: [],
        tickets: [{ slug: "app-2", title: "Add dark mode toggle", status: "inbox", project: "app" }],
        tasks: [],
        annotations: [],
        loops: {},
      };
      sibNav.render(seaSnapshot({ liveNow: [] }), sibCtx);
      sibNav.open({ view: "ticket", slug: "app-2" });
      const req = sibAsked.shift()!;
      req.resolve({ type: "TICKET_GET_RESULT", requestId: req.req.requestId, ok: true, ticket: ticketDetail({ workspace: null }) });
      await tick();
      expect(siblingRoot.querySelector("[data-ticket-workspace-create]")).not.toBeNull();

      // Sibling receives STATE_SNAPSHOT with workspace-managed live session -> bar vanishes immediately without TICKET_GET!
      sibNav.render(seaSnapshot({ liveNow: [seaSession({ key: "run:42", ticketSlug: "app-2" })] }), {
        ...sibCtx,
        sessions: [session({ key: "run:42", ticketSlug: "app-2", harnessStatus: "workspace" })],
      });
      expect(sibAsked).toHaveLength(0);
      expect(siblingRoot.querySelector("[data-draft-bar]")).toBeNull();
      expect(siblingRoot.querySelector("[data-ticket-workspace-create]")).toBeNull();
    } finally {
      sibNav.destroy();
    }
  });
});

describe("sea-actions: restartOrchestrator routing and disconnect safety", () => {
  test("posts ORCHESTRATOR_START with preserveSelection, matches only its requestId, and settles null on connectionLost", async () => {
    const posted: PanelToBgMessage[] = [];
    const actions = createSeaActions({
      post: (m) => void posted.push(m),
      toast: () => {},
      state: () => null,
      render: () => {},
    });

    const p1 = actions.deps.restartOrchestrator!("app");
    expect(posted).toHaveLength(1);
    const req1 = posted[0] as Extract<PanelToBgMessage, { type: "ORCHESTRATOR_START" }>;
    expect(req1.type).toBe("ORCHESTRATOR_START");
    expect(req1.project).toBe("app");
    expect(req1.preserveSelection).toBe(true);
    expect("tabId" in req1).toBe(false);

    // Unrelated ORCHESTRATOR_START_RESULT is NOT swallowed (returns false so sidepanel can handle its own menu launch).
    expect(actions.handleMessage({ type: "ORCHESTRATOR_START_RESULT", requestId: "other-id", ok: true })).toBe(false);

    // Matching result resolves p1 and returns true.
    expect(actions.handleMessage({ type: "ORCHESTRATOR_START_RESULT", requestId: req1.requestId, ok: true, created: true })).toBe(true);
    expect(await p1).toEqual({ ok: true, created: true, error: undefined });

    // Worker drop settles in-flight restart as null so button never hangs.
    const p2 = actions.deps.restartOrchestrator!("payroll-api");
    expect(actions.connectionLost()).toBe(true);
    expect(await p2).toBeNull();
  });
});

// ── 6. MV3 Background: TICKET_START + ORCHESTRATOR_START preserveSelection ──

describe("MV3 background: TICKET_START merge, no unsolicited hijack, disconnect cleanup, and ORCHESTRATOR_START preserveSelection", () => {
  test("merges started session (deduping backend+terminalAddress), broadcasts state before TICKET_START_RESULT, preserves selection when no tabId, binds when tabId passed, and fails cleanly on socket drop", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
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
      const tab = { id: 42, windowId: 1, url: "http://localhost:3000/app", title: "App", active: true, status: "complete" };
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
          local: { get: async () => ({ cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      const base = { backend: "hc", kind: "agent", harness: "claude", machine: "home", folder: "/app", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true };
      const existing = { ...base, key: "hc:t1", target: "t1", terminalAddress: "t1", hcAddress: "t1", name: "Existing chat" };
      const dupTerm = { ...base, key: "hc:t7", target: "t7", terminalAddress: "t7", hcAddress: "t7", name: "Raw t7" };
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [existing, dupTerm], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [] });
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
      const fromPanel = (m) => portMsg[0](m);
      const lastState = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;

      // User currently selected hc:t1 on tab 42.
      fromPanel({ type: "SESSION_BIND", tabId: 42, sessionKey: "hc:t1", url: tab.url, title: tab.title });
      await sleep(5);

      // 1. TICKET_START without tabId -> merges run:42 (replacing hc:t7 on same terminalAddress), broadcasts STATE_SNAPSHOT BEFORE TICKET_START_RESULT, keeps hc:t1 selected & tab 42 bound to hc:t1!
      fromPanel({ type: "TICKET_START", requestId: "start-1", slug: "app-2", harness: "claude" });
      await sleep(5);
      const startWire = ws.sent.filter((m) => m.type === "ticket.start");
      const run42 = { ...base, key: "run:42", target: "t7", terminalAddress: "t7", hcAddress: "t7", ticketSlug: "app-2", ticketTitle: "Dark mode", project: "app", lineageKind: "orchestrator", lineageLabel: "app Orchestrator", orchestratorGone: false };
      const beforeResult = panelMsgs.length;
      ws.serve({ type: "ticket.start.result", requestId: "start-1", ok: true, slug: "app-2", session: run42, runId: 42, workspaceDir: "/ws/app-2", createdWorkspace: true });
      await sleep(5);
      const orderAfterStart = panelMsgs.slice(beforeResult).map((m) => m.type);
      const stateAfterStart = lastState();

      // 2. ORCHESTRATOR_START with preserveSelection: true -> merges orch session without hijacking hc:t1 selection or tab 42!
      fromPanel({ type: "ORCHESTRATOR_START", requestId: "orch-1", project: "app", preserveSelection: true });
      await sleep(5);
      const orchSess = { ...base, key: "hc:t9", target: "t9", terminalAddress: "t9", hcAddress: "t9", role: "orchestrator", project: "app", name: "app Orchestrator" };
      ws.serve({ type: "orchestrator.start.result", requestId: "orch-1", ok: true, created: true, session: orchSess });
      await sleep(5);
      const stateAfterOrch = lastState();

      // 3. TICKET_START with tabId: 42 -> binds tab 42 to the started session.
      fromPanel({ type: "TICKET_START", requestId: "start-2", slug: "app-3", tabId: 42 });
      await sleep(5);
      const run43 = { ...base, key: "run:43", target: "t8", terminalAddress: "t8", hcAddress: "t8", ticketSlug: "app-3", project: "app" };
      ws.serve({ type: "ticket.start.result", requestId: "start-2", ok: true, slug: "app-3", session: run43, runId: 43 });
      await sleep(5);
      const stateAfterTabStart = lastState();

      // 4. Unmatched/stray orchestrator.start.result is ignored and never mutates selectedSessionKey or sessions!
      const beforeStrayCount = panelMsgs.length;
      const straySess = { ...base, key: "hc:t99", target: "t99", terminalAddress: "t99", hcAddress: "t99", role: "orchestrator", project: "stray", name: "stray Orchestrator" };
      ws.serve({ type: "orchestrator.start.result", requestId: "unmatched-orch", ok: true, created: true, session: straySess });
      await sleep(5);
      const msgsAfterStray = panelMsgs.slice(beforeStrayCount);
      const stateAfterStray = lastState();

      // 5. Explicit reconnect (SETTINGS_SAVE -> disconnectWs) fails both in-flight ORCHESTRATOR_START and TICKET_START cleanly!
      fromPanel({ type: "ORCHESTRATOR_START", requestId: "orch-reconn", project: "app", preserveSelection: true });
      fromPanel({ type: "TICKET_START", requestId: "start-reconn", slug: "app-8" });
      await sleep(5);
      fromPanel({ type: "SETTINGS_SAVE", settings: { host: "127.0.0.1", port: 8558, token: "tok2" } });
      await sleep(5);
      const ws2 = sockets.at(-1);

      // 6. Cold wake ORCHESTRATOR_START while ws2 is connecting waits for welcome before sending orchestrator.start.
      fromPanel({ type: "ORCHESTRATOR_START", requestId: "orch-wake", project: "app", preserveSelection: true });
      await sleep(5);
      const wakeSentBeforeWelcome = ws2.sent.filter((m) => m.type === "orchestrator.start").length;
      ws2.readyState = 1;
      ws2.emit("open");
      ws2.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [existing], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [] });
      await sleep(10);
      const wakeSentAfterWelcome = ws2.sent.filter((m) => m.type === "orchestrator.start");
      ws2.serve({ type: "orchestrator.start.result", requestId: "orch-wake", ok: true, created: false, session: orchSess });
      await sleep(5);

      // 7. In-flight TICKET_START when WS drops -> resolves with ok: false TICKET_START_RESULT (never hangs).
      fromPanel({ type: "TICKET_START", requestId: "start-drop", slug: "app-9" });
      await sleep(5);
      ws2.readyState = 3;
      ws2.emit("close", { code: 1006, reason: "" });
      await sleep(5);

      console.log(JSON.stringify({
        startWire,
        orderAfterStart,
        stateAfterStart,
        stateAfterOrch,
        stateAfterTabStart,
        msgsAfterStray,
        stateAfterStray,
        wakeSentBeforeWelcome,
        wakeSentAfterWelcome,
        results: panelMsgs.filter((m) => m.type === "TICKET_START_RESULT" || m.type === "ORCHESTRATOR_START_RESULT"),
      }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`MV3 harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    type Snap = ExtensionStateSnapshot;
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      startWire: Record<string, unknown>[];
      orderAfterStart: string[];
      stateAfterStart: Snap;
      stateAfterOrch: Snap;
      stateAfterTabStart: Snap;
      msgsAfterStray: Record<string, unknown>[];
      stateAfterStray: Snap;
      wakeSentBeforeWelcome: number;
      wakeSentAfterWelcome: Record<string, unknown>[];
      results: Record<string, unknown>[];
    };

    expect(out.startWire[0]).toEqual({ type: "ticket.start", requestId: "start-1", slug: "app-2", harness: "claude" });
    expect(out.orderAfterStart).toEqual(["STATE_SNAPSHOT", "TICKET_START_RESULT"]);
    // Deduped hc:t7 -> run:42, preserved hc:t1 selection & tab 42 binding.
    expect(out.stateAfterStart.sessions.map((s) => s.key)).toEqual(["hc:t1", "run:42"]);
    expect(out.stateAfterStart.selectedSessionKey).toBe("hc:t1");
    expect(out.stateAfterStart.tabSessions[42]).toBe("hc:t1");

    // preserveSelection orchestrator restart merged hc:t9 without hijacking hc:t1.
    expect(out.stateAfterOrch.sessions.map((s) => s.key)).toEqual(["hc:t1", "run:42", "hc:t9"]);
    expect(out.stateAfterOrch.selectedSessionKey).toBe("hc:t1");
    expect(out.stateAfterOrch.tabSessions[42]).toBe("hc:t1");

    // Explicit tabId: 42 bound tab 42 to run:43.
    expect(out.stateAfterTabStart.tabSessions[42]).toBe("run:43");
    expect(out.stateAfterTabStart.bindings.find((b) => b.tabId === 42)?.sessionKey).toBe("run:43");

    // Unmatched orchestrator.start.result was ignored completely.
    expect(out.msgsAfterStray).toEqual([]);
    expect(out.stateAfterStray.selectedSessionKey).toBe("hc:t1");
    expect(out.stateAfterStray.sessions.some((s) => s.key === "hc:t99")).toBe(false);

    // Explicit reconnect (disconnectWs) failed both in-flight ORCHESTRATOR_START and TICKET_START cleanly.
    expect(out.results.find((r) => r.requestId === "orch-reconn")).toMatchObject({
      type: "ORCHESTRATOR_START_RESULT",
      requestId: "orch-reconn",
      ok: false,
      error: "Reconnecting to cuddy serve.",
    });
    expect(out.results.find((r) => r.requestId === "start-reconn")).toMatchObject({
      type: "TICKET_START_RESULT",
      requestId: "start-reconn",
      ok: false,
      slug: "app-8",
      error: "Reconnecting to cuddy serve.",
    });

    // Cold wake ORCHESTRATOR_START waited for welcome, then sent & resolved cleanly.
    expect(out.wakeSentBeforeWelcome).toBe(0);
    expect(out.wakeSentAfterWelcome).toEqual([{ type: "orchestrator.start", requestId: "orch-wake", project: "app" }]);
    expect(out.results.find((r) => r.requestId === "orch-wake")).toMatchObject({
      type: "ORCHESTRATOR_START_RESULT",
      requestId: "orch-wake",
      ok: true,
      created: false,
    });

    // In-flight TICKET_START failed cleanly on socket close.
    expect(out.results.find((r) => r.requestId === "start-drop")).toMatchObject({
      type: "TICKET_START_RESULT",
      requestId: "start-drop",
      ok: false,
      slug: "app-9",
    });
  });
});
