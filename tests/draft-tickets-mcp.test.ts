/**
 * Draft tickets (migration 0025) and every read
 * of his backlog that leaves them out; ticket.promote; the one
 * caller-resolution seam (agentHere) across the command line, the agent
 * tools and the Chrome client; the Side Panel's session.adopt_draft,
 * ticket.promote, ticket.workspace_create and backend.select over the
 * bridge's socket, none of which types into a terminal; the
 * terminal_backend setting; and the cuddy tools a harness launched outside
 * every workspace gets for its process alone.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, dirname, join } from "path";
import { startServer } from "../src/commands/ui";
import { callerOf } from "../src/cli/verbs";
import { HARNESS } from "../src/core/agents/harness";
import { CALLER_ENV_VARS, LAUNCH_ID_VAR } from "../src/core/agents/harness/shared";
import { startAgent, type LaunchDeps } from "../src/core/agents/launch";
import { runlessLaunch } from "../src/core/agents/runless";
import { claudeHarness } from "../src/core/agents/harness/claude";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import type { Terminal, TerminalFacts, TerminalRef } from "../src/core/agents/terminal";
import { chart, chartRows } from "../src/core/chart";
import { ChromeBridge } from "../src/core/chrome-bridge";
import { resolveChromeCaller } from "../src/core/chrome-client";
import { ensureChromeToken } from "../src/core/chrome-token";
import { getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import { computeInsights } from "../src/core/insights";
import { readFacts, type Facts, type TerminalBackends } from "../src/core/facts";
import { eventsOfTicket } from "../src/core/ledger/events";
import { readyTickets } from "../src/core/ledger/ready";
import { createRun, endRun, getRun, liveRunOfTicket, type Run } from "../src/core/ledger/runs";
import { primaryCheckout } from "../src/core/layout";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { readLiveLoops } from "../src/core/loop";
import { decideMemoryGate } from "../src/core/memory-gate";
import { deck, projectRouteKey } from "../src/core/needs";
import { trackChoices } from "../src/core/peek";
import { cuddyDir } from "../src/core/paths";
import { registerProject } from "../src/core/registry";
import { rehearse } from "../src/core/rehearse";
import { routeBoatEntries, seaThreadCounts } from "../src/core/sea-snapshot";
import { sessionsOf } from "../src/core/sessions";
import { buildStats } from "../src/core/stats";
import { createAnnotation, listAnnotations, markAnnotationQueued } from "../src/core/annotations";
import { listTasks } from "../src/core/tasks";
import { createTask, resolveTask } from "../src/core/tasks";
import { recordToolCall, updateTelemetrySettings } from "../src/core/telemetry";
import { agentHere, callerEnvOf, fileTicket } from "../src/core/ticket-filing";
import { promoteTicket } from "../src/core/ticket-verbs";
import { waitChoices } from "../src/core/ticket-page";
import { listTicketsFiltered } from "../src/core/ticket-read";
import { createTicket, DRAFT_PROJECT, getTicketBySlug, listTickets, type Ticket } from "../src/core/tickets";
import type { TmuxRunner } from "../src/core/tmux";
import { loadUserConfig, resetUserConfigPath, saveUserConfig, setUserConfigPath, userConfigPath } from "../src/core/user-config";
import { AGENT_ALLOWED_VERBS, callVerb, matchRoute, readArgs, verbNamed, type VerbContext } from "../src/core/verbs";
import { DEFAULT_VIEW } from "../src/core/views";
import { getWorkspaceByTicketId } from "../src/core/workspaces";
import { callTool, type ServerSpec } from "../src/mcp/protocol";
import { serverFor } from "../src/mcp/tools";
import { CuddyError } from "../src/ui";
import { webContext, type WebContext } from "../src/web/context";
import { readPalette } from "../src/web/palette";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { applyMigrations } from "./db-test-helpers";
import { claudeTerminal } from "./deck-fixtures";
import { makeRepoFixture } from "./e2e-helpers";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { git, setupWorld, teardownWorld } from "./workspace-fixtures";

const quietly = <T>(fn: () => T): T => {
  const orig = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = orig;
  }
};

const columnsOf = (db: Database, table: string) => (db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);

/** A Terminal over fixed terminals that records each method called on it: a send, keys or interrupt would show here. */
function fakeTerminal(id: "hc" | "tmux", terminals: TerminalFacts[] = []): { terminal: Terminal; calls: string[] } {
  const calls: string[] = [];
  const addr = (r: TerminalRef) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  const terminal: Terminal = {
    id,
    label: id === "hc" ? "Herdr Core" : "tmux",
    can: { status: id === "hc", machines: id === "hc", events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async (spec) => (calls.push("run"), { machine: null, id: `${spec.name ?? "run"}` }),
    get: async (ref) => (calls.push("get"), terminals.find((t) => addr(t.ref) === addr(ref)) ?? null),
    list: async () => (calls.push("list"), terminals),
    read: async () => (calls.push("read"), { text: "", complete: true }),
    kill: async () => void calls.push("kill"),
    setLabel: async () => void calls.push("setLabel"),
    attachArgv: (ref) => [id, "attach", addr(ref)],
    machines: async () => [],
    send: async () => (calls.push("send"), "sent"),
    interrupt: async () => void calls.push("interrupt"),
  };
  return { terminal, calls };
}

const asHim = (backends: TerminalBackends, over: Partial<VerbContext> = {}): VerbContext => ({
  actor: "you",
  actorRef: null,
  cwd: null,
  interactive: null,
  backends,
  transcripts: () => null,
  tidy: { doctor: () => [] },
  now: Date.now,
  ...over,
});

const run = (name: string, args: Record<string, unknown>, ctx: VerbContext) => {
  const verb = verbNamed(name);
  return callVerb(verb, ctx, () => readArgs(verb, args, (a) => `missing ${a.name}`));
};

async function refusalOf(p: Promise<unknown>): Promise<CuddyError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CuddyError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

/** A tool's answer on `server`, as `cuddy mcp` gives it. */
async function tool(server: ServerSpec, name: string, args: Record<string, unknown> = {}) {
  const called = await callTool(server, name, args);
  if (!("answer" in called)) throw new Error(`${name}: ${called.error.message}`);
  return called.answer;
}

const SOCKET = { HC_TERMINAL_SOCKET: "/tmp/hc.sock" };

// ── Migration 0025 ──────────────────────────────────────────────────────────

describe("migration 0025: tickets.draft", () => {
  /** A v1 ledger brought to 0024 and used: v1's tickets, and a task, an annotation and a tool call of v2's. */
  function atV1Plus0024(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "cuddy.db");
    buildV1Database(path);
    applyMigrations(path, 24);
    const db = new Database(path);
    db.run("INSERT INTO tasks (id, ticket_slug, title, source, created_at, updated_at) VALUES ('tsk-a00001', 'cuddy-1', 'one', 'agent', 1, 1)");
    db.run("INSERT INTO annotations (id, ticket_slug, comment, created_at, updated_at) VALUES ('ann-00000001', 'cuddy-1', 'a pin', 2, 2)");
    db.run("INSERT INTO tool_calls (at, surface, tool, ok, duration_ms) VALUES (3, 'mcp', 'task_list', 1, 4)");
    db.close();
    return { dir, path };
  }

  afterEach(() => cleanupTmpDirs());

  test("rehearsed on a copy of a populated v1 + 0024 ledger: it applies 0025 alone, adds no table, loses no row, and every check passes", () => {
    const { dir, path } = atV1Plus0024();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect([report.schemaBefore, report.schemaAfter, report.applied]).toEqual([24, 26, [25, 26]]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([]);
    expect(report.tables.filter((t) => t.before !== t.after)).toEqual([]);
    for (const table of ["tickets", "tasks", "annotations", "tool_calls"]) expect(report.tables.find((t) => t.table === table)!.before).toBeGreaterThan(0);
  });

  test("migrated: draft is the tickets' last column, 0 on every ticket there was and on one v1 inserts naming its own columns; no other table changes", () => {
    const { dir, path } = atV1Plus0024();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      const schemaBefore = db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'tickets' ORDER BY name").all();
      const ticketsBefore = db.query("SELECT * FROM tickets ORDER BY id").all() as Record<string, unknown>[];
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([25, 26]);
      expect(columnsOf(db, "tickets").at(-1)).toBe("draft");
      expect(db.query("SELECT * FROM tickets ORDER BY id").all()).toEqual(ticketsBefore.map((t) => ({ ...t, draft: 0 })));
      db.run("INSERT INTO tickets (project, title, status, created_at, updated_at) VALUES ('cuddy', 'made by v1 after a rollback', 'inbox', 1, 1)");
      expect(db.query("SELECT draft FROM tickets ORDER BY id DESC LIMIT 1").get()).toEqual({ draft: 0 });
      const otherSchemaAfter: unknown[] = (
        db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'tickets' ORDER BY name").all() as {
          name: string;
          sql: string | null;
        }[]
      ).map((r) => (r.name === "runs" ? { ...r, sql: r.sql?.replace(/, features_json TEXT/, "") ?? null } : r));
      expect(otherSchemaAfter).toEqual(schemaBefore);
    } finally {
      db.close();
    }
  });
});

