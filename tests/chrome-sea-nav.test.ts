/**
 * The Sea tab's in-panel navigation (extension/src/sea-nav.ts, tsk-bc2aef):
 * the two-tier overview's portfolio (muted zero counts, shipped today at
 * every width, registered projects with no tickets), the project and ticket
 * views, hub links read as panel routes, the Back stack, and — mounted for
 * real in tests/fake-dom.ts behind SeaNavDeps — drilling down and back with
 * the filter and scroll kept, pushes redrawing in place, Reply & Unblock to
 * the task's own session, and browsing that never rebinds the tab.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  backLabel,
  interceptHubLinks,
  mountSeaNav,
  OVERVIEW,
  parseInternalHubLink,
  popRoute,
  projectViewHtml,
  pushRoute,
  replaceTop,
  replyRecipient,
  requirementCount,
  ticketQueryOf,
  ticketTaskItems,
  ticketViewHtml,
  type ProjectViewModel,
  type SeaNav,
  type SeaNavContext,
  type SeaNavDeps,
  type SeaRoute,
  type TicketViewModel,
} from "../extension/src/sea-nav";
import { seaViewHtml, type SeaViewContext } from "../extension/src/sea-view";
import type { OpenTabIndex } from "../extension/src/tab-focus";
import type { PanelHubRequest } from "../extension/src/messages";
import type {
  ChromeAnnotationSummary,
  ChromeSeaProject,
  ChromeSeaSession,
  ChromeSeaSnapshot,
  ChromeSessionSummary,
  ChromeTaskSummary,
  ChromeTicketDetail,
  ChromeTicketList,
  ChromeTicketRow,
  LoopSnapshot,
} from "../src/core/chrome-protocol";
import { FakeDocument, FakeElement, FakeEvent } from "./fake-dom";

const NOW = 1_800_000_000_000;
const HUB = "http://127.0.0.1:8558";
const noTabs: OpenTabIndex = { matched: [], bySession: new Map(), byProject: new Map(), deck: [] };

const seaSession = (over: Partial<ChromeSeaSession>): ChromeSeaSession => ({
  key: "hc:t0",
  target: "t0",
  name: "chat",
  project: null,
  harness: "claude",
  letter: "C",
  machine: "alpha-box",
  machineIconKind: "home",
  machineTitle: "alpha-box (home machine)",
  isHome: true,
  status: "anchored",
  attention: false,
  role: null,
  ticketSlug: null,
  ticketTitle: null,
  turns: null,
  ageLabel: null,
  message: null,
  outOfReach: false,
  canMapProject: false,
  ...over,
});

const project = (name: string, counts: Partial<ChromeSeaProject["counts"]>, over: Partial<ChromeSeaProject> = {}): ChromeSeaProject => ({
  key: `project:${name}`,
  slug: name,
  name,
  chartHref: `/chart?project=${name}`,
  counts: { todo: 0, ready: 0, inProgress: 0, inReview: 0, blocked: 0, doneToday: 0, ...counts },
  activeTickets: [],
  activeBoats: [],
  threadCount: 0,
  readyThreadCount: 0,
  ...over,
});

/** cuddy busy (one blocked, one shipped today), data-hub quiet with nothing blocked or shipped; notes-vault registered with no tickets. */
const snapshot = (over: Partial<ChromeSeaSnapshot> = {}): ChromeSeaSnapshot => ({
  at: NOW,
  summary: { waiting: 1, sailing: 1, anchored: 1, shippedToday: 2 },
  liveNow: [
    seaSession({ key: "hc:t1", target: "t1", name: "Keep ticket navigation inside the panel", status: "blocked", attention: true, project: "cuddy", ticketSlug: "cuddy-231", ticketTitle: "Keep ticket navigation inside the panel" }),
    seaSession({ key: "hc:t2", target: "t2", name: "Profile warehouse query latency", status: "sailing", project: "data-hub" }),
  ],
  harbor: [seaSession({ key: "run:4", target: "t4", name: "Harbor recovery checks", status: "anchored", project: "cuddy", ticketSlug: "cuddy-229" })],
  projects: [
    project("cuddy", { blocked: 1, inProgress: 2, inReview: 1, todo: 2, ready: 1, doneToday: 2 }, {
      activeTickets: [{ slug: "cuddy-231", title: "Keep ticket navigation inside the panel", status: "blocked", waiting: 0 }],
      threadCount: 3,
      readyThreadCount: 1,
    }),
    project("data-hub", { inProgress: 1, inReview: 1, todo: 2 }, { activeTickets: [{ slug: "dm-84", title: "Explain slow warehouse queries", status: "in_progress", waiting: 0 }] }),
  ],
  availableProjects: ["data-hub", "cuddy", "notes-vault", "a-side-project"],
  ...over,
});

const viewCtx = (over: Partial<SeaViewContext> = {}): SeaViewContext => ({
  connected: true,
  attachedKey: null,
  attachable: new Set(["hc:t1", "hc:t2", "run:4"]),
  mapping: new Set(),
  openTabs: noTabs,
  liveOpen: true,
  harborOpen: false,
  ...over,
});

const session = (over: Partial<ChromeSessionSummary>): ChromeSessionSummary => ({
  key: "hc:t1",
  target: "t1",
  backend: "hc",
  kind: "agent",
  terminalAddress: "t1",
  hcAddress: "t1",
  name: "nav agent",
  harness: "claude",
  machine: "alpha-box",
  folder: "/ws/cuddy/231",
  ticketSlug: "cuddy-231",
  ticketTitle: "Keep ticket navigation inside the panel",
  status: "working",
  blockedKind: null,
  message: null,
  controllable: true,
  reachable: true,
  ...over,
});

const task = (id: string, over: Partial<ChromeTaskSummary> = {}): ChromeTaskSummary => ({
  id,
  ticketSlug: "cuddy-231",
  title: `Task ${id}`,
  source: "human",
  kind: "task",
  status: "todo",
  blockedReason: null,
  position: 0,
  sessionId: null,
  pageUrl: null,
  pageTitle: "",
  createdAt: NOW - 600_000,
  updatedAt: NOW - 180_000,
  resolvedAt: null,
  messages: [],
  ...over,
});

const annotation = (id: string, over: Partial<ChromeAnnotationSummary> = {}): ChromeAnnotationSummary => ({
  id,
  ticketSlug: "cuddy-231",
  taskId: null,
  triageState: "pending",
  kind: "element",
  sessionId: null,
  pageUrl: "http://localhost:5054/sea",
  pageKey: "http://localhost:5054/sea",
  pageTitle: "Sea",
  selector: null,
  targetText: "Back",
  anchor: null,
  comment: "The tabs should stay visible at every level.",
  attachments: [],
  deliveryState: "sent",
  createdAt: NOW - 480_000,
  updatedAt: NOW - 480_000,
  ...over,
});

const loop = (states: LoopSnapshot["nodes"][number]["state"][] = ["pending"]): LoopSnapshot =>
  ({
    ticketSlug: "cuddy-231",
    profile: "change",
    revision: 1,
    activeStepId: null,
    nodes: states.map((state, i) => ({ id: `s${i}`, label: `Step ${i}`, state, source: "default", after: [], taskCounts: { total: 0, open: 0, done: 0, blocked: 0 } })),
    warnings: [],
  }) as unknown as LoopSnapshot;

