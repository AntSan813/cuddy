/**
 * The Side Panel's Sea tab overview (extension/src/sea-view.ts, acme-196,
 * redesigned in tsk-bc2aef): the tab badge, and the markup it draws from a
 * ChromeSeaSnapshot — the summary in one unit per figure, Live now with the
 * Harbor under it, then the portfolio; Attach, Attached and Unavailable, the
 * one-change project picker, machine icons with their hover names, and
 * everything the hub said escaped; and the pills that bring a
 * chat's or project's open tab forward, and Group tabs. The project and
 * ticket views are tests/chrome-sea-nav.test.ts's.
 */
import { describe, expect, test } from "bun:test";
import { seaCounts, seaTabBadge, seaViewHtml, type SeaViewContext } from "../extension/src/sea-view";
import { openTabIndex, type OpenTabIndex } from "../extension/src/tab-focus";
import type { ChromeSeaProject, ChromeSeaSession, ChromeSeaSnapshot, ChromeTab } from "../src/core/chrome-protocol";

const machineSessionFixture = (over: Partial<ChromeSeaSession>): ChromeSeaSession => ({
  key: "hc:t0",
  target: "t0",
  name: "chat",
  project: null,
  harness: "claude",
  letter: "C",
  machine: "dev-server",
  machineIconKind: "home",
  machineTitle: "dev-server (home machine)",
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

const project = (over: Partial<ChromeSeaProject> = {}): ChromeSeaProject => ({
  key: "project:cuddy",
  slug: "cuddy",
  name: "cuddy",
  chartHref: "/chart?project=cuddy",
  counts: { todo: 4, ready: 2, inProgress: 1, inReview: 1, blocked: 0, doneToday: 3 },
  activeTickets: [
    { slug: "acme-196", title: "Side Panel Sea tab", status: "in_progress", waiting: 0 },
    { slug: "acme-197", title: "Chart polish", status: "in_review", waiting: 0 },
    { slug: "acme-198", title: "Peek pager", status: "in_progress", waiting: 2 },
    { slug: "acme-199", title: "Fourth ticket", status: "in_progress", waiting: 0 },
  ],
  activeBoats: [{ key: "hc:t1", name: "Side Panel Sea tab", status: "sailing", stage: "in_progress", harness: "claude", letter: "C" }],
  threadCount: 3,
  readyThreadCount: 1,
  ...over,
});

const snapshot = (over: Partial<ChromeSeaSnapshot> = {}): ChromeSeaSnapshot => ({
  at: 0,
  summary: { waiting: 1, sailing: 1, anchored: 2, shippedToday: 3 },
  liveNow: [machineSessionFixture({ key: "hc:t1", target: "t1", name: "Side Panel Sea tab", status: "sailing", ticketSlug: "acme-196", ticketTitle: "Side Panel Sea tab", turns: 12, ageLabel: "4m" })],
  projects: [project()],
  harbor: [
    machineSessionFixture({ key: "hc:t5", target: "t5", name: "Cafe <Storefront>", status: "anchored", canMapProject: true, project: null, machine: "thinkpad-laptop", machineIconKind: "linux", machineTitle: "thinkpad-laptop (Linux machine over SSH)", isHome: false }),
    machineSessionFixture({ key: "hc:t6", target: "t6", name: "manager", status: "anchored", role: "orchestrator", project: "cuddy" }),
  ],
  availableProjects: ["cafe", "cuddy"],
  ...over,
});

const ctx = (over: Partial<SeaViewContext> = {}): SeaViewContext => ({
  connected: true,
  attachedKey: null,
  attachable: new Set(["hc:t1", "hc:t5", "hc:t6"]),
  mapping: new Set(),
  liveOpen: true,
  harborOpen: true,
  openTabs: noTabs,
  ...over,
});

const noTabs: OpenTabIndex = { matched: [], bySession: new Map(), byProject: new Map(), deck: [] };

const chromeTab = (tabId: number, url: string, title = `Tab ${tabId}`): ChromeTab => ({ tabId, windowId: 1, url, title, active: false, updatedAt: 0 });

/** hc:t1 (cuddy by its ticket, sailing) has two tabs, hc:t6 (cuddy, harbor) one, hc:t5 (no project) one; the Deck is open. */
const openTabs = (): OpenTabIndex =>
  openTabIndex({
    tabs: [chromeTab(10, "http://localhost:5054/", "Sea <tab>"), chromeTab(11, "http://localhost:5055/"), chromeTab(12, "http://localhost:6000/"), chromeTab(13, "http://localhost:7000/"), chromeTab(14, "http://127.0.0.1:8558/")],
    tabSessions: { 10: "hc:t1", 11: "hc:t1", 12: "hc:t6", 13: "hc:t5" },
    bindings: [],
    preferredSessions: {},
    sessions: [{ key: "hc:t1", project: "cuddy" }],
    sea: snapshot(),
    hubOrigin: "http://127.0.0.1:8558",
  });

describe("Sea tab badge and summary", () => {
  test("the badge counts sailing sessions, turns magenta while something waits, and its title carries the whole summary", () => {
    expect(seaTabBadge(null)).toMatchObject({ count: 0, tone: null });
    expect(seaTabBadge(snapshot())).toEqual({ count: 1, tone: "attn", title: "1 waiting · 1 sailing · 2 anchored · +3 shipped today" });
    expect(seaTabBadge(snapshot({ summary: { waiting: 0, sailing: 2, anchored: 0, shippedToday: 0 } }))).toEqual({
      count: 2,
      tone: "sailing",
      title: "0 waiting · 2 sailing · 0 anchored",
    });
  });

  test("the summary strip counts one unit each: sessions waiting and sailing (Live now's rows), sessions in the Harbor, tickets shipped", () => {
    const waiting = machineSessionFixture({ key: "hc:t2", status: "blocked", attention: true });
    const finished = machineSessionFixture({ key: "hc:t3", status: "finished" });
    const far = machineSessionFixture({ key: "run:9", outOfReach: true, status: "no-report" });
    const sea = snapshot({ liveNow: [waiting, finished, ...snapshot().liveNow], harbor: [...snapshot().harbor, far] });
    expect(seaCounts(sea)).toEqual({ waiting: 2, sailing: 1, harbor: 3, unavailable: 1, shipped: 3 });
    const out = seaViewHtml(sea, ctx());
    expect(out).toContain('<span class="sv-stat-l">Waiting</span><b class="sv-stat-n tnum">2</b><span class="sv-stat-u">sessions</span>');
    expect(out).toContain('<span class="sv-stat-l">Sailing</span><b class="sv-stat-n tnum">1</b><span class="sv-stat-u">session</span>');
    expect(out).toContain('<span class="sv-stat-l">Harbor</span><b class="sv-stat-n tnum">3</b><span class="sv-stat-u">sessions</span>');
    expect(out).toContain('<span class="sv-stat-l">Shipped</span><b class="sv-stat-n tnum">3</b><span class="sv-stat-u">tickets today</span>');
  });
});

describe("Sea tab markup", () => {
  test("Live now, then the Harbor right under it, then a rule and Projects, with the Deck's boats and the shared symbols", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('<symbol id="b-sail"');
    const order = ["sv-summary", "sv-tier-live", "sv-tier-harbor", "sv-break", "sv-tier-projects"].map((c) => out.indexOf(c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toMatch(/class="sea-boat is-live sail"/);
    expect(out).toMatch(/class="sea-boat is-harbor"/);
    // A live row: its name, its state word in teal (sailing), its ticket opening in the panel, machine and age.
    expect(out).toMatch(/<article class="sv-live" data-state="sailing" data-tone="sail" data-sv-key="hc:t1">/);
    expect(out).toContain('<b class="live-word">Sailing</b>');
    expect(out).toContain('data-sv-ticket="acme-196"');
    expect(out).toContain('title="turn 12 · in this state for 4m">4m</span>');
  });

  test("Live now folds and keeps its counts; something waiting is marked magenta", () => {
    const waiting = machineSessionFixture({ key: "hc:t2", name: "Choose reply target", status: "blocked", attention: true, message: "Choose reply target" });
    const sea = snapshot({ liveNow: [waiting, ...snapshot().liveNow] });
    const folded = seaViewHtml(sea, ctx({ liveOpen: false }));
    expect(folded).toMatch(/<details class="sv-tier sv-tier-live" data-sv-live>/);
    expect(folded).toContain('<span class="lc-attn">1 waiting</span><span class="sv-dot" aria-hidden="true">·</span><span class="lc-sail">1 sailing</span>');
    expect(seaViewHtml(sea, ctx())).toMatch(/<details class="sv-tier sv-tier-live" data-sv-live open>/);
    expect(folded).toMatch(/data-state="blocked" data-tone="attn"/);
    expect(folded).toContain('<b class="live-word attn">Blocked on you</b>');
  });

  test("Attach is the one control that binds: Attach on attachable chats, Attached on the bound one, disabled without a terminal, Unavailable out of reach", () => {
    const far = machineSessionFixture({ key: "run:9", name: "Vault sync audit", outOfReach: true, status: "no-report" });
    const out = seaViewHtml(snapshot({ harbor: [...snapshot().harbor, far] }), ctx({ attachedKey: "hc:t1", attachable: new Set(["hc:t1", "hc:t5"]) }));
    expect(out).toMatch(/class="sv-live is-attached"[^>]*data-sv-key="hc:t1"/);
    expect(out).toContain(">Attached</span>");
    expect(out).toContain('data-sv-attach="hc:t5"');
    expect(out).toMatch(/data-sv-attach="hc:t6" disabled/);
    expect(out).not.toContain('data-sv-attach="run:9"');
    expect(out).toMatch(/data-sv-key="run:9">.*<span class="sv-unavailable"[^>]*>Unavailable<\/span>/s);
    // Titles never attach: only the Attach button carries data-sv-attach.
    expect(out.match(/data-sv-attach="/g)?.length).toBe(2);
  });

  test("the Harbor folds by default to its count of sessions and how many are unavailable", () => {
    const far = machineSessionFixture({ key: "run:9", outOfReach: true, status: "no-report" });
    const out = seaViewHtml(snapshot({ harbor: [...snapshot().harbor, far] }), ctx({ harborOpen: false }));
    expect(out).toMatch(/<details class="sv-tier sv-tier-harbor" data-sv-harbor>/);
    expect(out).toContain('<span class="sv-tier-meta">3 sessions · 1 unavailable</span>');
    expect(seaViewHtml(snapshot(), ctx())).toContain('<span class="sv-tier-meta">2 sessions</span>');
  });

  test("a mappable chat gets the one-change project picker (disabled while its change is on the way); others show their project", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toMatch(/<span class="pmap is-none"><select class="pmap-sel" data-sv-map="t5"/);
    expect(out).toContain('<option value="cafe">cafe</option>');
    expect(out).toContain('<span class="pchip">cuddy</span>');
    expect(seaViewHtml(snapshot(), ctx({ mapping: new Set(["t5"]) }))).toMatch(/class="pmap is-none busy"><select [^>]*disabled/);
    // Offline: nothing can be mapped.
    expect(seaViewHtml(snapshot(), ctx({ connected: false }))).not.toContain("data-sv-map");
  });

  test("machines are line icons with their full name on hover and as their accessible name", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('class="mico mico-linux" role="img" aria-label="thinkpad-laptop (Linux machine over SSH)" data-tip="thinkpad-laptop (Linux machine over SSH)"');
    expect(out).toContain('class="mico mico-home is-home"');
  });

  test("everything the hub said is escaped", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain("Cafe &lt;Storefront&gt;");
    expect(out).not.toContain("Cafe <Storefront>");
  });

  test("empty, waiting and offline states", () => {
    expect(seaViewHtml(null, ctx())).toContain("Waiting for the hub&#39;s sea");
    expect(seaViewHtml(null, ctx({ connected: false }))).toContain("Connect to cuddy serve");
    expect(seaViewHtml(snapshot({ liveNow: [], projects: [], harbor: [], availableProjects: [] }), ctx())).toContain("Nothing at sea.");
    expect(seaViewHtml(snapshot({ liveNow: [] }), ctx())).toContain("No agent is working right now.");
    expect(seaViewHtml(snapshot(), ctx({ connected: false }))).toContain("Offline: showing the sea as it was last seen.");
  });
});

describe("Sea tab: open tabs", () => {
  test("a chat with open tabs gets a pill on its metadata line: a lone tab by its port, several by their count, each titled and escaped", () => {
    const out = seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }));
    expect(out).toMatch(/data-sv-key="hc:t1">.*<button type="button" class="sv-tabpill" data-sv-tabs="10,11"[^>]*><span aria-hidden="true">↗<\/span> 2 tabs<\/button>/s);
    expect(out).toMatch(/class="sv-tabpill" data-sv-tabs="12"[^>]*>.*:6000<\/button><\/p>/);
    expect(out).toContain("Sea &lt;tab&gt; — http://localhost:5054/");
    expect(out).not.toContain("Sea <tab>");
  });

  test("no open tab, no pill", () => {
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-tabs");
  });

  test("a project card with open tabs gets a pill for all of them (its project's and its boats'), never the Deck's; without one, nothing opens the Deck", () => {
    const out = seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }));
    expect(out).toMatch(/<span class="proj-badges"><button type="button" class="sv-tabpill" data-sv-tabs="10,11,12"[^>]*>.*3 tabs<\/button>/);
    expect(out).not.toMatch(/data-sv-tabs="[^"]*14/);
    // The project's name opens its view in the panel: there is no Deck fallback.
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-deck");
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-hub");
  });

  test("Group tabs shows once two open tabs belong to projects", () => {
    expect(seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }))).toContain(
      '<button type="button" class="sv-group" data-sv-group title="Group open Chrome tabs by cuddy project">Group tabs</button>',
    );
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-group");
    const one = openTabIndex({ tabs: [chromeTab(10, "http://localhost:5054/")], tabSessions: { 10: "hc:t1" }, bindings: [], preferredSessions: {}, sessions: [], sea: snapshot(), hubOrigin: null });
    expect(seaViewHtml(snapshot(), ctx({ openTabs: one }))).not.toContain("data-sv-group");
  });
});