// ── A ledger with drafts in it ──────────────────────────────────────────────

/** A temp ledger and config.yaml, each test. */
function freshLedger(): string {
  const dir = tmpDir();
  setDbPath(join(dir, "cuddy.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  return dir;
}

function resetLedger(): void {
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
}

describe("draft tickets stay off his backlog, and stay found wherever their chat is", () => {
  const CHAT_DIR = "/home/me/scratch";
  const ELSEWHERE = "/home/me/notes";
  let backlog: Ticket;
  let shipped: Ticket;
  let draft: Ticket;
  let readyDraft: Ticket;
  let doneDraft: Ticket;
  let draftRun: Run;
  let backends: TerminalBackends;
  let facts: Facts;

  beforeEach(async () => {
    freshLedger();
    registerProject("app", "/repos/app");
    backlog = createTicket({ project: "app", title: "On his backlog", status: "refined" });
    shipped = createTicket({ project: "app", title: "Shipped today", status: "done" });
    draft = createTicket({ project: DRAFT_PROJECT, title: "A chat he adopted", status: "in_progress", draft: true });
    readyDraft = createTicket({ project: "app", title: "A draft that reads ready", status: "refined", draft: true });
    doneDraft = createTicket({ project: "app", title: "A draft that reads done", status: "done", draft: true });
    draftRun = createRun({ ticket_id: draft.id, project: DRAFT_PROJECT, folder: CHAT_DIR, harness: "claude", terminal_backend: "hc", terminal_id: "t9", trust: "ask", started_by: "you" });
    const hc = fakeTerminal("hc", [
      claudeTerminal({ id: "t9", cwd: CHAT_DIR, status: "idle" }),
      // A chat no run holds: what Peek's Track it offers tickets to.
      claudeTerminal({ id: "t8", cwd: ELSEWHERE, status: "idle" }),
    ]);
    backends = { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal };
    facts = await readFacts({ terminals: backends, transcripts: () => null, fuel: async () => [], home: "devbox", homeBootedAt: null });
  });

  afterEach(resetLedger);

  const slugs = (ts: readonly { slug: string }[]) => ts.map((t) => t.slug).sort();
  const drafts = () => [draft.slug, readyDraft.slug, doneDraft.slug];

  test("listTickets leaves them out unless asked; the facts every page reads hold them, its live session on its ticket", () => {
    expect(slugs(listTickets())).toEqual(slugs([backlog, shipped]));
    expect(slugs(listTickets({ includeDrafts: true }))).toEqual(slugs([backlog, shipped, draft, readyDraft, doneDraft]));
    expect(facts.tickets.find((t) => t.slug === draft.slug)).toMatchObject({ draft: true, project: DRAFT_PROJECT });
    const session = sessionsOf(facts).find((s) => s.run?.id === draftRun.id);
    expect(session?.ticket?.slug).toBe(draft.slug);
  });

  test("the Chart's rows and total, the Deck's shipped today and its routes' counts, and Tidy leave them out; a draft's live session still sails", () => {
    const sessions = sessionsOf(facts);
    const ledger = { prs: [], deps: [] };
    expect(slugs(chartRows(facts, sessions, ledger).map((r) => r.ticket))).toEqual(slugs([backlog, shipped]));
    const drawn = chart(facts, sessions, ledger, { spec: DEFAULT_VIEW, views: [], projects: ["app"] });
    expect([drawn.total, drawn.count]).toEqual([2, 2]);

    const d = deck(facts, sessions);
    expect(d.shippedToday).toBe(1);
    const app = d.sea.find((r) => r.key === projectRouteKey("app"))!;
    expect(app.counts).toMatchObject({ ready: 1, done: 1, doneToday: 1, in_progress: 0 });
    expect(app.activeTickets.map((t) => t.slug)).toEqual([]);
    expect(app.shippedToday.map((t) => t.slug)).toEqual([shipped.slug]);
    for (const stop of app.stops) expect(stop.tickets.filter((s) => drafts().includes(s))).toEqual([]);
    // The adopted chat sails its draft's route as a boat, as a session on an archived ticket does, and is counted nowhere.
    const chat = d.sea.find((r) => r.key === projectRouteKey(DRAFT_PROJECT))!;
    expect(routeBoatEntries(chat).map((e) => e.boat.session.key)).toEqual([`run:${draftRun.id}`]);
    expect(Object.values(chat.counts).every((n) => n === 0)).toBe(true);
    expect(d.tidy.filter((i) => i.kind === "filed")).toEqual([]);
  });

  test("a draft's threads count on no route of their own; the ready queue, ticket lists, stats, the palette, Track it and the dependency picker leave drafts out", () => {
    const sea = deck(facts).sea;
    expect(seaThreadCounts([{ ticketSlug: draft.slug, sessionId: null, status: "open" }], facts.tickets, sea)).toEqual({});
    expect(seaThreadCounts([{ ticketSlug: readyDraft.slug, sessionId: null, status: "open" }, { ticketSlug: backlog.slug, sessionId: null, status: "open" }], facts.tickets, sea)).toEqual({
      [projectRouteKey("app")]: { open: 1, acknowledged: 0, done: 0, total: 1, sampleTicket: backlog.slug },
    });

    expect(readyTickets().map((t) => t.slug)).toEqual([backlog.slug]);

    const listed = listTicketsFiltered({ status: "all" });
    expect(slugs(listed.tickets)).toEqual(slugs([backlog, shipped]));
    expect(listed.left_out).toEqual([{ count: 3, why: "drafts: adopted chats not on the backlog yet", see: expect.stringContaining("ticket promote") }]);

    const stats = buildStats({ range: "7d" });
    expect(stats.totals.tickets_created).toBe(2);
    expect(stats.totals.tickets_done).toBe(1);
    expect(stats.current_status_mix.map((m) => [m.status, m.count]).sort()).toEqual([["done", 1], ["refined", 1]]);

    expect(slugs(readPalette(true).tickets)).toEqual(slugs([backlog, shipped]));

    const loose = sessionsOf(facts).find((s) => s.key === "hc:t8")!;
    const choices = trackChoices(facts, loose)!;
    expect(choices.groups.flatMap((g) => g.tickets.map((t) => t.slug))).toEqual([backlog.slug]);

    expect(waitChoices(shipped.slug, facts.tickets, []).map((t) => t.slug)).toEqual([backlog.slug]);
  });

  test("an agent's ticket_list leaves them out and says so; ticket_view reads one", async () => {
    const server = serverFor(tmpDir(), {});
    const listed = await tool(server, "ticket_list", { status: "all" });
    expect(slugs(listed.result.tickets as { slug: string }[])).toEqual(slugs([backlog, shipped]));
    expect((listed.result.left_out as { count: number }[])[0]!.count).toBe(3);
    const viewed = await tool(server, "ticket_view", { slug: draft.slug });
    expect(viewed.isError).toBe(false);
    expect(viewed.result.ticket).toMatchObject({ slug: draft.slug });
  });

  test("the Side Panel: its live loop, its ticket summary flagged a draft, and ticket.get find a draft its chat is on; tickets.list leaves drafts out", async () => {
    expect(Object.keys(readLiveLoops())).toEqual([draft.slug]);
    const bridge = new ChromeBridge({ backends, transcripts: () => null, feed: () => () => {}, previewDomains: [], extensionBuildPollMs: 0, readExtensionBuild: () => null });
    try {
      const summaries = bridge.listTicketSummaries();
      expect(summaries.find((t) => t.slug === draft.slug)).toMatchObject({ slug: draft.slug, project: DRAFT_PROJECT, draft: true });
      expect(summaries.find((t) => t.slug === backlog.slug)).not.toHaveProperty("draft");
      // A draft no live chat or task names is on no list.
      expect(summaries.some((t) => t.slug === readyDraft.slug || t.slug === doneDraft.slug)).toBe(false);
      expect(slugs(bridge.listTicketPage({ statuses: [...["inbox", "refined", "in_progress", "blocked", "in_review", "done"]] as never }).tickets)).toEqual(slugs([backlog, shipped]));
      expect(await bridge.getTicketDetail(draft.slug)).toMatchObject({ slug: draft.slug, draft: true, sessionKey: `run:${draftRun.id}` });
    } finally {
      bridge.stop();
    }
  });
});

// ── ticket.promote ──────────────────────────────────────────────────────────

describe("ticket.promote: his alone, into a registered project, in one write", () => {
  let backends: TerminalBackends;
  beforeEach(() => {
    freshLedger();
    registerProject("app", "/repos/app");
    backends = { hc: fakeTerminal("hc").terminal, tmux: fakeTerminal("tmux").terminal };
  });
  afterEach(resetLedger);

  test("refuses a draft in no registered project without one named, an unknown project, an agent, and a ticket that isn't a draft", async () => {
    const draft = createTicket({ project: DRAFT_PROJECT, title: "A chat", status: "in_progress", draft: true });
    const backlog = createTicket({ project: "app", title: "On his backlog" });
    expect(await refusalOf(run("ticket.promote", { ticket: draft.slug }, asHim(backends)))).toMatchObject({ code: "PROJECT_NOT_FOUND", detail: { field: "project" } });
    expect(await refusalOf(run("ticket.promote", { ticket: draft.slug, project: "nope" }, asHim(backends)))).toMatchObject({ code: "PROJECT_NOT_FOUND" });
    // An agent never puts a ticket on his backlog, its own chat's included.
    expect(AGENT_ALLOWED_VERBS.has("ticket.promote")).toBe(false);
    expect(await refusalOf(run("ticket.promote", { ticket: draft.slug, project: "app" }, asHim(backends, { actor: "agent" })))).toMatchObject({ code: "AGENT_NOT_ALLOWED" });
    expect(await refusalOf(run("ticket.promote", { ticket: backlog.slug, project: "app" }, asHim(backends)))).toMatchObject({ code: "TICKET_NOT_DRAFT" });
    expect(getTicketBySlug(draft.slug)).toMatchObject({ draft: true, project: DRAFT_PROJECT });
    expect(eventsOfTicket(draft.id).filter((e) => e.kind === "ticket.promoted")).toEqual([]);
  });

  test("moves a draft onto his backlog in the project named, retitled, its live run with it, the event saying from where to where", async () => {
    const draft = createTicket({ project: DRAFT_PROJECT, title: "Chat in scratch", status: "in_progress", draft: true });
    const live = createRun({ ticket_id: draft.id, project: DRAFT_PROJECT, folder: "/home/me/scratch", harness: "claude", terminal_backend: "hc", terminal_id: "t9", trust: "ask", started_by: "you" });
    expect(listTickets().some((t) => t.slug === draft.slug)).toBe(false);
    // The command line's and the Side Panel's: no page draws drafts yet, so no web route asks for a button.
    expect(verbNamed("ticket.promote")).toMatchObject({ cli: ["ticket", "promote"], http: null });
    expect(matchRoute("POST", `/api/tickets/${draft.slug}/promote`)).toBeNull();

    const r = await run("ticket.promote", { ticket: draft.slug, project: "app", title: "  Fix the importer  " }, asHim(backends));
    expect(r.ticket).toMatchObject({ slug: draft.slug, draft: false, project: "app", title: "Fix the importer", status: "in_progress" });
    expect(r.from).toBe(DRAFT_PROJECT);
    expect(getRun(live.id)!.project).toBe("app");
    const [promoted] = eventsOfTicket(draft.id).filter((e) => e.kind === "ticket.promoted");
    expect(promoted).toMatchObject({ actor: "you", project: "app" });
    expect(JSON.parse(promoted!.data)).toEqual({ from: DRAFT_PROJECT, to: "app" });
    // Now on his backlog: listed, and on the Chart.
    expect(listTickets().map((t) => t.slug)).toContain(draft.slug);
    const facts = await readFacts({ terminals: backends, transcripts: () => null, fuel: async () => [], home: "devbox", homeBootedAt: null });
    expect(chartRows(facts, sessionsOf(facts), { prs: [], deps: [] }).map((row) => row.ticket.slug)).toContain(draft.slug);
    expect(await refusalOf(run("ticket.promote", { ticket: draft.slug }, asHim(backends)))).toMatchObject({ code: "TICKET_NOT_DRAFT" });
  });

  test("a draft already in a registered project is promoted there when none is named", async () => {
    const draft = createTicket({ project: "app", title: "A chat in app's checkout", status: "in_progress", draft: true });
    expect((await run("ticket.promote", { ticket: draft.slug }, asHim(backends))).ticket).toMatchObject({ draft: false, project: "app" });
  });
});

// ── One seam for who calls ──────────────────────────────────────────────────

describe("who calls: one seam for the command line, the agent tools and the Chrome client, read afresh on every call", () => {
  let folder: string;
  let backends: TerminalBackends;
  let hcCalls: string[];
  const ENV = { HC_TERMINAL_ID: "t9", ...SOCKET };

  beforeEach(() => {
    freshLedger();
    folder = tmpDir();
    const hc = fakeTerminal("hc", [claudeTerminal({ id: "t9", cwd: folder, status: "idle" })]);
    hcCalls = hc.calls;
    backends = { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal };
  });
  afterEach(resetLedger);

  test("an MCP server started before its chat was adopted has the chat's ticket at its very next call: ticket_view, task_*, loop_*", async () => {
    const server = serverFor(folder, ENV);
    expect(await tool(server, "ticket_view")).toMatchObject({ isError: true, result: { error: { code: "NO_TICKET_HERE" } } });
    expect(await tool(server, "loop_view")).toMatchObject({ isError: true });

    const adopted = await run("agent.adopt", { terminal: "t9", title: "Chat about the importer", draft: true }, asHim(backends));
    expect(adopted).toMatchObject({ made: true, draft: true, terminal: "t9" });
    const slug = adopted.ticket as string;
    expect(getTicketBySlug(slug)).toMatchObject({ draft: true, project: DRAFT_PROJECT, status: "in_progress" });

    // The same server, not restarted.
    expect(await tool(server, "ticket_view")).toMatchObject({ isError: false, result: { ticket: { slug } } });
    const added = await tool(server, "task_add", { title: "Write the parser" });
    expect(added).toMatchObject({ isError: false, result: { task: { ticketSlug: slug, source: "agent", title: "Write the parser" } } });
    const listed = await tool(server, "task_list");
    expect(listed.result).toMatchObject({ ticket: slug });
    expect((listed.result.tasks as { title: string }[]).map((t) => t.title)).toEqual(["Write the parser"]);
    // Draft defaults turn Dev Loop OFF: loop_view and loop_start refuse with HARNESS_FEATURE_DISABLED until enabled via run.configure, then succeed immediately on the same server.
    expect(await tool(server, "loop_view")).toMatchObject({ isError: true, result: { error: { code: "HARNESS_FEATURE_DISABLED" } } });
    expect(await tool(server, "loop_start", { step_id: "read" })).toMatchObject({ isError: true, result: { error: { code: "HARNESS_FEATURE_DISABLED" } } });
    await run("run.configure", { ticket: slug, loop: "on" }, asHim(backends));
    expect(await tool(server, "loop_view")).toMatchObject({ isError: false, result: { text: expect.stringContaining("read") } });
    expect(await tool(server, "loop_start", { step_id: "read" })).toMatchObject({ isError: false, result: { text: expect.any(String) } });
    expect(await tool(server, "ticket_note", { text: "Found the retry." })).toMatchObject({ isError: false });
    expect(getTicketBySlug(slug)!.technical_details).toContain("Found the retry.");
    // Nothing reached the chat's terminal but adopt's own look at it.
    expect(hcCalls.filter((c) => c !== "get" && c !== "list")).toEqual([]);
  });

  test("the command line and the Chrome client find the adopted chat's run the same way; a task verb acting as that run finds its ticket", async () => {
    expect(callerOf(ENV)).toEqual({ actor: "you", actorRef: null, launchId: null });
    const adopted = await run("agent.adopt", { terminal: "t9", title: "Chat", draft: true }, asHim(backends));
    const runId = (adopted.run as Run).id;
    expect(callerOf(ENV)).toEqual({ actor: "agent", actorRef: String(runId), launchId: null });
    expect(resolveChromeCaller(folder, ENV)).toMatchObject({ runId, hcTerminalId: "t9", folder });
    // The run it acts as, outside every workspace: ticketHere once dropped it, and found no ticket.
    const listed = await run("task.list", {}, asHim(backends, { actor: "agent", actorRef: String(runId), cwd: folder }));
    expect(listed.ticket).toBe(adopted.ticket);
  });

  test("a launch id is the whole answer: one naming an ended run is no run's, never the run in its terminal now", async () => {
    const old = createTicket({ project: "app", title: "Its old ticket" });
    const ended = createRun({ ticket_id: old.id, project: "app", folder, harness: "claude", terminal_backend: "hc", terminal_id: "t9", launch_id: "L-old", trust: "ask", started_by: "you" });
    endRun(ended.id, "stopped");
    await run("agent.adopt", { terminal: "t9", title: "Chat", draft: true }, asHim(backends));
    const env = { [LAUNCH_ID_VAR]: "L-old", ...ENV };
    expect(await tool(serverFor(folder, env), "ticket_view")).toMatchObject({ isError: true, result: { error: { code: "SESSION_RUN_ENDED" } } });
    expect(callerOf(env)).toEqual({ actor: "agent", actorRef: null, launchId: "L-old" });
    expect(agentHere({ launchId: "L-old", folder, terminal: callerEnvOf(env).terminal })).toMatchObject({ run: null, ticket: null });
  });

  test("a tmux pane matches in O(1) by TMUX_PANE first, falling back lazily to legacy cuddy window lookup only when direct lookup misses", () => {
    const asked: string[][] = [];
    const tmux = (answer: string, status = 0): TmuxRunner => (args) => {
      asked.push(args);
      return { status, stdout: answer, stderr: "", pid: 1, output: [], signal: null };
    };
    const TMUX_ENV = { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3" };
    // Stage 1: callerEnvOf identifies the pane directly without spawning tmux eagerly.
    expect(callerEnvOf(TMUX_ENV, tmux("cuddy-devbox-claude-x\tdevbox-claude-x\n")).terminal).toMatchObject({ backend: "tmux", ref: { machine: null, id: "%3" } });
    expect(asked.length).toBe(0);
    // Launch id and Herdr terminal still take precedence and never spawn tmux.
    expect(callerEnvOf({ ...TMUX_ENV, [LAUNCH_ID_VAR]: "L1" }, tmux("cuddy-x\tx")).terminal).toBeNull();
    expect(callerEnvOf({ ...TMUX_ENV, ...ENV }, tmux("cuddy-x\tx")).terminal).toEqual({ backend: "hc", ref: { machine: null, id: "t9" } });
    expect(asked.length).toBe(0);

    // His own shell's pane (no run in ledger, and legacy window lookup says main\tzsh) resolves to no run.
    const unowned = agentHere({ launchId: null, folder, terminal: callerEnvOf(TMUX_ENV, tmux("main\tzsh\n")).terminal });
    expect([unowned.run, unowned.ticket]).toEqual([null, null]);
    expect(asked.at(-1)).toEqual(["display-message", "-p", "-t", "%3", "#{session_name}\t#{window_name}"]);

    // Legacy window-named tmux run still resolves via lazy cuddyWindowOfPane fallback.
    const ticket = createTicket({ project: "app", title: "In tmux" });
    const inTmux = createRun({ ticket_id: ticket.id, project: "app", folder, harness: "claude", terminal_backend: "tmux", terminal_id: "devbox-claude-x", trust: "ask", started_by: "you" });
    const found = agentHere({ launchId: null, folder, terminal: callerEnvOf(TMUX_ENV, tmux("cuddy-devbox-claude-x\tdevbox-claude-x")).terminal });
    expect([found.run?.id, found.ticket?.slug]).toEqual([inTmux.id, ticket.slug]);

    // Direct pane-id run resolves in O(1) without calling tmux at all.
    const ticket2 = createTicket({ project: "app", title: "Adopted tmux pane" });
    const paneRun = createRun({ ticket_id: ticket2.id, project: "app", folder, harness: "claude", terminal_backend: "tmux", terminal_id: "%12", trust: "ask", started_by: "you" });
    const beforeDirect = asked.length;
    const direct = agentHere({ launchId: null, folder, terminal: callerEnvOf({ TMUX: TMUX_ENV.TMUX, TMUX_PANE: "%12" }, tmux("main\tzsh\n")).terminal });
    expect([direct.run?.id, direct.ticket?.slug]).toEqual([paneRun.id, ticket2.slug]);
    expect(asked.length).toBe(beforeDirect);
  });
});

// ── The Side Panel's requests over the bridge's socket ──────────────────────

describe("session.adopt_draft, ticket.promote, ticket.workspace_create and backend.select over the Chrome bridge's socket", () => {
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let chatDir: string;
  let repo: string;

  beforeEach(() => {
    const world = setupWorld();
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = world.dir;
    setLogPath(join(world.dir, "logs"));
    token = ensureChromeToken();
    chatDir = tmpDir();
    // A project of his whose workspaces are capped at one in flight.
    repo = makeRepoFixture(world.dir, "app", {
      withOrigin: true,
      yaml: `project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\n  base_branch: main\n  max_workspaces: 1\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n    addressable: true\n`,
    });
    registerProject("app", repo);
    const chat = (address: string) => ({ address, argv: ["env", "--", "claude"], cwd: chatDir, status: { state: "idle" as const, app: "claude-code" } });
    standins = makeStandins({ hc: { server: { name: "dev-server", version: "0.1.21", pid: 7777 }, terminals: [chat("t4"), chat("t5")] } });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", label: "tmux", attach: undefined, can: { ...hc.can, attach: false, machines: false, status: false } } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web);
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    web.stop();
    standins.shutdown();
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    teardownWorld();
  });

  /** What reached hc that types into a terminal: send, keys or interrupt. None may. */
  const typed = () => standins.calls("hc").filter((c) => ["send", "keys", "interrupt"].includes(String(c.argv[0])));

  test("session.adopt_draft: a chat becomes a draft's run, idempotently; with initialTask, his task on it; each broadcast", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const first = await ext.request("session.adopt_draft", { sessionKey: "hc:t4" }, "session.adopt_draft.result");
      expect(typeof first.runId).toBe("number");
      expect(first).toMatchObject({ ok: true, ticket: { project: DRAFT_PROJECT, status: "in_progress", draft: true } });
      expect(first.ticket.title.length).toBeGreaterThan(0);
      expect(first).not.toHaveProperty("task");
      expect(liveRunOfTicket(getTicketBySlug(first.ticket.slug)!.id)?.id).toBe(first.runId);

      // Again, by its terminal or by its run: the same run and ticket, nothing new made.
      const again = await ext.request("session.adopt_draft", { sessionKey: "hc:t4" }, "session.adopt_draft.result");
      const byRun = await ext.request("session.adopt_draft", { sessionKey: `run:${first.runId}` }, "session.adopt_draft.result");
      for (const r of [again, byRun]) expect([r.ok, r.runId, r.ticket.slug]).toEqual([true, first.runId, first.ticket.slug]);
      expect(listTickets({ includeDrafts: true })).toHaveLength(1);

      const withTask = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t5", initialTask: { title: "Make the header sticky", body: "On scroll" } },
        "session.adopt_draft.result",
      );
      expect(withTask).toMatchObject({ ok: true, ticket: { title: "Make the header sticky", draft: true }, task: { title: "Make the header sticky", source: "human" } });
      expect(withTask.task.ticketSlug).toBe(withTask.ticket.slug);
      expect(listTasks({ ticketSlug: withTask.ticket.slug })[0]!.messages.map((m) => m.body)).toEqual(["On scroll"]);

      await ext.next((m) => m.type === "threads.updated" && m.tickets?.some((t: { slug: string; draft?: boolean }) => t.slug === withTask.ticket.slug && t.draft === true));
      await ext.next((m) => m.type === "sessions.updated" && m.sessions.some((s: { key: string }) => s.key === `run:${withTask.runId}`));
      await ext.next((m) => m.type === "sea.updated");

      expect(await ext.request("session.adopt_draft", { sessionKey: "hc:t77" }, "session.adopt_draft.result")).toMatchObject({ ok: false, error: expect.stringContaining("no live terminal") });
      expect(await ext.request("session.adopt_draft", { sessionKey: "run:9999" }, "session.adopt_draft.result")).toMatchObject({ ok: false });
      expect(await ext.request("session.adopt_draft", { sessionKey: "" }, "session.adopt_draft.result")).toMatchObject({ ok: false, error: expect.stringContaining("sessionKey") });
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("ticket.promote, then ticket.workspace_create within max_workspaces; a draft in no project has none to make", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request("session.adopt_draft", { sessionKey: "hc:t4", title: "Fix the importer" }, "session.adopt_draft.result");
      const slug = adopted.ticket.slug as string;

      expect(await ext.request("ticket.workspace_create", { slug }, "ticket.workspace_create.result")).toMatchObject({ ok: false, error: expect.stringContaining("no registered project") });
      expect(await ext.request("ticket.promote", { slug }, "ticket.promote.result")).toMatchObject({ ok: false, error: expect.stringContaining(DRAFT_PROJECT) });
      const promoted = await ext.request("ticket.promote", { slug, project: "app" }, "ticket.promote.result");
      expect(promoted).toMatchObject({ ok: true, ticket: { slug, project: "app", title: "Fix the importer" } });
      expect(promoted.ticket).not.toHaveProperty("draft");
      await ext.next((m) => m.type === "threads.updated" && m.tickets?.some((t: { slug: string; project: string; draft?: boolean }) => t.slug === slug && t.project === "app" && !t.draft));

      const made = await ext.request("ticket.workspace_create", { slug }, "ticket.workspace_create.result");
      expect(made).toMatchObject({ ok: true, workspace: { project: "app", branch: slug, ticketSlug: slug } });
      expect(existsSync(made.workspace.dir)).toBe(true);
      const ws = getWorkspaceByTicketId(getTicketBySlug(slug)!.id)!;
      expect(ws.dir).toBe(made.workspace.dir);
      expect(await ext.request("ticket.workspace_create", { slug }, "ticket.workspace_create.result")).toMatchObject({ ok: false, error: expect.stringContaining("has a workspace already") });

      // Work in flight in it: the project's one workspace is taken, so another ticket's is refused by the cap.
      git(primaryCheckout(ws), "commit", "-q", "--allow-empty", "-m", "work in flight");
      const next = createTicket({ project: "app", title: "The next one" });
      expect(await ext.request("ticket.workspace_create", { slug: next.slug }, "ticket.workspace_create.result")).toMatchObject({ ok: false, error: expect.stringContaining("WIP cap reached") });
      expect(getWorkspaceByTicketId(next.id)).toBeNull();
      expect(await ext.request("ticket.workspace_create", { slug: "cuddy-9999" }, "ticket.workspace_create.result")).toMatchObject({ ok: false });
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("concurrent session.adopt_draft requests for the same terminal recover idempotently and create both initialTasks", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const [a, b] = await Promise.all([
        ext.request("session.adopt_draft", { sessionKey: "hc:t4", initialTask: { title: "First concurrent task" } }, "session.adopt_draft.result"),
        ext.request("session.adopt_draft", { sessionKey: "hc:t4", initialTask: { title: "Second concurrent task" } }, "session.adopt_draft.result"),
      ]);
      expect([a.ok, b.ok]).toEqual([true, true]);
      expect(a.runId).toBe(b.runId);
      expect(a.ticket.slug).toBe(b.ticket.slug);
      expect(listTickets({ includeDrafts: true })).toHaveLength(1);
      expect(listTasks({ ticketSlug: a.ticket.slug }).map((t) => t.title).sort()).toEqual(["First concurrent task", "Second concurrent task"]);
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("session.adopt_draft migrates pending/queued annotations and agent-owned browser bindings from hc:tN to run:<id>", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // Seed a queued pending annotation and an agent-owned browser_connect binding on hc:t4 before Track.
      const ann = createAnnotation({
        ticketSlug: null,
        sessionId: "hc:t4",
        comment: "Button wraps on mobile",
        kind: "note",
      });
      markAnnotationQueued([ann.id], "Please fix button wrap");
      web.chrome.syncTabs([{ tabId: 77, windowId: 1, url: "http://127.0.0.1:3000/", title: "App", active: true }]);
      await web.chrome.bindTab(77, "hc:t4", "agent", { url: "http://127.0.0.1:3000/", title: "App" });

      const adopted = await ext.request("session.adopt_draft", { sessionKey: "hc:t4" }, "session.adopt_draft.result");
      expect(adopted.ok).toBe(true);
      const runKey = `run:${adopted.runId}`;
      const afterAnn = listAnnotations({ includeAll: true }).find((a) => a.id === ann.id)!;
      expect(afterAnn.sessionId).toBe(runKey);
      expect(afterAnn.ticketSlug).toBe(adopted.ticket.slug);
      expect(afterAnn.deliveryState).toBe("queued");

      const binding = web.chrome.listBindings().find((b) => b.tabId === 77);
      expect(binding).toMatchObject({ tabId: 77, sessionKey: runKey, boundBy: "agent" });
      await ext.next((m) => m.type === "bindings.updated" && m.bindings.some((b: { tabId: number; sessionKey: string; boundBy: string }) => b.tabId === 77 && b.sessionKey === runKey && b.boundBy === "agent"));
      // Adopting itself never typed into the terminal.
      expect(typed()).toEqual([]);
      // Explicit Send now (deliver) delivers the migrated queued pin to the adopted run cleanly!
      const delivered = await ext.request("annotation.triage", { annotationId: ann.id, action: "deliver" }, "annotation.triage.result");
      expect(delivered).toMatchObject({ ok: true, status: "sent" });
      expect(listAnnotations({ includeAll: true }).find((a) => a.id === ann.id)!.deliveryState).toBe("sent");
    } finally {
      ext.close();
    }
  });

  test("cross-project promotion is refused when a draft already owns a live workspace in another project", async () => {
    const betaRepo = makeRepoFixture(dirname(repo), "beta", {
      withOrigin: true,
      yaml: `project:\n  name: beta\n  workspaces_dir: ${join(dirname(repo), "workspaces", "beta")}\n  base_branch: main\n  max_workspaces: 2\nservices: {}\n`,
    });
    registerProject("beta", betaRepo);
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request("session.adopt_draft", { sessionKey: "hc:t4", project: "app", title: "Alpha draft" }, "session.adopt_draft.result");
      const slug = adopted.ticket.slug as string;
      const made = await ext.request("ticket.workspace_create", { slug }, "ticket.workspace_create.result");
      expect(made.ok).toBe(true);
      const refused = await ext.request("ticket.promote", { slug, project: "beta" }, "ticket.promote.result");
      expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("live workspace") });
      expect(getTicketBySlug(slug)).toMatchObject({ draft: true, project: "app" });
      // Promoting into its own workspace's project succeeds.
      expect(await ext.request("ticket.promote", { slug, project: "app" }, "ticket.promote.result")).toMatchObject({ ok: true, ticket: { slug, project: "app" } });
    } finally {
      ext.close();
    }
  });

  test("promotion reconciles historical ended runs, events, and tool_calls into the target project (and drops tool_calls for telemetry-excluded targets)", async () => {
    const betaRepo = makeRepoFixture(dirname(repo), "beta", { withOrigin: true });
    registerProject("beta", betaRepo);
    updateTelemetrySettings({ enabled: true, excludedProjects: ["beta"] });
    const now = Date.now();

    // Case 1: promote chat -> app (non-excluded): ended run, task events, and tool_calls move to app's Insights.
    const draftApp = createTicket({ project: DRAFT_PROJECT, title: "Scratch to app", draft: true });
    const endedRun = endRun(
      createRun({ ticket_id: draftApp.id, project: DRAFT_PROJECT, folder: chatDir, harness: "claude", terminal_backend: "hc", launch_id: null, trust: "ask", started_by: "you", started_at: now - 60_000 }).id,
      "exited",
      now - 10_000,
    );
    const task = createTask({ ticketSlug: draftApp.slug, title: "Draft task", source: "agent" }, { now: () => now - 50_000 });
    resolveTask(task.id, { now: () => now - 20_000 });
    expect(recordToolCall({ surface: "mcp", tool: "task_add", ok: true, code: null, field: null, durationMs: 8, runId: endedRun.id, ticketId: draftApp.id, project: DRAFT_PROJECT, at: now - 40_000 })).toBe(true);

    promoteTicket(draftApp.slug, { project: "app" }, now);
    const appInsights = computeInsights({ project: "app", now: now + 1_000 });
    expect([appInsights.summary.runsCount, appInsights.summary.tasksCompleted, appInsights.summary.toolCallsCount]).toEqual([1, 1, 1]);
    expect(computeInsights({ project: DRAFT_PROJECT, now: now + 1_000 }).summary).toMatchObject({ runsCount: 0, tasksCompleted: 0, toolCallsCount: 0 });
    expect(getRun(endedRun.id)?.project).toBe("app");

    // Case 2: promote chat -> beta (telemetry-excluded): historical tool_calls for the draft are purged rather than retained under an excluded project.
    const draftBeta = createTicket({ project: DRAFT_PROJECT, title: "Scratch to excluded", draft: true });
    expect(recordToolCall({ surface: "mcp", tool: "task_add", ok: true, code: null, field: null, durationMs: 5, ticketId: draftBeta.id, project: DRAFT_PROJECT, at: now - 30_000 })).toBe(true);
    promoteTicket(draftBeta.slug, { project: "beta" }, now);
    const remaining = (getDb().query("SELECT COUNT(*) AS n FROM tool_calls WHERE ticket_id = ?").get(draftBeta.id) as { n: number }).n;
    expect(remaining).toBe(0);
  });

  test("unassigned chat draft cannot file unusable non-draft backlog tickets into the synthetic chat project", () => {
    const draft = createTicket({ project: DRAFT_PROJECT, title: "Unassigned chat", draft: true });
    const run = createRun({ ticket_id: draft.id, project: DRAFT_PROJECT, folder: chatDir, harness: "claude", terminal_backend: "hc", launch_id: null, trust: "ask", started_by: "you", terminal_id: "t4" });
    const here = agentHere({ launchId: null, folder: chatDir, runId: run.id });
    expect(() => fileTicket(here, { title: "Follow-up", description: "Detail", reason: "Found while exploring" }, { asAgent: true })).toThrow(/no registered project/);
    expect(listTickets()).toEqual([]);
  });

  test("backend.select: hc and tmux each saved to config.yaml (hc, the default, by leaving it out), told to every client; tmux refuses a Side Panel launch, saying why", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      const welcome = await ext.hello(token);
      expect(welcome.terminalBackend).toMatchObject({ id: "hc", availableBackends: ["hc", "tmux"] });

      const toTmux = await ext.request("backend.select", { backend: "tmux" }, "backend.select.result");
      expect(toTmux).toMatchObject({ ok: true, terminalBackend: { id: "tmux", capabilities: { attach: false }, availableBackends: ["hc", "tmux"] } });
      expect(readFileSync(userConfigPath(), "utf8")).toContain("terminal_backend: tmux");
      expect(loadUserConfig().terminal_backend).toBe("tmux");
      await ext.next((m) => m.type === "backend.updated" && m.terminalBackend.id === "tmux");
      const launched = await ext.request("terminal.launch", { machine: null, mode: "agent", harness: "claude", cwd: chatDir }, "terminal.launch.result");
      expect(launched).toMatchObject({ ok: false, error: expect.stringContaining("can't attach") });

      const toHc = await ext.request("backend.select", { backend: "hc" }, "backend.select.result");
      expect(toHc).toMatchObject({ ok: true, terminalBackend: { id: "hc" } });
      expect(readFileSync(userConfigPath(), "utf8")).not.toContain("terminal_backend");
      await ext.next((m) => m.type === "backend.updated" && m.terminalBackend.id === "hc");

      expect(await ext.request("backend.select", { backend: "screen" }, "backend.select.result")).toMatchObject({ ok: false, error: expect.stringContaining("hc | tmux") });
      expect(loadUserConfig().terminal_backend).toBe("hc");
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });
});