const detail = (over: Partial<ChromeTicketDetail> = {}): ChromeTicketDetail => ({
  slug: "cuddy-231",
  title: "Keep ticket navigation inside the panel",
  status: "in_progress",
  project: "cuddy",
  deliverable: "change",
  isEpic: false,
  description: "Browse the portfolio **without leaving** the Side Panel.",
  requirements: "- Open project and ticket details inside Sea.\n- Keep filters and scroll position when going back.\n- Attach a terminal only through an explicit action.",
  technicalDetails: "",
  story: "",
  blockedReason: null,
  externalRef: null,
  filedBy: "you",
  createdAt: NOW - 86_400_000,
  updatedAt: NOW - 180_000,
  waitsOn: [{ slug: "cuddy-229", title: "Keep idle sessions visible in Harbor", status: "in_progress" }],
  holdsUp: [],
  workspace: { branch: "sea-nav", slug: "sea-nav", machine: null },
  sessionKey: "hc:t1",
  loop: loop(),
  tasks: [],
  annotations: [],
  ...over,
});

const row = (slug: string, status: ChromeTicketRow["status"], threadCount = 0): ChromeTicketRow => ({ slug, title: `Ticket ${slug}`, status, project: "cuddy", updatedAt: NOW - 60_000, threadCount });

// ── The overview's portfolio ────────────────────────────────────────────────

describe("the overview's two tiers: a quiet portfolio below the live agents", () => {
  test("project cards mute their zero counts, so the live ones scan first", () => {
    const out = seaViewHtml(snapshot(), viewCtx());
    const dataHub = out.slice(out.indexOf('data-route-key="project:data-hub"'));
    expect(dataHub).toContain('class="pcount is-blocked is-zero" data-sv-project="data-hub" data-sv-filter="blocked"');
    expect(dataHub).toContain('class="pcount is-doing" data-sv-project="data-hub" data-sv-filter="doing"');
    expect(dataHub).toMatch(/class="pcount is-queued" [^>]*>Queued <b class="tnum">2<\/b>/);
    const cuddy = out.slice(out.indexOf('data-route-key="project:cuddy"'), out.indexOf('data-route-key="project:data-hub"'));
    expect(cuddy).toContain('class="pcount is-blocked" data-sv-project="cuddy" data-sv-filter="blocked"');
    expect(cuddy).not.toContain("is-zero");
  });

  test("shipped today shows on a card whenever it is above zero, as one control at every width, opening Done today", () => {
    const out = seaViewHtml(snapshot(), viewCtx());
    expect(out).toContain('<button type="button" class="proj-shipped" data-sv-project="cuddy" data-sv-filter="done-today">2 shipped today</button>');
    expect(out.match(/class="proj-shipped"/g)?.length).toBe(1);
    // No width hides it: no rule that names it sets display: none.
    const css = readFileSync(join(import.meta.dir, "..", "extension", "src", "sea-view.css"), "utf8");
    const rules = css.match(/[^{}]*proj-shipped[^{}]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.some((r) => /display:\s*none/.test(r))).toBe(false);
  });

  test("cards show name, counts, threads and one priority ticket: no boats, no route bar, no live-colored borders", () => {
    const out = seaViewHtml(snapshot(), viewCtx());
    const cards = out.slice(out.indexOf('class="sv-tier sv-tier-projects"'));
    expect(cards).not.toContain("sea-boat");
    expect(cards).not.toContain("route-bar");
    expect(cards).not.toMatch(/has-live|has-attn/);
    expect(cards).toContain('<button type="button" class="proj-top" data-sv-ticket="cuddy-231" data-status="blocked"');
    expect(cards).toContain('<button type="button" class="badge-threads has-ready" data-sv-project="cuddy"');
    expect(cards.match(/class="proj-top"/g)?.length).toBe(2);
  });

  test("registered projects with no ticket on the route are quiet rows at the bottom, alphabetical, each opening its project view", () => {
    const out = seaViewHtml(snapshot(), viewCtx());
    const quiet = [...out.matchAll(/class="proj-quiet" data-sv-project="([^"]+)"/g)].map((m) => m[1]);
    expect(quiet).toEqual(["a-side-project", "notes-vault"]);
    expect(out.indexOf("proj-quiet-list")).toBeGreaterThan(out.lastIndexOf("proj-card"));
    expect(out).toContain('<span class="proj-quiet-meta">No open tickets</span>');
    expect(out).toContain('<span class="sv-tier-meta">4 projects</span>');
    // A sea with only registered projects still has a portfolio.
    expect(seaViewHtml(snapshot({ liveNow: [], harbor: [], projects: [] }), viewCtx())).toContain('data-sv-project="notes-vault"');
  });
});

// ── Routes, links and the stack ─────────────────────────────────────────────

describe("parseInternalHubLink: the connected hub's /chart and /t/ links as panel views", () => {
  test("a ticket's page and a project's Chart, with its status filter, on the connected hub", () => {
    expect(parseInternalHubLink(`${HUB}/t/cuddy-231`, HUB)).toEqual({ view: "ticket", slug: "cuddy-231" });
    expect(parseInternalHubLink(`${HUB}/t/cuddy-231/`, HUB)).toEqual({ view: "ticket", slug: "cuddy-231" });
    expect(parseInternalHubLink(`${HUB}/t/a%20b`, HUB)).toEqual({ view: "ticket", slug: "a b" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy`, HUB)).toEqual({ view: "project", project: "cuddy", filter: "open" });
    expect(parseInternalHubLink(`${HUB}/chart?project=meal%20me%26co&status=done`, HUB)).toEqual({ view: "project", project: "meal me&co", filter: "done-today" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy&status=blocked`, HUB)).toMatchObject({ filter: "blocked" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy&status=in_progress`, HUB)).toMatchObject({ filter: "doing" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy&status=in_review`, HUB)).toMatchObject({ filter: "review" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy&status=inbox,refined`, HUB)).toMatchObject({ filter: "queued" });
    expect(parseInternalHubLink(`${HUB}/chart?project=cuddy&status=blocked,in_progress,in_review`, HUB)).toMatchObject({ filter: "open" });
  });

  test("anything else opens as it always did: another origin, another page, no project, a relative or malformed URL, no hub", () => {
    expect(parseInternalHubLink("http://127.0.0.1:5054/t/cuddy-231", HUB)).toBeNull();
    expect(parseInternalHubLink("http://localhost:8558/t/cuddy-231", HUB)).toBeNull();
    expect(parseInternalHubLink("https://github.com/acme/app/pull/7", HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/deck`, HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/t/cuddy-231/files`, HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/chart`, HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/chrome/attachments/x.png`, HUB)).toBeNull();
    expect(parseInternalHubLink("/t/cuddy-231", HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/t/%E0%A4%A`, HUB)).toBeNull();
    expect(parseInternalHubLink("not a url", HUB)).toBeNull();
    expect(parseInternalHubLink(`${HUB}/t/cuddy-231`, null)).toBeNull();
  });

  test("Done today asks the hub for today's done tickets, never every done one", () => {
    expect(ticketQueryOf("cuddy", "done-today")).toEqual({ project: "cuddy", statuses: ["done"], period: "today" });
    expect(ticketQueryOf("cuddy", "queued", { cursor: "50", limit: 50 })).toEqual({ project: "cuddy", statuses: ["inbox", "refined"], cursor: "50", limit: 50 });
  });
});

