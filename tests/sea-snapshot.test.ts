/**
 * The sea's shared model: the tiers the Deck draws and the
 * Chrome Side Panel's Sea tab reads as one payload, and the machine icons
 * both show.
 */
import { describe, expect, test } from "bun:test";
import { PROJECT_LABEL, RUN_LABEL } from "../src/core/agents/terminal";
import { machineIconKind, machineTitle, MACHINE_ICON_PATHS } from "../src/core/machine-icon";
import { deck } from "../src/core/needs";
import { buildSeaSnapshot, projectChartHref, seaThreadCounts, seaTiers } from "../src/core/sea-snapshot";
import { claudeTerminal, facts, listed, minutesAgo, run, terminal, ticket } from "./deck-fixtures";

describe("machineIconKind: one picture per kind of machine", () => {
  test("home is home whatever its name; a remote one is read from its name, else a plain remote machine", () => {
    expect(machineIconKind("win-desk", true)).toBe("home");
    expect(machineIconKind("dev-server", true)).toBe("home");
    expect(machineIconKind("win-desk", false)).toBe("windows");
    expect(machineIconKind("WSL-desk", false)).toBe("windows");
    expect(machineIconKind("thinkpad", false)).toBe("linux");
    expect(machineIconKind("thinkpad-x1", false)).toBe("linux");
    expect(machineIconKind("proxmox", false)).toBe("server");
    expect(machineIconKind("build-server", false)).toBe("server");
    expect(machineIconKind("alpha-box", false)).toBe("remote");
  });

  test("the hover text names the machine and what it is; every kind has a path", () => {
    expect(machineTitle("thinkpad", false)).toBe("thinkpad (Linux machine over SSH)");
    expect(machineTitle("dev-server", true)).toBe("dev-server (home machine)");
    for (const kind of ["home", "server", "windows", "linux", "remote"] as const) expect(MACHINE_ICON_PATHS[kind]).toMatch(/^M[\d.]/);
  });
});

/** cuddy's tickets with a sailing run, an idle chat mapped to cuddy, an idle loose chat, and a remote one. */
function harbourFacts() {
  return facts({
    projects: [{ name: "cuddy", repo: "/repos/cuddy" }],
    tickets: [
      ticket({ id: 1, project: "cuddy", status: "in_progress", title: "Deck nautical blend", updated_at: minutesAgo(3) }),
      ticket({ id: 2, project: "cuddy", status: "in_review", title: "Machine icons", updated_at: minutesAgo(9) }),
      ticket({ id: 3, project: "cuddy", status: "inbox", title: "Someday" }),
      ticket({ id: 4, project: "cuddy", status: "done", title: "Shipped", updated_at: minutesAgo(30) }),
    ],
    runs: [run({ id: 1, ticket_id: 1, project: "cuddy", terminal_id: "t1", folder: "/ws/cuddy/1", launch_id: "L1" })],
    sources: [
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
    ],
    terminals: [
      listed(claudeTerminal({ id: "t1", cwd: "/ws/cuddy/1", status: "working", statusAt: minutesAgo(4), turn: 7, labels: { [RUN_LABEL]: "L1" } })),
      listed(claudeTerminal({ id: "t2", cwd: "/home/me", status: "idle", statusAt: minutesAgo(20), name: "Mapped chat", labels: { [PROJECT_LABEL]: "cuddy" } })),
      listed(claudeTerminal({ id: "t3", cwd: "/home/me/notes", status: "idle", statusAt: minutesAgo(90), name: "Loose chat" })),
      listed(terminal({ id: "t4", machine: "thinkpad", cwd: "/home/x", app: "antigravity", status: "idle", statusAt: minutesAgo(120), name: "Remote chat" })),
    ],
  });
}