// ── terminal_backend ────────────────────────────────────────────────────────

describe("terminal_backend: where new terminals start", () => {
  afterEach(resetLedger);

  test("hc unless config.yaml says tmux; saving hc takes the line out; anything else is refused by config set", async () => {
    freshLedger();
    expect(loadUserConfig().terminal_backend).toBe("hc");
    const backends = { hc: fakeTerminal("hc").terminal, tmux: fakeTerminal("tmux").terminal };
    expect(await refusalOf(run("config.set", { terminal_backend: "screen" }, asHim(backends)))).toMatchObject({ code: "USAGE", detail: { field: "terminal_backend" } });
    await run("config.set", { terminal_backend: "tmux" }, asHim(backends));
    expect(readFileSync(userConfigPath(), "utf8")).toBe("terminal_backend: tmux\n");
    saveUserConfig({ terminal_backend: "hc" });
    expect(readFileSync(userConfigPath(), "utf8")).toBe("");
  });

  test("the facts read tmux's terminals while it is chosen, with no live run there", async () => {
    freshLedger();
    const tmux = fakeTerminal("tmux");
    const backends = { hc: fakeTerminal("hc").terminal, tmux: tmux.terminal };
    const read = () => readFacts({ terminals: backends, transcripts: () => null, fuel: async () => [], home: "devbox", homeBootedAt: null });
    expect((await read()).sources.some((s) => s.backend === "tmux")).toBe(false);
    saveUserConfig({ terminal_backend: "tmux" });
    expect((await read()).sources.find((s) => s.backend === "tmux")).toMatchObject({ reach: "reachable", machine: null });
    expect(tmux.calls).toContain("list");
  });

  test("cuddy start runs the agent in the chosen backend, and its run keeps it", async () => {
    const world = setupWorld();
    try {
      world.project("app");
      const ticket = createTicket({ project: "app", title: "Weekly planner" });
      saveUserConfig({ terminal_backend: "tmux" });
      const hc = fakeTerminal("hc");
      const tmux = fakeTerminal("tmux");
      const deps: LaunchDeps = {
        backends: { hc: hc.terminal, tmux: tmux.terminal },
        now: Date.now,
        home: "devbox",
        harness: () => ({ ...claudeHarness, available: async () => ({ ok: true }), usage: async () => null }),
        memory: () => decideMemoryGate({ machine: null, reading: { freeMb: 8000, totalMb: 16000 }, thresholdMb: 1024, users: [] }),
      };
      const started = await startAgent(
        { ticket, harness: "claude", machine: null, trust: "ask", kickoff: true, take: false, force: { lowMemory: false }, actor: "you", actorRef: null },
        deps,
      );
      expect(getRun(started.run.id)).toMatchObject({ terminal_backend: "tmux", terminal_id: `devbox-claude-${ticket.slug}` });
      expect(started.attach).toEqual(["tmux", "attach", `devbox-claude-${ticket.slug}`]);
      expect([hc.calls.includes("run"), tmux.calls.includes("run")]).toEqual([false, true]);
    } finally {
      teardownWorld();
    }
  });
});