describe("the Back stack", () => {
  test("push keeps where he was in the view he left; Back returns to it; the label names it; the overview stays", () => {
    const project: SeaRoute = { view: "project", project: "cuddy", filter: "blocked" };
    const ticket: SeaRoute = { view: "ticket", slug: "cuddy-231" };
    let stack = pushRoute([OVERVIEW], project, { scrollTop: 340, focus: '[data-sv-project="cuddy"]' });
    expect(backLabel(stack)).toBe("Back to Sea");
    stack = pushRoute(stack, ticket, { scrollTop: 120, focus: '[data-sv-ticket="cuddy-231"]' });
    expect(backLabel(stack)).toBe("Back to cuddy");
    expect(stack.map((e) => e.scrollTop)).toEqual([340, 120, 0]);
    stack = popRoute(stack);
    expect(stack.at(-1)).toEqual({ route: project, scrollTop: 120, focus: '[data-sv-ticket="cuddy-231"]', returnTab: null });
    expect(popRoute(popRoute(stack))).toEqual([{ ...OVERVIEW, scrollTop: 340, focus: '[data-sv-project="cuddy"]' }]);
    expect(backLabel([OVERVIEW])).toBeNull();
    // A filter picked changes the view in place, from its top.
    expect(replaceTop(stack, { ...project, filter: "doing" }).at(-1)).toMatchObject({ route: { filter: "doing" }, scrollTop: 0 });
    // A view opened from another tab goes back there.
    expect(backLabel(pushRoute([OVERVIEW], ticket, { scrollTop: 0, focus: null }, "threads"))).toBe("Back to Tasks");
    expect(backLabel(pushRoute(pushRoute([OVERVIEW], ticket, { scrollTop: 0, focus: null }), { view: "ticket", slug: "cuddy-229" }, { scrollTop: 0, focus: null }))).toBe("Back to cuddy-231");
  });

  test("the stack is bounded; the overview never drops off", () => {
    let stack = [OVERVIEW];
    for (let i = 0; i < 60; i++) stack = pushRoute(stack, { view: "ticket", slug: `t-${i}` }, { scrollTop: 0, focus: null });
    expect(stack.length).toBeLessThanOrEqual(24);
    expect(stack[0]!.route).toEqual({ view: "overview" });
    expect(stack.at(-1)!.route).toEqual({ view: "ticket", slug: "t-59" });
  });
});

// ── The views ───────────────────────────────────────────────────────────────

const projectModel = (over: Partial<ProjectViewModel> = {}): ProjectViewModel => ({
  project: "cuddy",
  filter: "open",
  counts: { open: 7, blocked: 1, doing: 2, review: 1, queued: 3, doneToday: 2 },
  list: { state: "ok", rows: [row("cuddy-228", "blocked", 2), row("cuddy-231", "in_progress", 3), row("cuddy-235", "inbox")], total: 7, nextCursor: "3", more: "idle" },
  connected: true,
  ...over,
});