describe("seaTiers and buildSeaSnapshot", () => {
  test("Live Now holds the sailing run; the mapped chat sails its project's card; loose idle chats wait in the Harbor", () => {
    const f = harbourFacts();
    const tiers = seaTiers(deck(f).sea);
    expect(tiers.live.map((e) => e.boat.session.key)).toEqual(["run:1"]);
    expect(tiers.live[0].stage).toBe("in_progress");
    expect(tiers.projects.map((r) => r.key)).toEqual(["project:cuddy"]);
    expect(tiers.projects[0].boats.map((b) => b.session.key)).toEqual(["hc:t2"]);
    expect(tiers.harbor.map((e) => e.boat.session.key).sort()).toEqual(["hc:t3", "hc:thinkpad/t4"]);
  });

  test("the snapshot: summary, Live Now, project cards with counts, active tickets, boats and threads, Harbor, and the projects to map to", () => {
    const f = harbourFacts();
    const d = deck(f);
    const routeThreads = seaThreadCounts(
      [
        { ticketSlug: "acme-1", sessionId: null, status: "open" },
        { ticketSlug: "acme-2", sessionId: null, status: "done" },
        { ticketSlug: null, sessionId: "hc:t2", status: "acknowledged" },
      ],
      f.tickets,
      d.sea,
    );
    const snap = buildSeaSnapshot({ deck: d, routeThreads, projects: ["meal-plan", "cuddy"], now: f.now });

    expect(snap.at).toBe(f.now);
    expect(snap.summary).toEqual({ waiting: d.counts.waiting, sailing: d.counts.sailing, anchored: d.counts.anchored, shippedToday: 1 });
    expect(snap.availableProjects).toEqual(["cuddy", "meal-plan"]);

    expect(snap.liveNow).toEqual([
      {
        key: "run:1",
        target: "t1",
        name: "Deck nautical blend",
        project: "cuddy",
        harness: "claude",
        letter: "C",
        machine: "devbox",
        machineIconKind: "home",
        machineTitle: "devbox (home machine)",
        isHome: true,
        status: "sailing",
        attention: false,
        role: null,
        ticketSlug: "acme-1",
        ticketTitle: "Deck nautical blend",
        turns: 7,
        ageLabel: "4m",
        message: null,
        outOfReach: false,
        canMapProject: false,
      },
    ]);

    expect(snap.projects).toHaveLength(1);
    expect(snap.projects[0]).toMatchObject({
      key: "project:cuddy",
      slug: "cuddy",
      name: "cuddy",
      chartHref: "/chart?project=cuddy",
      counts: { todo: 1, ready: 0, inProgress: 1, inReview: 1, blocked: 0, doneToday: 1 },
      activeTickets: [
        { slug: "acme-1", title: "Deck nautical blend", status: "in_progress", waiting: 0 },
        { slug: "acme-2", title: "Machine icons", status: "in_review", waiting: 0 },
      ],
      activeBoats: [{ key: "run:1", name: "Deck nautical blend", status: "sailing", stage: "in_progress", harness: "claude", letter: "C" }],
      threadCount: 3,
      readyThreadCount: 1,
    });
    // A project's name is written into its Chart link encoded, so one with an & stays one filter.
    expect(projectChartHref("meal me&co")).toBe("/chart?project=meal%20me%26co");

    // Harbor: the loose chat on home can be mapped; the remote one too (both are live Herdr chats on no ticket).
    const harbor = new Map(snap.harbor.map((h) => [h.key, h]));
    expect(harbor.get("hc:t3")).toMatchObject({ target: "t3", name: "Loose chat", project: null, status: "anchored", machineIconKind: "home", canMapProject: true, ageLabel: "1h" });
    expect(harbor.get("hc:thinkpad/t4")).toMatchObject({
      target: "thinkpad/t4",
      harness: "agy",
      letter: "A",
      machine: "thinkpad",
      machineIconKind: "linux",
      machineTitle: "thinkpad (Linux machine over SSH)",
      isHome: false,
      canMapProject: true,
    });
    // The snapshot is plain data: it survives JSON as it is, for the WebSocket.
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
  });
});