// ── The cuddy tools for a harness launched outside every workspace ──────────

describe("runlessLaunch outside every workspace: the cuddy tools for that process alone, nothing written into the folder", () => {
  let savedHome: string | undefined;
  let folder: string;
  const runtime = () => join(cuddyDir(), "runtime");
  const modeOf = (path: string) => statSync(path).mode & 0o777;

  beforeEach(() => {
    freshLedger();
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = tmpDir();
    folder = tmpDir();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    resetLedger();
  });

  test("claude: --mcp-config, a 0600 runtime file under CUDDY_HOME naming cuddy mcp at the folder", async () => {
    const { launch, workspace, wiring } = await runlessLaunch(HARNESS.claude, folder);
    const [binary, flag, file] = launch.argv;
    expect([binary, flag, launch.argv.length, workspace]).toEqual(["claude", "--mcp-config", 3, null]);
    expect(dirname(file!)).toBe(runtime());
    expect(file!).toMatch(/\/mcp-[0-9a-f]{16}\.json$/);
    expect(wiring).toEqual({ wrote: [file!], skipped: [] });
    const server = JSON.parse(readFileSync(file!, "utf8")).mcpServers.cuddy as { args: string[]; env: Record<string, string> };
    expect(server.args.slice(-2)).toEqual(["mcp", folder]);
    expect(server.env).toEqual({ CUDDY_HOME: process.env.CUDDY_HOME! });
    expect([modeOf(file!), modeOf(runtime())]).toEqual([0o600, 0o700]);
    expect(launch.unset).toContain(LAUNCH_ID_VAR);
    expect(launch.env).toEqual({});
    expect(readdirSync(folder)).toEqual([]);
    // The same folder again: the same file, written again whole.
    expect((await runlessLaunch(HARNESS.claude, folder)).launch.argv).toEqual(launch.argv);
    expect(readdirSync(runtime())).toEqual([basename(file!)]);
  });

  test("codex: -c mcp_servers.cuddy on its command line, passed what says which terminal it runs in; nothing written anywhere", async () => {
    const { launch, wiring } = await runlessLaunch(HARNESS.codex, folder);
    expect(launch.argv.slice(0, 2)).toEqual(["codex", "-c"]);
    expect(launch.argv).toHaveLength(3);
    const key = "mcp_servers.cuddy=";
    expect(launch.argv[2]!.startsWith(key)).toBe(true);
    const { value } = Bun.TOML.parse(`value = ${launch.argv[2]!.slice(key.length)}`) as { value: { args: string[]; env: Record<string, string>; env_vars: string[]; default_tools_approval_mode: string } };
    expect(value.args.slice(-2)).toEqual(["mcp", folder]);
    expect(value.env).toEqual({ CUDDY_HOME: process.env.CUDDY_HOME! });
    expect(value.env_vars).toEqual([...CALLER_ENV_VARS]);
    expect(value.default_tools_approval_mode).toBe("approve");
    expect(wiring).toEqual({ wrote: [], skipped: [] });
    expect(readdirSync(folder)).toEqual([]);
    expect(existsSync(runtime())).toBe(false);
  });

  test("pi: -e without --approve (preserving project trust), a 0600 runtime extension under CUDDY_HOME calling cuddy __tool-call at the folder", async () => {
    const { launch, wiring } = await runlessLaunch(HARNESS.pi, folder);
    const file = launch.argv[2]!;
    expect(launch.argv).toEqual(["pi", "-e", file]);
    expect(launch.argv).not.toContain("--approve");
    expect(dirname(file)).toBe(runtime());
    expect(file).toMatch(/\/pi-[0-9a-f]{16}\.ts$/);
    expect(wiring).toEqual({ wrote: [file], skipped: [] });
    const source = readFileSync(file, "utf8");
    expect(source).toContain(`const WORKSPACE = ${JSON.stringify(folder)};`);
    expect(source).toContain(JSON.stringify(["__tool-call", folder]).slice(1, -1));
    expect(source).toContain('"name": "ticket_view"');
    expect(modeOf(file)).toBe(0o600);
    expect(readdirSync(folder)).toEqual([]);
  });

  test("agy: the bare binary, with no flag for its tools, and nothing written in the folder or under CUDDY_HOME", async () => {
    const { launch, workspace, wiring } = await runlessLaunch(HARNESS.agy, folder);
    expect([launch.argv, workspace, wiring]).toEqual([["agy"], null, null]);
    expect(launch.unset).toContain(LAUNCH_ID_VAR);
    expect(readdirSync(folder)).toEqual([]);
    expect(existsSync(runtime())).toBe(false);
  });

  test("the tools it is given answer for the folder: cuddy mcp there serves them, with no ticket until its chat is adopted", async () => {
    const server = serverFor(folder, { HC_TERMINAL_ID: "t3", ...SOCKET });
    expect(server.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["ticket_view", "task_add", "loop_view"]));
    expect(await tool(server, "ticket_view")).toMatchObject({ isError: true, result: { error: { code: "NO_TICKET_HERE" } } });
    expect(getDb()).toBeTruthy();
  });
});