describe("the project view", () => {
  test("its name and shipped today, the ticket route's five stops, the filter pills with counts, and ticket rows opening in the panel", () => {
    const out = projectViewHtml(projectModel());
    expect(out).toContain('<h2 class="pd-name">cuddy</h2>');
    expect(out).toContain('data-sv-filter="done-today"><span aria-hidden="true">✓</span> 2 shipped today</button>');
    expect([...out.matchAll(/<li class="rstop st-([a-z-]+)/g)].map((m) => m[1])).toEqual(["queued", "blocked", "doing", "review", "done-today"]);
    expect([...out.matchAll(/class="pd-pill[^"]*" data-sv-filter="([a-z-]+)" aria-pressed="(true|false)">([^<]+)<span class="tnum">(\d+)/g)].map((m) => [m[1], m[2], m[4]])).toEqual([
      ["open", "true", "7"],
      ["blocked", "false", "1"],
      ["doing", "false", "2"],
      ["review", "false", "1"],
      ["queued", "false", "3"],
      ["done-today", "false", "2"],
    ]);
    expect(out).toContain('<button type="button" class="pd-row" data-sv-ticket="cuddy-228" data-status="blocked"');
    expect(out).toContain('<span class="pd-threads">2 threads</span>');
    expect(out).toContain('<span class="pd-threads is-zero">0 threads</span>');
    expect(out).toContain("<span>7 open tickets</span><span>Most urgent first</span>");
    expect(out).toContain(">Show 4 more</button>");
    // Never an outward link.
    expect(out).not.toMatch(/href=|\/chart|\/t\//);
  });

  test("the filter shown is pressed on its pill and its route stop; Done today says so; loading, failing and empty states", () => {
    const done = projectViewHtml(projectModel({ filter: "done-today", list: { state: "ok", rows: [row("cuddy-201", "done")], total: 1, nextCursor: null, more: "idle" } }));
    expect(done).toContain('class="rstop st-done-today is-current"');
    expect(done).toMatch(/data-sv-filter="done-today" aria-pressed="true">Done today/);
    expect(done).toContain("<span>1 ticket done today</span><span>Newest first</span>");
    expect(done).not.toContain("data-sv-more");
    expect(projectViewHtml(projectModel({ list: { state: "loading" } }))).toContain("Loading tickets…");
    expect(projectViewHtml(projectModel({ list: { state: "error", error: "hub down" } }))).toMatch(/Couldn't read cuddy&#39;s tickets: hub down<\/p><button type="button" class="btn sm ghost" data-sv-retry>/);
    expect(projectViewHtml(projectModel({ filter: "blocked", list: { state: "ok", rows: [], total: 0, nextCursor: null, more: "idle" } }))).toContain("No blocked tickets.");
    // A registered project with no card: counts unknown until the list answers.
    const blank = projectViewHtml(projectModel({ counts: null, list: null, project: "notes-vault" }));
    expect(blank).toContain('<b class="rn tnum">–</b>');
    expect(blank).not.toContain("shipped today");
    expect(projectViewHtml(projectModel({ connected: false, list: null }))).toContain("Offline: connect to cuddy serve to read it.");
  });
});

const ticketModel = (over: Partial<TicketViewModel> = {}): TicketViewModel => {
  const blocked = task("tsk-1", { title: "Confirm the reply recipient", blockedReason: "Needs your choice: use the task's session or the attached one?", messages: [{ id: "m1", threadId: "tsk-1", author: "agent", body: "?", createdAt: NOW, authorLabel: null }, { id: "m2", threadId: "tsk-1", author: "user", body: "!", createdAt: NOW, authorLabel: null }], sessionId: "hc:t1" });
  const plan = [task("st-1", { source: "agent", status: "done", title: "Read the panel" }), task("st-2", { source: "agent", status: "doing", title: "Wire the stack", position: 1 })];
  return {
    slug: "cuddy-231",
    summary: { slug: "cuddy-231", title: "Keep ticket navigation inside the panel", status: "in_progress", project: "cuddy" },
    detail: { state: "ok", ticket: detail() },
    session: { key: "hc:t1", label: "nav agent", attachable: true, attached: false },
    bar: null,
    mine: [blocked],
    pending: [annotation("ann-1")],
    plan,
    recipients: new Map([["tsk-1", "nav agent [t1]"]]),
    ui: { descOpen: true, planOpen: false, unblockOpen: null, sending: null, drafts: new Map() },
    timeline: null,
    connected: true,
    now: NOW,
    ...over,
  };
};

describe("the ticket view", () => {
  test("its head: slug, status, title, project and age, and Attach terminal for its live session — never an outward Open link", () => {
    const out = ticketViewHtml(ticketModel());
    expect(out).toContain('<code class="td-slug">cuddy-231</code><span class="tstatus st-in_progress">Doing</span>');
    expect(out).toContain('<h2 class="td-title">Keep ticket navigation inside the panel</h2>');
    expect(out).toContain('<button type="button" class="td-project" data-sv-project="cuddy">cuddy</button>');
    expect(out).toContain("updated 3m ago");
    expect(out).toContain('<button type="button" class="sv-attach-term" data-sv-attach="hc:t1"');
    expect(out).not.toMatch(/href=|Open ↗|\/t\/cuddy/);
    expect(ticketViewHtml(ticketModel({ session: { key: "hc:t1", label: "nav agent", attachable: true, attached: true } }))).not.toContain("data-sv-attach");
    expect(ticketViewHtml(ticketModel({ session: null }))).not.toContain("Attach terminal");
    expect(ticketViewHtml(ticketModel({ session: { key: "run:9", label: "far", attachable: false, attached: false } }))).toMatch(/data-sv-attach="run:9" disabled/);
  });

  test("the description folds, counts its requirements, and leaves its Markdown to the DOM (no markup from the ticket in the string)", () => {
    const out = ticketViewHtml(ticketModel());
    expect(out).toMatch(/<details class="td-desc" data-sv-fold="desc" open>/);
    expect(out).toContain('<span class="sv-tier-meta">3 requirements</span>');
    expect(out).toContain('<div class="md-body td-md" data-sv-md="description"></div>');
    expect(out).toContain('<p class="td-field">Requirements</p><div class="md-body td-md" data-sv-md="requirements"></div>');
    expect(out).not.toContain("<strong>");
    expect(out).not.toContain('data-sv-md="story"');
    expect(out).toContain('data-sv-ticket="cuddy-229"');
    expect(requirementCount("one line\nanother")).toBe(2);
    expect(requirementCount("Intro\n1. first\n2) second")).toBe(2);
    expect(ticketViewHtml(ticketModel({ ui: { ...ticketModel().ui, descOpen: false } }))).toMatch(/<details class="td-desc" data-sv-fold="desc">/);
  });

  test("his pins and tasks: the blocked one first with its reason and Reply & Unblock, pending pins, and the agent's plan folded with its tally", () => {
    const out = ticketViewHtml(ticketModel());
    expect(out).toContain('<span class="sv-tier-meta">2 items<span class="sv-dot" aria-hidden="true">·</span>1 blocked</span>');
    expect(out).toContain('<article class="td-item is-blocked" data-sv-task="tsk-1">');
    expect(out).toContain('<p class="td-reason">Needs your choice: use the task&#39;s session or the attached one?</p>');
    expect(out).toContain("2 replies");
    expect(out).toContain('data-sv-unblock="tsk-1">Reply &amp; Unblock</button>');
    expect(out).toContain('<span class="tbadge is-pending">Pending annotation</span>');
    expect(out).toContain("“The tabs should stay visible at every level.”");
    expect(out).toMatch(/<details class="td-plan" data-sv-fold="plan">/);
    expect(out).toContain("Agent plan (2)");
    expect(out).toContain("1 complete<span class=\"sv-dot\" aria-hidden=\"true\">·</span>1 active");
    expect(out).toContain('<div data-sv-loop-slot></div>');
    // Its reply form says whom it reaches; Send waits for words.
    const open = ticketViewHtml(ticketModel({ ui: { ...ticketModel().ui, unblockOpen: "tsk-1" } }));
    expect(open).toContain("Sends to <b>nav agent [t1]</b>");
    expect(open).toMatch(/data-sv-unblock-send="tsk-1" disabled>Reply &amp; Unblock/);
    const typed = ticketViewHtml(ticketModel({ ui: { ...ticketModel().ui, unblockOpen: "tsk-1", drafts: new Map([["tsk-1", "Use <the task's>"]]) } }));
    expect(typed).toContain(">Use &lt;the task&#39;s&gt;</textarea>");
    expect(typed).toMatch(/data-sv-unblock-send="tsk-1">Reply &amp; Unblock/);
  });

  test("ticketTaskItems: his open items, blocked first; the agent's plan in order; nothing from another ticket", () => {
    const items = ticketTaskItems(
      [
        task("a", { position: 0 }),
        task("b", { position: 1, blockedReason: "why" }),
        task("c", { status: "done" }),
        task("d", { source: "agent", position: 2 }),
        task("e", { source: "agent", position: 1 }),
        task("f", { ticketSlug: "other-1" }),
        task("g", { kind: "element", position: 2 }),
      ],
      "cuddy-231",
    );
    expect(items.mine.map((t) => t.id)).toEqual(["b", "a", "g"]);
    expect(items.plan.map((t) => t.id)).toEqual(["e", "d"]);
  });

  test("replyRecipient: the task's own session, else its ticket's one live agent — never the tab's attached chat", () => {
    const own = session({ key: "hc:t7", ticketSlug: "other-1" });
    const ticketAgent = session({ key: "hc:t1" });
    const attachedElsewhere = session({ key: "hc:t9", ticketSlug: "unrelated-1" });
    const sessions = [own, ticketAgent, attachedElsewhere];
    expect(replyRecipient({ sessionId: "hc:t7", ticketSlug: "cuddy-231" }, sessions)?.key).toBe("hc:t7");
    expect(replyRecipient({ sessionId: null, ticketSlug: "cuddy-231" }, sessions)?.key).toBe("hc:t1");
    expect(replyRecipient({ sessionId: "hc:gone", ticketSlug: "cuddy-231" }, sessions)).toBeNull();
    expect(replyRecipient({ sessionId: null, ticketSlug: "cuddy-231" }, [...sessions, session({ key: "hc:t8" })])).toBeNull();
    expect(replyRecipient({ sessionId: null, ticketSlug: "unrelated-2" }, sessions)).toBeNull();
  });
});

// ── Mounted ─────────────────────────────────────────────────────────────────

const GLOBALS = ["document", "window", "Element", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement", "HTMLInputElement", "HTMLFormElement"] as const;
const saved: Record<string, unknown> = {};
const tick = () => new Promise((r) => setTimeout(r, 0));

interface Pending {
  req: PanelHubRequest;
  resolve(res: unknown): void;
}

/** The scroll column: never laid out, so its scrollTop is only what the view sets. */
type ScrollRoot = FakeElement & { scrollTop: number };

interface Harness {
  doc: FakeDocument;
  root: ScrollRoot;
  nav: SeaNav;
  asked: Pending[];
  attached: string[];
  shown: string[];
  toasts: [string, string][];
  /** Every view the stack moved to, as onRouteChange told it. */
  moved: SeaRoute[];
  render(sea?: ChromeSeaSnapshot, over?: Partial<SeaNavContext>): void;
  q(sel: string): FakeElement | null;
  /** Answer the oldest request of `type` still waiting (the newest with `newest`). */
  answer(type: PanelHubRequest["type"], res: Record<string, unknown>, newest?: boolean): Promise<void>;
  /** His press ends: the window's pointerup. */
  pointerUp(): Promise<void>;
  pending(type: PanelHubRequest["type"]): PanelHubRequest[];
}

const list = (rows: ChromeTicketRow[], over: Partial<ChromeTicketList> = {}): Record<string, unknown> => ({
  ok: true,
  tickets: rows,
  total: rows.length,
  nextCursor: null,
  counts: { open: 7, blocked: 1, doing: 2, review: 1, queued: 3, doneToday: 2 },
  ...over,
});

/** An event at `target` as it reaches `root`'s listeners, bubbling. */
function emit(root: FakeElement, type: string, target: FakeElement, init: Partial<FakeEvent> = {}): FakeEvent {
  const e = Object.assign(new FakeEvent(type), init, { target });
  for (const fn of root.listeners.get(type) ?? []) fn(e);
  return e;
}

describe("the Sea tab mounted: drilling down and back", () => {
  let h: Harness;

  beforeEach(() => {
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    h?.nav.destroy();
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  });

  function mount(over: Partial<SeaNavDeps> = {}): Harness {
    const doc = new FakeDocument(`<section class="sea-pane"><div class="sea-scroll" data-sea-root></div></section>`, {});
    const windowListeners = new Map<string, (() => void)[]>();
    Object.assign(globalThis, {
      document: doc,
      window: {
        addEventListener: (type: string, fn: () => void) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
        removeEventListener: (type: string, fn: () => void) => windowListeners.set(type, (windowListeners.get(type) ?? []).filter((x) => x !== fn)),
      },
      Element: FakeElement,
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: class {},
      HTMLInputElement: class {},
      HTMLFormElement: class {},
    });
    const root = doc.querySelector("[data-sea-root]") as ScrollRoot;
    const asked: Pending[] = [];
    const attached: string[] = [];
    const shown: string[] = [];
    const toasts: [string, string][] = [];
    const moved: SeaRoute[] = [];
    const nav = mountSeaNav(root as never, {
      ask: (req) => new Promise((resolve) => asked.push({ req, resolve: resolve as (r: unknown) => void })) as never,
      attach: (key) => void attached.push(key),
      mapProject: () => {},
      focusTabs: () => {},
      groupTabs: () => {},
      showTab: (tab) => void shown.push(tab),
      toast: (tone, text) => void toasts.push([tone, text]),
      onRouteChange: (r) => void moved.push(r),
      now: () => NOW,
      ...over,
    });
    const ctx: SeaNavContext = {
      connected: true,
      attachedKey: "hc:t9",
      attachable: new Set(["hc:t1", "hc:t2", "run:4"]),
      mapping: new Set(),
      openTabs: noTabs,
      projects: [],
      sessions: [session({ key: "hc:t1" }), session({ key: "hc:t9", ticketSlug: "unrelated-1", name: "the tab's agent" })],
      tickets: [{ slug: "cuddy-231", title: "Keep ticket navigation inside the panel", status: "in_progress", project: "cuddy" }],
      tasks: [task("tsk-1", { title: "Confirm the reply recipient", blockedReason: "Which session?" })],
      annotations: [annotation("ann-1")],
      loops: {},
    };
    let last = { sea: snapshot(), ctx };
    h = {
      doc,
      root,
      nav,
      asked,
      attached,
      shown,
      toasts,
      moved,
      render(sea = last.sea, over = {}) {
        last = { sea, ctx: { ...last.ctx, ...over } };
        nav.render(last.sea, last.ctx);
      },
      q: (sel) => doc.querySelector(sel),
      pending: (type) => asked.filter((p) => p.req.type === type).map((p) => p.req),
      async pointerUp() {
        for (const fn of windowListeners.get("pointerup") ?? []) fn();
        await tick();
      },
      async answer(type, res, newest = false) {
        const i = newest ? asked.findLastIndex((p) => p.req.type === type) : asked.findIndex((p) => p.req.type === type);
        if (i < 0) throw new Error(`nothing asked of ${type}`);
        const [p] = asked.splice(i, 1);
        p!.resolve({ type: `${type}_RESULT`, requestId: p!.req.requestId, ...res });
        await tick();
      },
    };
    h.render();
    return h;
  }

  test("a project card opens its view; a filter, a ticket, then Back returns to the same filter, scroll and control — and nothing rebinds the tab", async () => {
    const { q, root } = mount();
    expect(q(".sv-backbar")!.hidden).toBe(true);
    expect(q(".sv-summary")).not.toBeNull();

    q('.proj-name [data-sv-project="cuddy"]')!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "open" });
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ project: "cuddy", statuses: ["inbox", "refined", "in_progress", "blocked", "in_review"], limit: 50 })]);
    expect(q(".sv-back")!.textContent).toContain("Back to Sea");
    // The card's counts show at once, before the list answers.
    expect(q('.pd-pill[data-sv-filter="queued"] .tnum')!.textContent).toBe("3");
    expect(q(".sv-quiet")!.textContent).toBe("Loading tickets…");
    await h.answer("TICKETS_LIST", list([row("cuddy-231", "in_progress", 3), row("cuddy-235", "inbox")]));
    expect(h.doc.querySelectorAll(".pd-row").length).toBe(2);

    q('.pd-pill[data-sv-filter="blocked"]')!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "blocked" });
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ statuses: ["blocked"] })]);
    await h.answer("TICKETS_LIST", list([row("cuddy-228", "blocked", 2)], { total: 1 }));
    expect(q('.pd-pill[data-sv-filter="blocked"]')!.getAttribute("aria-pressed")).toBe("true");

    root.scrollTop = 420;
    const rowBtn = q('.pd-row[data-sv-ticket="cuddy-228"]')!;
    rowBtn.focus();
    rowBtn.click();
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-228" });
    expect(root.scrollTop).toBe(0);
    expect(h.pending("TICKET_GET")).toEqual([expect.objectContaining({ slug: "cuddy-228" })]);
    expect(q(".sv-back")!.textContent).toContain("Back to cuddy");

    q(".sv-back")!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "blocked" });
    expect(root.scrollTop).toBe(420);
    expect(h.doc.activeElement?.getAttribute("data-sv-ticket")).toBe("cuddy-228");
    // Back drew the list it had at once (so his place holds), and reads it again behind it.
    expect(h.doc.querySelectorAll(".pd-row").map((r) => r.getAttribute("data-sv-ticket"))).toEqual(["cuddy-228"]);
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ statuses: ["blocked"], limit: 50 })]);
    expect(q('.pd-pill[data-sv-filter="blocked"]')!.getAttribute("aria-pressed")).toBe("true");
    await h.answer("TICKETS_LIST", list([row("cuddy-228", "blocked", 2)], { total: 1 }));
    expect(root.scrollTop).toBe(420);

    q(".sv-back")!.click();
    expect(h.nav.route()).toEqual({ view: "overview" });
    expect(q(".sv-backbar")!.hidden).toBe(true);
    // Browsing never rebinds the tab's session.
    expect(h.attached).toEqual([]);
  });

  test("counts, shipped today and the priority ticket on a card open the matching filter or ticket; a quiet row opens its project", async () => {
    const { q } = mount();
    q('.pcount[data-sv-project="cuddy"][data-sv-filter="queued"]')!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "queued" });
    q(".sv-back")!.click();
    q('.proj-shipped[data-sv-project="cuddy"]')!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "done-today" });
    expect(h.pending("TICKETS_LIST").at(-1)).toMatchObject({ statuses: ["done"], period: "today" });
    q(".sv-back")!.click();
    q('.proj-top[data-sv-ticket="cuddy-231"]')!.click();
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-231" });
    q(".sv-back")!.click();
    q('.proj-quiet[data-sv-project="notes-vault"]')!.click();
    expect(h.nav.route()).toEqual({ view: "project", project: "notes-vault", filter: "open" });
    expect(q('.rn')!.textContent).toBe("–");
    expect(h.attached).toEqual([]);
  });

  test("the Side Panel's ticket view has no Timeline and never reads one: it stays lean", async () => {
    const { q } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    expect(q("[data-td-timeline]")).toBeNull();
    expect(h.pending("INSIGHTS_TICKET")).toEqual([]);
  });

  test("the full tab's Timeline: folded and unread at first; unfolding reads it, and kept per ticket, unfolding again shows it at once while Refresh, a changed ticket or a fresh unfolding read it again behind it, the stale answer dropped", async () => {
    const { q, root } = mount({ showTimeline: true });
    (globalThis as Record<string, unknown>).HTMLDetailsElement = FakeElement;
    const fold = () => q("[data-td-timeline]")!;
    const unfold = (open: boolean) => {
      const d = fold();
      d.open = open;
      emit(root, "toggle", d);
    };
    const run = { kind: "run", at: NOW - 60 * 60_000, endAt: null, actor: "agent", runId: 4, ref: "claude", label: "claude run, live" };
    const step = { kind: "loop", at: NOW - 30 * 60_000, endAt: null, actor: "you", runId: null, ref: "build", label: "Went back to build" };

    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    expect(fold().open).toBe(false);
    expect(h.pending("INSIGHTS_TICKET")).toEqual([]);

    unfold(true);
    expect(h.pending("INSIGHTS_TICKET")).toEqual([expect.objectContaining({ slug: "cuddy-231" })]);
    expect(q(".tl-body")!.textContent).toContain("Loading the timeline…");
    await h.answer("INSIGHTS_TICKET", { ok: true, slug: "cuddy-231", timeline: [run] });
    expect(fold().open).toBe(true);
    expect(h.doc.querySelectorAll(".tl-item").map((li) => li.getAttribute("data-kind"))).toEqual(["run"]);
    expect(q('.tl-item[data-kind="run"] .tl-span')!.textContent).toBe("ongoing");

    // A redraw recreating it open fires toggle again: no second read.
    unfold(true);
    expect(h.pending("INSIGHTS_TICKET")).toEqual([]);
    // Folded and unfolded again: what was read shows at once, read again behind it; unfolding while that read is out asks nothing more.
    unfold(false);
    unfold(true);
    expect(h.doc.querySelectorAll(".tl-item").length).toBe(1);
    expect(q("[data-td-timeline-refresh]")!.textContent).toBe("Refreshing…");
    unfold(false);
    unfold(true);
    expect(h.pending("INSIGHTS_TICKET")).toHaveLength(1);
    await h.answer("INSIGHTS_TICKET", { ok: true, slug: "cuddy-231", timeline: [run] });

    // Refresh reads again behind the items; the ticket changing on the hub reads again too; the older answer, landing last, is dropped.
    q("[data-td-timeline-refresh]")!.click();
    expect(q("[data-td-timeline-refresh]")!.disabled).toBe(true);
    expect(h.doc.querySelectorAll(".tl-item").length).toBe(1);
    h.render(undefined, { tickets: [{ slug: "cuddy-231", title: "Renamed on the hub", status: "in_progress", project: "cuddy" }] });
    expect(h.pending("INSIGHTS_TICKET")).toHaveLength(2);
    await h.answer("INSIGHTS_TICKET", { ok: true, slug: "cuddy-231", timeline: [run, step] }, true);
    await h.answer("INSIGHTS_TICKET", { ok: true, slug: "cuddy-231", timeline: [] });
    expect(h.doc.querySelectorAll(".tl-item").map((li) => li.getAttribute("data-kind"))).toEqual(["run", "loop"]);

    // A refresh the hub refuses keeps what was read and says so.
    q("[data-td-timeline-refresh]")!.click();
    await h.answer("INSIGHTS_TICKET", { ok: false, error: "hub busy" });
    expect(h.doc.querySelectorAll(".tl-item").length).toBe(2);
    expect(h.toasts.at(-1)).toEqual(["warn", "Couldn't refresh cuddy-231's timeline: hub busy"]);

    // Another ticket: its own fold, folded; its first read refused shows why, and Try again reads it again.
    h.nav.open({ view: "ticket", slug: "cuddy-228" });
    expect(fold().open).toBe(false);
    unfold(true);
    await h.answer("INSIGHTS_TICKET", { ok: false, error: 'No ticket with slug "cuddy-228".' });
    expect(q(".tl-body .sv-error")!.textContent).toContain('Couldn\'t read the timeline: No ticket with slug "cuddy-228".');
    // The redraw that shows the error recreates the fold open: that toggle is no unfolding of his, so no read loop.
    unfold(true);
    expect(h.pending("INSIGHTS_TICKET")).toEqual([]);
    q("[data-td-timeline-retry]")!.click();
    expect(h.pending("INSIGHTS_TICKET")).toEqual([expect.objectContaining({ slug: "cuddy-228" })]);
    await h.answer("INSIGHTS_TICKET", { ok: true, slug: "cuddy-228", timeline: [] });
    expect(q(".tl-body")!.textContent).toContain("Nothing on this ticket's timeline yet");

    // Back on the first ticket: still unfolded, drawn at once from what was kept, and read again behind it.
    q(".sv-back")!.click();
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-231" });
    expect(fold().open).toBe(true);
    expect(h.doc.querySelectorAll(".tl-item").length).toBe(2);
    expect(h.pending("INSIGHTS_TICKET")).toEqual([expect.objectContaining({ slug: "cuddy-231" })]);
  });

  test("the ticket view: Markdown drawn as DOM, his tasks from the pushed state; a push redraws it in place without leaving it", async () => {
    const { q } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    expect(q(".td-title")!.textContent).toBe("Keep ticket navigation inside the panel");
    await h.answer("TICKET_GET", { ok: true, ticket: detail({ description: "Browse **without leaving** <script>x</script>" }) });
    const md = q('[data-sv-md="description"]')!;
    expect(md.querySelector("strong")!.textContent).toBe("without leaving");
    expect(md.querySelector("script")).toBeNull();
    expect(md.textContent).toContain("<script>x</script>");
    expect(q('[data-sv-task="tsk-1"] .td-reason')!.textContent).toBe("Which session?");
    expect(q('[data-sv-annotation="ann-1"]')).not.toBeNull();

    // A push: the task unblocked elsewhere, the sea moved on. Still this ticket, nothing read again.
    h.render(snapshot({ at: NOW + 5_000 }), { tasks: [task("tsk-1", { title: "Confirm the reply recipient" })] });
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-231" });
    expect(q('[data-sv-task="tsk-1"] .td-reason')).toBeNull();
    expect(h.pending("TICKET_GET")).toEqual([]);
    // Its status changed on the hub: read again, still in place.
    h.render(snapshot(), { tickets: [{ slug: "cuddy-231", title: "Keep ticket navigation inside the panel", status: "in_review", project: "cuddy" }] });
    expect(h.pending("TICKET_GET")).toEqual([expect.objectContaining({ slug: "cuddy-231" })]);
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-231" });
  });

  test("a pin triaged since ticket.get answered never comes back: the pushed lists, not the read copy, are drawn", async () => {
    const { q } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail({ annotations: [annotation("ann-1")], tasks: [task("tsk-1", { blockedReason: "Which session?" })] }) });
    expect(q('[data-sv-annotation="ann-1"]')).not.toBeNull();
    // Its agent triaged it and the task was answered: the next push carries neither.
    h.render(snapshot(), { annotations: [], tasks: [] });
    expect(q('[data-sv-annotation="ann-1"]')).toBeNull();
    expect(q('[data-sv-task="tsk-1"]')).toBeNull();
    expect(q(".td-mine .sv-quiet")!.textContent).toBe("Nothing open of yours on cuddy-231.");
  });

  test("a push that changes a project's counts reads its list again without moving him off its filter", async () => {
    const { q } = mount();
    h.nav.open({ view: "project", project: "cuddy", filter: "review" });
    await h.answer("TICKETS_LIST", list([row("cuddy-224", "in_review")], { total: 1 }));
    h.render(snapshot({ at: NOW + 1 }));
    expect(h.pending("TICKETS_LIST")).toEqual([]);
    const busier = snapshot();
    busier.projects[0] = { ...busier.projects[0]!, counts: { ...busier.projects[0]!.counts, inReview: 2 } };
    h.render(busier);
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "review" });
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ statuses: ["in_review"] })]);
    // The old rows stay until the new ones land.
    expect(h.doc.querySelectorAll(".pd-row").length).toBe(1);
    await h.answer("TICKETS_LIST", list([row("cuddy-224", "in_review"), row("cuddy-240", "in_review")], { total: 2 }));
    expect(h.doc.querySelectorAll(".pd-row").length).toBe(2);
    expect(q('.pd-pill[data-sv-filter="review"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  test("a push held during his press never pulls Reply & Unblock from under it; it lands once the press ends", async () => {
    const { q, root } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    q('[data-sv-unblock="tsk-1"]')!.click();
    const input = q('[data-sv-unblock-input="tsk-1"]')!;
    input.value = "The task's own session.";
    emit(root, "input", input);
    const send = q('[data-sv-unblock-send="tsk-1"]')!;
    // He presses Send; a push renames the task before the click lands.
    root.fire("pointerdown");
    h.render(snapshot(), { tasks: [task("tsk-1", { title: "Confirm the reply recipient (renamed)", blockedReason: "Which session?" })] });
    expect(root.contains(send)).toBe(true);
    expect(q('[data-sv-task="tsk-1"] .td-item-title')!.textContent).toBe("Confirm the reply recipient");
    emit(root, "submit", q('[data-sv-unblock-form="tsk-1"]')!);
    expect(h.pending("TASK_UNBLOCK_REPLY")).toEqual([expect.objectContaining({ taskId: "tsk-1", body: "The task's own session." })]);
    await h.pointerUp();
    expect(q('[data-sv-task="tsk-1"] .td-item-title')!.textContent).toBe("Confirm the reply recipient (renamed)");
  });

  test("any edit to a ticket pushed in its summary rereads its list (a queued ticket renamed) and its view (a description edited)", async () => {
    mount();
    h.nav.open({ view: "project", project: "cuddy", filter: "queued" });
    await h.answer("TICKETS_LIST", list([row("cuddy-235", "inbox")], { total: 1 }));
    const tickets = [{ slug: "cuddy-231", title: "Keep ticket navigation inside the panel", status: "in_progress", project: "cuddy", updatedAt: NOW - 1 }];
    h.render(snapshot(), { tickets });
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ statuses: ["inbox", "refined"] })]);
    await h.answer("TICKETS_LIST", list([row("cuddy-235", "inbox")], { total: 1 }));
    // Its card's counts and active tickets are the same; only the queued ticket's summary moved.
    h.render(snapshot(), { tickets: [...tickets, { slug: "cuddy-235", title: "Restore filters (renamed)", status: "inbox", project: "cuddy", updatedAt: NOW }] });
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ statuses: ["inbox", "refined"] })]);
    await h.answer("TICKETS_LIST", list([{ ...row("cuddy-235", "inbox"), title: "Restore filters (renamed)" }], { total: 1 }));
    expect(h.q(".pd-row-title")!.textContent).toBe("Restore filters (renamed)");

    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    // The same status and title, a new description: its updatedAt says so.
    h.render(snapshot(), { tickets: [{ ...tickets[0]!, updatedAt: NOW + 60_000 }] });
    expect(h.pending("TICKET_GET")).toEqual([expect.objectContaining({ slug: "cuddy-231" })]);
    await h.answer("TICKET_GET", { ok: true, ticket: detail({ description: "A *new* overview." }) });
    expect(h.q('[data-sv-md="description"] em')!.textContent).toBe("new");
  });

  test("a refresh that overtakes Show more and fails leaves Show more offered again, never stuck loading", async () => {
    const { q } = mount();
    h.nav.open({ view: "project", project: "cuddy", filter: "open" });
    await h.answer("TICKETS_LIST", list([row("a-1", "blocked"), row("a-2", "in_progress")], { total: 3, nextCursor: "2" }));
    q("[data-sv-more]")!.click();
    expect(q("[data-sv-more]")!.disabled).toBe(true);
    const busier = snapshot();
    busier.projects[0] = { ...busier.projects[0]!, counts: { ...busier.projects[0]!.counts, inReview: 3 } };
    h.render(busier);
    expect(h.pending("TICKETS_LIST")).toHaveLength(2);
    await h.answer("TICKETS_LIST", { ok: false, error: "hub busy" }, true);
    // The overtaken page's answer is stale: dropped.
    await h.answer("TICKETS_LIST", list([row("a-3", "inbox")], { total: 3 }));
    expect(h.doc.querySelectorAll(".pd-row").length).toBe(2);
    expect(q("[data-sv-more]")!.disabled).toBe(false);
    expect(q("[data-sv-more]")!.textContent).toBe("Show 1 more");
    expect(h.toasts.at(-1)).toEqual(["warn", "Couldn't refresh cuddy's tickets: hub busy"]);
  });

  test("a refresh rereads every row he loaded, past one answer's 200, a page at a time", async () => {
    mount();
    h.nav.open({ view: "project", project: "cuddy", filter: "open" });
    const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => row(`t-${from + i}`, "inbox"));
    await h.answer("TICKETS_LIST", list(many(0, 250), { total: 300, nextCursor: "250" }));
    const busier = snapshot();
    busier.projects[0] = { ...busier.projects[0]!, counts: { ...busier.projects[0]!.counts, todo: 9 } };
    h.render(busier);
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ limit: 200 })]);
    expect("cursor" in h.pending("TICKETS_LIST")[0]!).toBe(false);
    await h.answer("TICKETS_LIST", list(many(0, 200), { total: 300, nextCursor: "200" }));
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ cursor: "200", limit: 50 })]);
    await h.answer("TICKETS_LIST", list(many(200, 50), { total: 300, nextCursor: "250" }));
    expect(h.doc.querySelectorAll(".pd-row").length).toBe(250);
    expect(h.q("[data-sv-more]")!.textContent).toBe("Show 50 more");
  });

  test("Show more appends the next page from its cursor; a failed read offers Try again", async () => {
    const { q } = mount();
    h.nav.open({ view: "project", project: "cuddy", filter: "open" });
    await h.answer("TICKETS_LIST", list([row("a-1", "blocked"), row("a-2", "in_progress")], { total: 3, nextCursor: "2" }));
    q("[data-sv-more]")!.click();
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ cursor: "2", limit: 50 })]);
    await h.answer("TICKETS_LIST", list([row("a-3", "inbox")], { total: 3, nextCursor: null }));
    expect(h.doc.querySelectorAll(".pd-row").map((r) => r.getAttribute("data-sv-ticket"))).toEqual(["a-1", "a-2", "a-3"]);
    expect(q("[data-sv-more]")).toBeNull();

    h.nav.open({ view: "project", project: "data-hub", filter: "open" });
    await h.answer("TICKETS_LIST", { ok: false, error: "the hub refused" });
    expect(q(".sv-error")!.textContent).toContain("the hub refused");
    q("[data-sv-retry]")!.click();
    expect(h.pending("TICKETS_LIST")).toEqual([expect.objectContaining({ project: "data-hub" })]);
  });

  test("only an explicit Attach rebinds: Attach terminal on the ticket view, Attach on a live row — browsing, Back and filters never do", async () => {
    const { q } = mount();
    q('.ctx-ticket[data-sv-ticket="cuddy-231"]')!.click();
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    q('.td-project[data-sv-project="cuddy"]')!.click();
    q('.pd-pill[data-sv-filter="doing"]')!.click();
    q(".sv-back")!.click();
    q(".sv-back")!.click();
    expect(h.nav.route()).toEqual({ view: "overview" });
    expect(h.attached).toEqual([]);

    q('.ctx-ticket[data-sv-ticket="cuddy-231"]')!.click();
    q('.sv-attach-term[data-sv-attach="hc:t1"]')!.click();
    expect(h.attached).toEqual(["hc:t1"]);
    q(".sv-back")!.click();
    q('.sv-attach[data-sv-attach="hc:t2"]')!.click();
    expect(h.attached).toEqual(["hc:t1", "hc:t2"]);
  });

  test("Reply & Unblock from a ticket's view goes to the task's own session: no sessionId sent, never the tab's attached agent", async () => {
    const { q, root } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    q('[data-sv-unblock="tsk-1"]')!.click();
    const input = q('[data-sv-unblock-input="tsk-1"]')!;
    expect(q(".td-recipient")!.textContent).toBe("Sends to nav agent [t1]");
    input.value = "Use the task's own session.";
    emit(root, "input", input);
    expect(q('[data-sv-unblock-send="tsk-1"]')!.disabled).toBe(false);
    emit(root, "submit", q('[data-sv-unblock-form="tsk-1"]')!);
    const sent = h.pending("TASK_UNBLOCK_REPLY");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ taskId: "tsk-1", body: "Use the task's own session." });
    expect("sessionId" in sent[0]!).toBe(false);
    await h.answer("TASK_UNBLOCK_REPLY", { ok: true, delivery: "sent" });
    expect(h.toasts.at(-1)).toEqual(["info", "Replied and unblocked — sent to nav agent [t1]."]);
    expect(q("[data-sv-unblock-form]")).toBeNull();
    expect(h.attached).toEqual([]);
  });

  test("onRouteChange tells every move (open, filter, Back by the bar or by back(), a new root) and none that stays put; back() keeps his place as the bar does", async () => {
    const { q, root, moved } = mount();
    q('.proj-name [data-sv-project="cuddy"]')!.click();
    // The same view again moves nothing.
    h.nav.open({ view: "project", project: "cuddy", filter: "open" });
    q('.pd-pill[data-sv-filter="blocked"]')!.click();
    q('.pd-pill[data-sv-filter="blocked"]')!.click();
    await h.answer("TICKETS_LIST", list([row("cuddy-228", "blocked", 2)], { total: 1 }), true);
    root.scrollTop = 300;
    q('.pd-row[data-sv-ticket="cuddy-228"]')!.click();
    expect(moved).toEqual([
      { view: "project", project: "cuddy", filter: "open" },
      { view: "project", project: "cuddy", filter: "blocked" },
      { view: "ticket", slug: "cuddy-228" },
    ]);

    // back(), as the browser's Back calls it: the project again, on the filter and scroll he left.
    h.nav.back();
    expect(h.nav.route()).toEqual({ view: "project", project: "cuddy", filter: "blocked" });
    expect(root.scrollTop).toBe(300);
    expect(moved.at(-1)).toEqual({ view: "project", project: "cuddy", filter: "blocked" });
    // The bar's Back: the Sea; at the bottom of the stack back() does nothing and says nothing.
    q(".sv-back")!.click();
    expect(h.nav.route()).toEqual({ view: "overview" });
    const told = moved.length;
    h.nav.back();
    expect(moved.length).toBe(told);
    expect(h.nav.stack()).toHaveLength(1);

    h.nav.setRoot({ view: "ticket", slug: "cuddy-231" });
    h.nav.setRoot({ view: "ticket", slug: "cuddy-231" });
    expect(moved.slice(told)).toEqual([{ view: "ticket", slug: "cuddy-231" }]);
  });

  test("opened from another tab, Back returns there", async () => {
    const { q } = mount();
    h.nav.open({ view: "ticket", slug: "cuddy-231" }, "threads");
    expect(q(".sv-back")!.textContent).toContain("Back to Tasks");
    q(".sv-back")!.click();
    expect(h.shown).toEqual(["threads"]);
    expect(h.nav.route()).toEqual({ view: "overview" });
  });

  test("setRoot roots directly on a Ticket Workspace's ticket with no Back bar; drilling down returns to it", async () => {
    const { q } = mount();
    h.nav.setRoot({ view: "ticket", slug: "cuddy-231" });
    await h.answer("TICKET_GET", { ok: true, ticket: detail() });
    expect(q(".sv-back")).toBeNull();
    expect(q('.sv-ticket[data-slug="cuddy-231"]')).not.toBeNull();
    q('[data-sv-project="cuddy"]')!.click();
    await h.answer("TICKETS_LIST", list([row("cuddy-231", "blocked")]));
    expect(q(".sv-back")!.textContent).toContain("Back to cuddy-231");
    q(".sv-back")!.click();
    expect(q(".sv-back")).toBeNull();
    expect(h.nav.route()).toEqual({ view: "ticket", slug: "cuddy-231" });
  });
});