describe("the Side Panel's Harbor holds every session that isn't live", () => {
  /** cuddy has open tickets; an idle run on one of them and an idle chat mapped to cuddy, both anchored; a loose chat; one out of reach. */
  function anchoredOnTicketFacts() {
    return facts({
      projects: [{ name: "cuddy", repo: "/repos/cuddy" }],
      tickets: [
        ticket({ id: 1, project: "cuddy", status: "in_progress", title: "Sailing work", updated_at: minutesAgo(3) }),
        ticket({ id: 2, project: "cuddy", status: "in_review", title: "Idle on its ticket", updated_at: minutesAgo(9) }),
        ticket({ id: 3, project: "cuddy", status: "in_progress", title: "On a laptop that went offline", updated_at: minutesAgo(30) }),
      ],
      runs: [
        run({ id: 1, ticket_id: 1, project: "cuddy", terminal_id: "t1", folder: "/ws/cuddy/1", launch_id: "L1" }),
        run({ id: 2, ticket_id: 2, project: "cuddy", terminal_id: "t2", folder: "/ws/cuddy/2", launch_id: "L2" }),
        run({ id: 3, ticket_id: 3, project: "cuddy", machine: "thinkpad", terminal_id: "t5", folder: "/home/x/cuddy" }),
      ],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "out-of-reach", why: "offline" },
      ],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/cuddy/1", status: "working", statusAt: minutesAgo(1), labels: { [RUN_LABEL]: "L1" } })),
        listed(claudeTerminal({ id: "t2", cwd: "/ws/cuddy/2", status: "idle", statusAt: minutesAgo(18), labels: { [RUN_LABEL]: "L2" } })),
        listed(claudeTerminal({ id: "t3", cwd: "/home/me", status: "idle", statusAt: minutesAgo(20), name: "Mapped chat", labels: { [PROJECT_LABEL]: "cuddy" } })),
        listed(claudeTerminal({ id: "t4", cwd: "/home/me/notes", status: "idle", statusAt: minutesAgo(90), name: "Loose chat" })),
      ],
    });
  }

  test("an anchored run on a ticketed project, a mapped idle chat and an out-of-reach one are all in Harbor, once each, out of reach last", () => {
    const f = anchoredOnTicketFacts();
    const d = deck(f);
    // The bug: the Deck draws ticketed-project sessions as boats on their card, so its Harbor skips them.
    const deckHarbor = seaTiers(d.sea).harbor.map((e) => e.boat.session.key);
    expect(deckHarbor).not.toContain("run:2");
    expect(deckHarbor).not.toContain("hc:t3");

    const snap = buildSeaSnapshot({ deck: d, routeThreads: {}, projects: ["cuddy"], now: f.now });
    const keys = snap.harbor.map((s) => s.key);
    expect(keys).toContain("run:2");
    expect(keys).toContain("hc:t3");
    expect(keys).toContain("hc:t4");
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.at(-1)).toBe("run:3");
    expect(snap.harbor.at(-1)).toMatchObject({ outOfReach: true });
    expect(snap.harbor.find((s) => s.key === "run:2")).toMatchObject({ status: "anchored", project: "cuddy", ticketSlug: "acme-2", outOfReach: false });
    // Live sessions stay in Live now and never repeat in Harbor.
    expect(snap.liveNow.map((s) => s.key)).toEqual(["run:1"]);
    expect(keys).not.toContain("run:1");
  });

  test("every session the summary counts is listed somewhere: Live now or Harbor", () => {
    const f = anchoredOnTicketFacts();
    const d = deck(f);
    const snap = buildSeaSnapshot({ deck: d, routeThreads: {}, projects: [], now: f.now });
    const listedKeys = new Set([...snap.liveNow, ...snap.harbor].map((s) => s.key));
    const everyBoat = new Set(d.sea.flatMap((r) => [...(r.rock?.boats ?? []), ...r.stops.flatMap((s) => s.boats), ...r.boats]).map((b) => b.session.key));
    expect(listedKeys).toEqual(everyBoat);
  });
});