describe("interceptHubLinks: hub links anywhere in the panel open in it", () => {
  test("a plain click on a /t/ or /chart link on the hub opens the panel view; a modified click, another link, or another origin is left alone", () => {
    const doc = new FakeDocument(
      `<a id="ticket" href="${HUB}/t/cuddy-231" target="_blank">cuddy-231</a><a id="chart" href="${HUB}/chart?project=cuddy&amp;status=done"><span id="inner">cuddy</span></a><a id="app" href="http://localhost:5054/plan">Open page</a><a id="gh" href="https://github.com/acme/app/pull/7">PR</a>`,
      {},
    );
    const savedElement = (globalThis as Record<string, unknown>).Element;
    (globalThis as Record<string, unknown>).Element = FakeElement;
    try {
      const opened: SeaRoute[] = [];
      const stop = interceptHubLinks(doc as never, () => HUB, (r) => void opened.push(r));
      const click = (id: string, init: Partial<FakeEvent> = {}) => doc.dispatch("click", doc.getElementById(id)!, init);
      expect(click("ticket").defaultPrevented).toBe(true);
      expect(click("inner").defaultPrevented).toBe(true);
      expect(click("app").defaultPrevented).toBe(false);
      expect(click("gh").defaultPrevented).toBe(false);
      expect(click("ticket", { metaKey: true }).defaultPrevented).toBe(false);
      expect(click("ticket", { button: 1 }).defaultPrevented).toBe(false);
      expect(opened).toEqual([
        { view: "ticket", slug: "cuddy-231" },
        { view: "project", project: "cuddy", filter: "done-today" },
      ]);
      stop();
      expect(click("ticket").defaultPrevented).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).Element = savedElement;
    }
  });
});
