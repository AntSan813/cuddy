/**
 * Insights: migration 0024 (tool_calls), the always-on Tier 0
 * events (`task.status`, `annotation.triaged`), the opt-in Tier 1 tool-call
 * record (core/telemetry.ts) on the command line and over MCP, the
 * insights query engine and ticket timeline (core/insights.ts), and the
 * hub's insights.* WebSocket requests. Every ledger and config.yaml is a
 * temp one (setDbPath, setUserConfigPath): nothing touches ~/.cuddy.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cliContext } from "../src/cli/verbs";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { attachAnnotationToTask, createAnnotation, createTaskForAnnotation, dismissAnnotation } from "../src/core/annotations";
import { ChromeThreadStore } from "../src/core/chrome-threads";
import { ensureChromeToken } from "../src/core/chrome-token";
import { getDb, openLedger, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import { blockedSpansOf, computeInsights, computeTicketTimeline, LEAD_RULES, OPEN_BLOCK_CAP_MS, type BlockEventRow } from "../src/core/insights";
import { appendEvent, dataOf, type EventRow } from "../src/core/ledger/events";
import { createRun, endRun, type Run } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { changeLoop, type LoopChange } from "../src/core/loop";
import { editProject } from "../src/core/project-edit";
import { registerProject } from "../src/core/registry";
import { rehearse } from "../src/core/rehearse";
import {
  blockTask,
  completeTask,
  createTask,
  getTask,
  reopenTask,
  resolveTask,
  startTask,
  unblockTask,
  unblockTaskWithReply,
  updateTask,
  type Task,
} from "../src/core/tasks";
import { clearToolCalls, isTelemetryEnabled, recordToolCall, telemetrySettings, UNKNOWN_TOOL, updateTelemetrySettings } from "../src/core/telemetry";
import { createTicket, type Ticket } from "../src/core/tickets";
import { loadUserConfig, resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { callVerb, verbNamed } from "../src/core/verbs";
import { callTool } from "../src/mcp/protocol";
import { serverFor } from "../src/mcp/tools";
import { CuddyError } from "../src/ui";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { applyMigrations } from "./db-test-helpers";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The moment every insights test reads at: fixed, so each window is too. */
const NOW = Date.UTC(2026, 10, 30, 12);

const quietly = <T>(fn: () => T): T => {
  const orig = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = orig;
  }
};

function refusal(fn: () => unknown): CuddyError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CuddyError) return err;
    throw err;
  }
  throw new Error("expected a CuddyError");
}

const columnsOf = (db: Database, table: string) => (db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);

const eventsOfKind = (kind: string, db: Database = getDb()): EventRow[] => db.query("SELECT * FROM events WHERE kind = ? ORDER BY id").all(kind) as EventRow[];
const toolCallRows = () => getDb().query("SELECT * FROM tool_calls ORDER BY id").all() as Record<string, unknown>[];

/** A fresh temp ledger, config.yaml and log folder for each test. */
let home: string;
beforeEach(() => {
  home = tmpDir();
  setDbPath(join(home, "cuddy.db"));
  setUserConfigPath(join(home, "config.yaml"));
  setLogPath(join(home, "logs"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

/** A run of `ticket`'s, started at `at` (ended at `endedAt`, when given). */
function seedRun(ticket: Ticket, o: { at: number; endedAt?: number; launchId?: string; folder?: string; harness?: Run["harness"] }): Run {
  const run = createRun({
    ticket_id: ticket.id,
    project: ticket.project,
    folder: o.folder ?? "/nowhere",
    harness: o.harness ?? "claude",
    terminal_backend: "hc",
    launch_id: o.launchId ?? null,
    trust: "auto",
    started_by: "you",
    started_at: o.at,
  });
  return o.endedAt === undefined ? run : endRun(run.id, "exited", o.endedAt);
}

/** A watcher's event on `run`, at `at`. */
const runEvent = (run: Run, kind: "run.blocked" | "run.unblocked" | "run.ended", at: number, data: Record<string, unknown> = {}) =>
  appendEvent({ kind, actor: "daemon", project: run.project, ticket_id: run.ticket_id, run_id: run.id, at, data });

/** One recorded tool call, written as recordToolCall writes it. */
function seedToolCall(at: number, tool: string, surface: "cli" | "mcp", ok: boolean, o: { code?: string; field?: string; ms?: number; project?: string | null } = {}): void {
  getDb()
    .query("INSERT INTO tool_calls (at, run_id, ticket_id, project, surface, tool, ok, code, field, duration_ms) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)")
    .run(at, o.project ?? null, surface, tool, ok ? 1 : 0, ok ? null : (o.code ?? "USAGE"), ok ? null : (o.field ?? null), o.ms ?? 10);
}

const atClock = (at: number) => ({ now: () => at });
const loopAt = (slug: string, change: LoopChange, at: number, by: "agent" | "human" = "agent") => changeLoop(slug, by, change, atClock(at));

// ── Migration 0024 ──────────────────────────────────────────────────────────

describe("migration 0024: tool_calls", () => {
  /** A v1 ledger brought to 0023 and used: a ticket's tasks, an annotation, loop and v2 events in it, as his live one is before this lands. */
  function atV1Plus0023(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "cuddy.db");
    buildV1Database(path);
    applyMigrations(path, 23);
    const db = new Database(path);
    db.run("INSERT INTO tasks (id, ticket_slug, title, source, created_at, updated_at) VALUES ('tsk-a00001', 'cuddy-1', 'one', 'agent', 1, 1)");
    db.run("INSERT INTO annotations (id, ticket_slug, comment, created_at, updated_at) VALUES ('ann-00000001', 'cuddy-1', 'a pin', 2, 2)");
    db.run("INSERT INTO loop_events (ticket_slug, at, by, type) VALUES ('cuddy-1', 3, 'agent', 'init')");
    db.run("INSERT INTO events (kind, at, actor, data) VALUES ('run.blocked', 4, 'daemon', '{}')");
    db.close();
    return { dir, path };
  }

  test("rehearsed on a copy of a populated ledger at 0023: it applies 0024 (and 0025 after it), adds tool_calls empty, and every table there was keeps its count", () => {
    const { dir, path } = atV1Plus0023();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applied).toEqual([24, 25, 26]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([{ table: "tool_calls", before: null, after: 0 }]);
    expect(report.tables.filter((t) => t.before !== null && t.before !== t.after)).toEqual([]);
    for (const table of ["tasks", "annotations", "loop_events"]) expect(report.tables.find((t) => t.table === table)).toEqual({ table, before: 1, after: 1 });
  });

  test("migrated: its columns, no CHECK on its surface, its three indexes, and every other table's rows and schema as they were", () => {
    const { dir, path } = atV1Plus0023();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      const schemaBefore = db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const eventsBefore = db.query("SELECT * FROM events ORDER BY id").all();
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([24, 25, 26]);
      expect(columnsOf(db, "tool_calls")).toEqual(["id", "at", "run_id", "ticket_id", "project", "surface", "tool", "ok", "code", "field", "duration_ms"]);
      db.run("INSERT INTO tool_calls (at, surface, tool, ok, duration_ms) VALUES (1, 'a-later-surface', 'x', 1, 0)");
      const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tool_calls' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((i) => i.name);
      expect(indexes).toEqual(["idx_tool_calls_at", "idx_tool_calls_project_at", "idx_tool_calls_tool_ok"]);
      const schemaAfter = db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'tool_calls' ORDER BY name").all();
      // 0025 adds tickets.draft and 0026 adds runs.features_json, and nothing else.
      const schemaAsAt0024 = (rows: unknown[]): unknown[] =>
        (rows as { name: string; sql: string | null }[]).map((r) =>
          r.name === "tickets"
            ? { ...r, sql: r.sql?.replace(/, draft INTEGER NOT NULL DEFAULT 0\s*\)$/, ")") ?? null }
            : r.name === "runs"
              ? { ...r, sql: r.sql?.replace(/, features_json TEXT/, "") ?? null }
              : r,
        );
      expect(schemaAsAt0024(schemaAfter)).toEqual(schemaBefore);
      expect(db.query("SELECT * FROM events ORDER BY id").all()).toEqual(eventsBefore);
    } finally {
      db.close();
    }
  });
});

// ── Tier 0: task.status and annotation.triaged ──────────────────────────────

describe("Tier 0: every task move and annotation triage is an event, in the same transaction, with none of his words", () => {
  const TITLE = "Fix the secret checkout flow";
  const REASON = "waiting on the private API key";
  const NOTE = "patched the hidden branch";
  let ticket: Ticket;
  let task: Task;

  beforeEach(() => {
    ticket = createTicket({ project: "app", title: "Weekly planner" });
    task = createTask({ ticketSlug: ticket.slug, title: TITLE, source: "agent" }, atClock(1_000));
  });

  const moves = () => eventsOfKind("task.status").map((e) => ({ actor: e.actor, at: e.at, project: e.project, ticket_id: e.ticket_id, data: dataOf(e) }));

  test("start, block, unblock, complete, reopen, resolve: one event each, {taskId, from, to, source, kind}, as whoever moved it", () => {
    const agent = { actor: "agent" as const };
    startTask(task.id, {}, { ...atClock(2_000), ...agent });
    blockTask(task.id, REASON, { ...atClock(3_000), ...agent });
    unblockTask(task.id, atClock(4_000));
    completeTask(task.id, { actor: "agent", note: NOTE }, atClock(5_000));
    reopenTask(task.id, atClock(6_000));
    resolveTask(task.id, atClock(7_000));
    const base = { taskId: task.id, source: "agent", kind: "task" };
    const at = { project: "app", ticket_id: ticket.id };
    expect(moves()).toEqual([
      { actor: "agent", at: 2_000, ...at, data: { ...base, from: "todo", to: "doing" } },
      { actor: "agent", at: 3_000, ...at, data: { ...base, from: "doing", to: "blocked" } },
      { actor: "you", at: 4_000, ...at, data: { ...base, from: "blocked", to: "doing" } },
      { actor: "agent", at: 5_000, ...at, data: { ...base, from: "doing", to: "done" } },
      { actor: "you", at: 6_000, ...at, data: { ...base, from: "done", to: "todo" } },
      { actor: "you", at: 7_000, ...at, data: { ...base, from: "todo", to: "done" } },
    ]);
    const written = JSON.stringify(getDb().query("SELECT * FROM events").all());
    for (const words of [TITLE, REASON, NOTE]) expect(written).not.toContain(words);
  });

  test("what isn't a move writes nothing: a reword, a start of a task already doing, a new block reason, a finished task's block", () => {
    updateTask(task.id, { title: "Reworded" }, atClock(2_000));
    startTask(task.id, {}, atClock(3_000));
    startTask(task.id, {}, atClock(4_000));
    blockTask(task.id, "one", atClock(5_000));
    blockTask(task.id, "two", atClock(6_000));
    expect(moves().map((m) => [m.data.from, m.data.to])).toEqual([["todo", "doing"], ["doing", "blocked"]]);
    resolveTask(task.id, atClock(7_000));
    // blockTask takes a done task: where it stands doesn't change, so it never reads as a reopen.
    blockTask(task.id, "after it was done", atClock(8_000));
    unblockTask(task.id, atClock(9_000));
    expect(moves().map((m) => [m.data.from, m.data.to])).toEqual([["todo", "doing"], ["doing", "blocked"], ["blocked", "done"]]);
  });

  test("the move and its event commit together: an event that can't be written takes the move back, and a refused move writes no event", () => {
    getDb().run("CREATE TRIGGER no_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'events are closed'); END");
    expect(() => startTask(task.id, {}, atClock(2_000))).toThrow("events are closed");
    expect(getTask(task.id)!.status).toBe("todo");
    getDb().run("DROP TRIGGER no_events");
    expect(refusal(() => unblockTaskWithReply(task.id, { body: "go on" }, atClock(3_000))).code).toBe("TASK_NOT_BLOCKED");
    expect(moves()).toEqual([]);
  });

  test("a store on a ledger of its own writes its events there, never into getDb()'s", () => {
    const own = openLedger(join(tmpDir(), "own.db"));
    try {
      const mine = createTask({ title: "Somewhere else", validateTicket: false }, { db: own, now: () => 1_000 });
      startTask(mine.id, {}, { db: own, now: () => 2_000 });
      expect(eventsOfKind("task.status", own).map((e) => [e.ticket_id, dataOf(e).to])).toEqual([[null, "doing"]]);
      expect(eventsOfKind("task.status")).toEqual([]);
    } finally {
      own.close();
    }
  });

  test("the task verbs write the move as their caller's: an agent's call, or his with --agent, is the agent's", async () => {
    const his = { ...cliContext({}), interactive: null, now: () => 2_000 };
    const agents = { ...his, actor: "agent" as const };
    await callVerb(verbNamed("task.start"), agents, () => ({ id: task.id }));
    await callVerb(verbNamed("task.block"), his, () => ({ id: task.id, reason: REASON }));
    await callVerb(verbNamed("task.unblock"), his, () => ({ id: task.id }));
    await callVerb(verbNamed("task.done"), his, () => ({ id: task.id, agent: true }));
    expect(moves().map((m) => [m.actor, m.data.to])).toEqual([["agent", "doing"], ["you", "blocked"], ["you", "doing"], ["agent", "done"]]);
  });

  test("attach, create_task, dismiss: one annotation.triaged each, {annotationId, action, triagedBy, taskId}; never his comment or the reason; attaching to a finished task reopens it as a move", () => {
    const COMMENT = "the button text is a private joke";
    const WHY = "a duplicate of the private one";
    const pin = (at: number) => createAnnotation({ ticketSlug: ticket.slug, comment: COMMENT, kind: "note" }, atClock(at));
    const a = pin(2_000);
    const b = pin(2_001);
    const c = pin(2_002);
    resolveTask(task.id, atClock(2_500));
    attachAnnotationToTask(a.id, task.id, "agent", atClock(3_000));
    const made = createTaskForAnnotation(b.id, { by: "human" }, atClock(4_000));
    dismissAnnotation(c.id, WHY, "agent", atClock(5_000));
    expect(eventsOfKind("annotation.triaged").map((e) => ({ actor: e.actor, at: e.at, ticket_id: e.ticket_id, project: e.project, data: dataOf(e) }))).toEqual([
      { actor: "agent", at: 3_000, ticket_id: ticket.id, project: "app", data: { annotationId: a.id, action: "attach", triagedBy: "agent", taskId: task.id } },
      { actor: "you", at: 4_000, ticket_id: ticket.id, project: "app", data: { annotationId: b.id, action: "create_task", triagedBy: "human", taskId: made.task.id } },
      { actor: "agent", at: 5_000, ticket_id: ticket.id, project: "app", data: { annotationId: c.id, action: "dismiss", triagedBy: "agent", taskId: null } },
    ]);
    // The finished task he annotated is open again: a move of its own, the agent's who attached it.
    expect(moves().slice(-1)).toEqual([
      { actor: "agent", at: 3_000, project: "app", ticket_id: ticket.id, data: { taskId: task.id, from: "done", to: "todo", source: "human", kind: "task" } },
    ]);
    const written = JSON.stringify(getDb().query("SELECT * FROM events").all());
    for (const words of [COMMENT, WHY]) expect(written).not.toContain(words);
  });

  test("ChromeThreadStore transitions (createThread, addReply, markThreadDone, markTicketThreadsDone, resolveThread, reopenThread) emit task.created and task.status", () => {
    const store = new ChromeThreadStore({ db: getDb(), now: () => 2_000 });
    const t1 = store.createThread({ body: "Private feedback 1", author: "agent", ticketSlug: ticket.slug, now: 2_000 });
    store.addReply(t1.id, { author: "agent", body: "Ack", now: 3_000 });
    store.markThreadDone(t1.id, 4_000);
    store.resolveThread(t1.id, 5_000);
    store.reopenThread(t1.id, 6_000);
    const t2 = store.createThread({ body: "Private feedback 2", author: "user", ticketSlug: ticket.slug, now: 7_000 });
    store.markTicketThreadsDone(ticket.slug, 8_000);

    expect(
      eventsOfKind("task.created")
        .filter((e) => dataOf(e).taskId === t1.id || dataOf(e).taskId === t2.id)
        .map((e) => [dataOf(e).taskId, e.actor, dataOf(e).source, dataOf(e).kind]),
    ).toEqual([
      [t1.id, "agent", "agent", "note"],
      [t2.id, "you", "human", "note"],
    ]);
    expect(moves().map((m) => [m.data.taskId, m.actor, m.data.from, m.data.to])).toEqual([
      [t1.id, "agent", "todo", "doing"],
      [t1.id, "agent", "doing", "review"],
      [t1.id, "you", "review", "done"],
      [t1.id, "you", "done", "doing"],
      [t1.id, "agent", "doing", "review"],
      [t2.id, "agent", "todo", "review"],
    ]);
    const written = JSON.stringify(getDb().query("SELECT * FROM events").all());
    for (const secret of ["Private feedback 1", "Private feedback 2", "Ack"]) expect(written).not.toContain(secret);
  });
});

// ── Tier 1: tool calls, opt-in ──────────────────────────────────────────────

describe("Tier 1: tool calls are recorded only when he turns them on, content-free, never for an excluded project", () => {
  const LAUNCH = "L-insights";
  let ticket: Ticket;
  let wsDir: string;
  let run: Run;

  beforeEach(() => {
    ticket = createTicket({ project: "app", title: "Weekly planner" });
    wsDir = tmpDir();
    run = seedRun(ticket, { at: Date.now() - MIN, launchId: LAUNCH, folder: wsDir });
  });

  /** A task.list (answers) and a task.view of a task there isn't (refused) on the command line as `env` says who; then the same over MCP. */
  async function callEverywhere(env: Record<string, string>): Promise<void> {
    const ctx = { ...cliContext(env), interactive: null };
    await callVerb(verbNamed("task.list"), ctx, () => ({ ticket: ticket.slug }));
    await callVerb(verbNamed("task.view"), ctx, () => ({ id: "tsk-0badc0de" })).catch(() => null);
    const server = serverFor(wsDir, { CUDDY_LAUNCH_ID: LAUNCH });
    await callTool(server, "task_list", {});
    await callTool(server, "task_view", { id: "tsk-0badc0de" });
    await callTool(server, "a_tool_it_made_up_secretly", {});
  }

  test("off by default: no telemetry block, nothing recorded, and the settings say so", async () => {
    expect(telemetrySettings()).toEqual({ enabled: false, excludedProjects: [] });
    expect(isTelemetryEnabled()).toBe(false);
    await callEverywhere({ CUDDY_LAUNCH_ID: LAUNCH });
    // Off costs a call nothing: where it ran is never even looked up.
    let asked = 0;
    expect(recordToolCall({ surface: "cli", tool: "x", ok: true, code: null, field: null, durationMs: 1 }, () => (asked++, {}))).toBe(false);
    expect(asked).toBe(0);
    expect(toolCallRows()).toEqual([]);
  });

  test("on: each command-line and MCP call is one row of ids and outcomes, with the agent's run, ticket and project; his own call has no run", async () => {
    updateTelemetrySettings({ enabled: true });
    await callEverywhere({ CUDDY_LAUNCH_ID: LAUNCH });
    await callVerb(verbNamed("task.list"), { ...cliContext({}), interactive: null }, () => ({ ticket: ticket.slug }));
    const rows: unknown[] = toolCallRows().map(({ id: _id, at: _at, duration_ms, ...r }) => ({ ...r, timed: typeof duration_ms === "number" && duration_ms >= 0 }));
    const agent = { run_id: run.id, ticket_id: ticket.id, project: "app", timed: true };
    expect(rows).toEqual([
      { ...agent, surface: "cli", tool: "task.list", ok: 1, code: null, field: null },
      { ...agent, surface: "cli", tool: "task.view", ok: 0, code: "TASK_NOT_FOUND", field: null },
      { ...agent, surface: "mcp", tool: "task_list", ok: 1, code: null, field: null },
      { ...agent, surface: "mcp", tool: "task_view", ok: 0, code: "TASK_NOT_FOUND", field: null },
      { ...agent, surface: "mcp", tool: UNKNOWN_TOOL, ok: 0, code: "UNKNOWN_TOOL", field: null },
      { run_id: null, ticket_id: null, project: null, timed: true, surface: "cli", tool: "task.list", ok: 1, code: null, field: null },
    ]);
    const written = JSON.stringify(toolCallRows());
    for (const given of ["tsk-0badc0de", "a_tool_it_made_up_secretly"]) expect(written).not.toContain(given);
  });

  test("an excluded project's calls are never recorded; another project's are", async () => {
    updateTelemetrySettings({ enabled: true, excludedProjects: ["app"] });
    expect(isTelemetryEnabled("app")).toBe(false);
    expect(isTelemetryEnabled("web")).toBe(true);
    await callEverywhere({ CUDDY_LAUNCH_ID: LAUNCH });
    expect(toolCallRows()).toEqual([]);
    expect(recordToolCall({ surface: "mcp", tool: "task_list", ok: true, code: null, field: null, durationMs: 3, project: "web" })).toBe(true);
    expect(toolCallRows().map((r) => [r.project, r.tool])).toEqual([["web", "task_list"]]);
  });

  test("a project renamed keeps its recorded calls and its exclusion under its new name", async () => {
    registerProject("app", tmpDir());
    updateTelemetrySettings({ enabled: true });
    expect(recordToolCall({ surface: "cli", tool: "home", ok: true, code: null, field: null, durationMs: 1, project: "app" })).toBe(true);
    updateTelemetrySettings({ excludedProjects: ["app", "web"] });
    await editProject({ name: "app", newName: "shop" });
    expect(toolCallRows().map((r) => r.project)).toEqual(["shop"]);
    expect(telemetrySettings().excludedProjects).toEqual(["shop", "web"]);
    expect(isTelemetryEnabled("shop")).toBe(false);
  });

  test("renaming an excluded project fails closed when config.yaml cannot be updated, leaving the project unrenamed", async () => {
    registerProject("app", tmpDir());
    const path = join(home, "config.yaml");
    // Top-level flow mapping is readable by loadUserConfig, but setYamlBlock refuses to edit it in place.
    writeFileSync(path, "{ telemetry: { enabled: true, excluded_projects: [app] } }\n");
    expect(isTelemetryEnabled("app")).toBe(false);
    await expect(editProject({ name: "app", newName: "shop" })).rejects.toThrow();
    const names = (getDb().query("SELECT name FROM projects ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(names).toEqual(["app"]);
    expect(isTelemetryEnabled("app")).toBe(false);
  });

  test("cross-process config.yaml edits flip isTelemetryEnabled() immediately without resetting config path", () => {
    const path = join(home, "config.yaml");
    updateTelemetrySettings({ enabled: true });
    expect(isTelemetryEnabled("app")).toBe(true);
    // Simulate another process (e.g. hub) disabling telemetry and excluding a project directly on disk.
    writeFileSync(path, "telemetry:\n  enabled: false\n  excluded_projects:\n    - app\n");
    expect(isTelemetryEnabled("app")).toBe(false);
    expect(telemetrySettings()).toEqual({ enabled: false, excludedProjects: ["app"] });
  });

  test("clearToolCalls deletes every row, whatever its project or age, and says how many", () => {
    updateTelemetrySettings({ enabled: true });
    for (const project of ["app", "web", null]) recordToolCall({ surface: "cli", tool: "home", ok: true, code: null, field: null, durationMs: 1, project, at: 5 });
    expect(clearToolCalls()).toEqual({ deleted: 3 });
    expect(toolCallRows()).toEqual([]);
    expect(clearToolCalls()).toEqual({ deleted: 0 });
  });

  test("recording never breaks the call: a ledger behind 0024 is logged and passed by, and no ledger is ever made", async () => {
    updateTelemetrySettings({ enabled: true });
    const entry = { surface: "cli" as const, tool: "home", ok: true, code: null, field: null, durationMs: 1, project: "app" };
    const missing = join(tmpDir(), "never-made.db");
    setDbPath(missing);
    expect(recordToolCall(entry)).toBe(false);
    expect(existsSync(missing)).toBe(false);
    const behind = join(tmpDir(), "behind.db");
    applyMigrations(behind, 23);
    setDbPath(behind);
    expect(recordToolCall(entry, () => ({ runId: 1 }))).toBe(false);
    const log = readFileSync(join(home, "logs", (await Array.fromAsync(new Bun.Glob("*").scan(join(home, "logs"))))[0]!), "utf8");
    expect(log).toContain("tool_call_not_recorded");
    expect(log).toContain("DB_NEEDS_MIGRATION");
  });

  test("the settings are saved in config.yaml's own telemetry block, every other line of it kept, and leave it whole once back at the default", () => {
    const path = join(home, "config.yaml");
    const original = "# his settings\norg: acme\n\n# below: nothing\n";
    writeFileSync(path, original);
    expect(updateTelemetrySettings({ enabled: true })).toEqual({ enabled: true, excludedProjects: [] });
    expect(updateTelemetrySettings({ excludedProjects: [" app ", "web", "app"] })).toEqual({ enabled: true, excludedProjects: ["app", "web"] });
    // Added after the last line that says something, as every setting cuddy adds is.
    expect(readFileSync(path, "utf8")).toBe("# his settings\norg: acme\ntelemetry:\n  enabled: true\n  excluded_projects:\n    - app\n    - web\n\n# below: nothing\n");
    expect(loadUserConfig().org).toBe("acme");
    expect(updateTelemetrySettings({ enabled: false, excludedProjects: [] })).toEqual({ enabled: false, excludedProjects: [] });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  test("a setting that isn't one is refused, naming its field, and nothing is written", () => {
    const path = join(home, "config.yaml");
    expect(refusal(() => updateTelemetrySettings({})).code).toBe("TELEMETRY_INVALID");
    expect(refusal(() => updateTelemetrySettings({ enabled: "yes" })).detail?.field).toBe("enabled");
    expect(refusal(() => updateTelemetrySettings({ excludedProjects: ["app", " "] })).detail?.field).toBe("excludedProjects");
    expect(refusal(() => updateTelemetrySettings({ excludedProjects: "app" })).detail?.field).toBe("excludedProjects");
    expect(existsSync(path)).toBe(false);
  });

  test("a config.yaml written by hand reads leniently: anything but enabled: true is off", () => {
    const path = join(home, "config.yaml");
    writeFileSync(path, "telemetry:\n  enabled: yes please\n  excluded_projects: [app, 7, '']\n");
    setUserConfigPath(path);
    expect(telemetrySettings()).toEqual({ enabled: false, excludedProjects: ["app"] });
    writeFileSync(path, "telemetry: true\n");
    setUserConfigPath(path);
    expect(telemetrySettings()).toEqual({ enabled: false, excludedProjects: [] });
  });
});

// ── computeInsights ─────────────────────────────────────────────────────────

describe("computeInsights: counted from the ledger, never estimated", () => {
  test("an empty ledger is an honest empty state: zeros, no rate, no leads", () => {
    expect(computeInsights({ now: NOW })).toEqual({
      rangeDays: 30,
      project: null,
      generatedAt: NOW,
      telemetry: { enabled: false, excludedProjects: [], totalToolCalls: 0, oldestCallAt: null },
      coverage: { statusHarnesses: ["claude", "agy"], transcriptHarnesses: ["claude", "codex"], toolCallsEnabled: false },
      summary: {
        ticketsTouched: 0,
        runsCount: 0,
        blockedSpansCount: 0,
        totalBlockedMs: 0,
        tasksCompleted: 0,
        tasksReopened: 0,
        annotationsTriaged: 0,
        toolCallsCount: 0,
        toolRefusalRate: null,
      },
      leads: [],
      attention: { byKind: [], byProject: [] },
      toolFriction: { rows: [], adoption: { totalRuns: 0, runsWithTasks: 0, runsWithLoop: 0 } },
      loopRework: { stages: [], tasksReopened: 0, postHandoffAnnotations: 0 },
    });
    expect(refusal(() => computeInsights({ now: NOW, rangeDays: 14 as 7 })).code).toBe("INSIGHTS_INVALID");
  });

  test("attention: each run.blocked paired with its run's next unblocked, ended or new block; an open one ends at its run's end or now, capped; by kind and by project; in range only", () => {
    const [a, b, c, d] = ["A", "B", "C", "D"].map((t, i) => createTicket({ project: i === 1 ? "web" : "app", title: t }));
    const t1 = NOW - 2 * DAY;
    const run1 = seedRun(a!, { at: t1, endedAt: t1 + 3 * HOUR });
    runEvent(run1, "run.blocked", t1 + HOUR, { blockedKind: "permission" });
    runEvent(run1, "run.unblocked", t1 + HOUR + 15 * MIN);
    runEvent(run1, "run.blocked", t1 + 2 * HOUR, { blockedKind: "question" });
    runEvent(run1, "run.blocked", t1 + 2 * HOUR + 5 * MIN, { blockedKind: "permission" });
    runEvent(run1, "run.ended", t1 + 2 * HOUR + 25 * MIN);
    // Live, still blocked: up to now.
    const run2 = seedRun(b!, { at: NOW - DAY, harness: "agy" });
    runEvent(run2, "run.blocked", NOW - 3 * HOUR, { blockedKind: "auth" });
    // Live, nothing closed it for three days: a watcher that wasn't running, counted for a day at most.
    const run3 = seedRun(c!, { at: NOW - 4 * DAY });
    runEvent(run3, "run.blocked", NOW - 3 * DAY);
    // Ended with no event closing the stop: up to its end.
    const run4 = seedRun(d!, { at: NOW - 5 * DAY, endedAt: NOW - 5 * DAY + 30 * MIN });
    runEvent(run4, "run.blocked", NOW - 5 * DAY, { blockedKind: "permission" });
    // Before the 30-day window.
    const run5 = seedRun(a!, { at: NOW - 41 * DAY, endedAt: NOW - 40 * DAY });
    runEvent(run5, "run.blocked", NOW - 40 * DAY - HOUR, { blockedKind: "question" });
    runEvent(run5, "run.unblocked", NOW - 40 * DAY - HOUR + 10 * MIN);

    const i = computeInsights({ now: NOW });
    const total = (15 + 5 + 20 + 180 + 24 * 60 + 30) * MIN;
    expect([i.summary.blockedSpansCount, i.summary.totalBlockedMs, i.summary.runsCount]).toEqual([6, total, 4]);
    expect(i.attention.byKind).toEqual([
      { kind: "unknown", count: 1, totalMs: OPEN_BLOCK_CAP_MS, avgMs: OPEN_BLOCK_CAP_MS },
      { kind: "auth", count: 1, totalMs: 180 * MIN, avgMs: 180 * MIN },
      { kind: "permission", count: 3, totalMs: 65 * MIN, avgMs: Math.round((65 * MIN) / 3) },
      { kind: "question", count: 1, totalMs: 5 * MIN, avgMs: 5 * MIN },
    ]);
    expect(i.attention.byProject).toEqual([
      { project: "app", count: 5, totalMs: total - 180 * MIN, avgMs: Math.round((total - 180 * MIN) / 5) },
      { project: "web", count: 1, totalMs: 180 * MIN, avgMs: 180 * MIN },
    ]);
    expect(i.leads.find((l) => l.id === "blocked-wait")).toEqual({
      id: "blocked-wait",
      severity: "warn",
      title: "Agents waited 4.7 h on average for you",
      detail: "6 stops for you, 28.2 h in all.",
      targetHint: null,
      metric: Math.round(total / 6),
    });
    expect(computeInsights({ now: NOW, rangeDays: 90 }).summary.blockedSpansCount).toBe(7);
    expect(computeInsights({ now: NOW, project: "web" }).attention.byKind).toEqual([{ kind: "auth", count: 1, totalMs: 180 * MIN, avgMs: 180 * MIN }]);
  });

  test("blockedSpansOf, pure: a stop that ends before it began counts for nothing, and one alone in a live run is open", () => {
    const row = (kind: string, at: number, ended: number | null = null): BlockEventRow => ({ run_id: 1, kind, at, project: "app", blocked_kind: null, run_ended_at: ended });
    expect(blockedSpansOf([row("run.blocked", 100), row("run.unblocked", 90)], 1_000)).toEqual([{ runId: 1, project: "app", kind: "unknown", start: 100, end: 100, open: false }]);
    expect(blockedSpansOf([row("run.blocked", 100)], 1_000)).toEqual([{ runId: 1, project: "app", kind: "unknown", start: 100, end: 1_000, open: true }]);
    expect(blockedSpansOf([row("run.unblocked", 50)], 1_000)).toEqual([]);
  });

  test("blocked-wait fires only at two or more stops averaging ten minutes or more", () => {
    const t = createTicket({ project: "app", title: "T" });
    const run = seedRun(t, { at: NOW - DAY, endedAt: NOW - DAY + 5 * HOUR });
    runEvent(run, "run.blocked", NOW - DAY + HOUR, { blockedKind: "permission" });
    runEvent(run, "run.unblocked", NOW - DAY + HOUR + 25 * MIN);
    // One stop, however long, is no pattern.
    expect(computeInsights({ now: NOW }).leads).toEqual([]);
    runEvent(run, "run.blocked", NOW - DAY + 2 * HOUR, { blockedKind: "permission" });
    runEvent(run, "run.unblocked", NOW - DAY + 2 * HOUR + MIN);
    // (25 + 1) / 2 = 13 min.
    expect(computeInsights({ now: NOW }).leads.map((l) => [l.id, l.metric])).toEqual([["blocked-wait", 13 * MIN]]);
    runEvent(run, "run.blocked", NOW - DAY + 3 * HOUR, { blockedKind: "permission" });
    runEvent(run, "run.unblocked", NOW - DAY + 3 * HOUR + MIN);
    // (25 + 1 + 1) / 3 = 9 min: under ten.
    expect(computeInsights({ now: NOW }).leads).toEqual([]);
    expect(LEAD_RULES.blockedAvgMs).toBe(10 * MIN);
  });

  test("tool friction: per tool and surface, the refusal seen most, a lead only at five calls and a quarter refused", () => {
    const at = NOW - DAY;
    for (let n = 0; n < 5; n++) seedToolCall(at, "task_start", "mcp", n >= 2, { code: "TASK_NOT_FOUND", field: "id", ms: 10 * (n + 1) });
    for (let n = 0; n < 4; n++) seedToolCall(at, "task_done", "mcp", n === 0, { code: n === 1 ? "USAGE" : "TASK_NOT_FOUND" });
    for (let n = 0; n < 10; n++) seedToolCall(at, "task.list", "cli", n >= 2, { code: "USAGE", field: "status" });
    seedToolCall(NOW - 40 * DAY, "home", "cli", true);
    const i = computeInsights({ now: NOW });
    expect(i.toolFriction.rows).toEqual([
      { tool: "task_done", surface: "mcp", calls: 4, refusals: 3, topCode: "TASK_NOT_FOUND", topField: null, avgDurationMs: 10 },
      { tool: "task.list", surface: "cli", calls: 10, refusals: 2, topCode: "USAGE", topField: "status", avgDurationMs: 10 },
      { tool: "task_start", surface: "mcp", calls: 5, refusals: 2, topCode: "TASK_NOT_FOUND", topField: "id", avgDurationMs: 30 },
    ]);
    expect([i.summary.toolCallsCount, i.summary.toolRefusalRate]).toEqual([19, 7 / 19]);
    expect(i.telemetry).toEqual({ enabled: false, excludedProjects: [], totalToolCalls: 20, oldestCallAt: NOW - 40 * DAY });
    expect(i.leads).toEqual([
      {
        id: "tool-refusals:mcp:task_start",
        severity: "warn",
        title: "task_start was refused in 40% of its calls",
        detail: "2 of 5 agent tool calls were refused, most often TASK_NOT_FOUND on id.",
        targetHint: "task_start",
        metric: 0.4,
      },
    ]);
  });

  test("tasks: completions and reopens from task.status; three reopens make a lead, two don't", () => {
    const t = createTicket({ project: "app", title: "T" });
    const task = createTask({ ticketSlug: t.slug, title: "x" }, atClock(NOW - 3 * DAY));
    const cycle = (n: number) => {
      resolveTask(task.id, atClock(NOW - 2 * DAY + n * MIN));
      reopenTask(task.id, atClock(NOW - 2 * DAY + n * MIN + 1));
    };
    cycle(1);
    cycle(2);
    let i = computeInsights({ now: NOW });
    expect([i.summary.tasksCompleted, i.summary.tasksReopened, i.loopRework.tasksReopened, i.leads]).toEqual([2, 2, 2, []]);
    cycle(3);
    i = computeInsights({ now: NOW });
    expect([i.summary.tasksCompleted, i.summary.tasksReopened]).toEqual([3, 3]);
    expect(i.leads).toEqual([
      { id: "tasks-reopened", severity: "warn", title: "Finished tasks were reopened 3 times", detail: "Tasks went from review or done back to open 3 times in this range.", targetHint: null, metric: 3 },
    ]);
    expect(i.summary.ticketsTouched).toBe(1);
  });

  test("adoption: each run in range with the agent's tasks or loop while it ran; finished runs with neither make a lead at three", () => {
    const at = NOW - 3 * DAY;
    const tickets = ["a", "b", "c", "d", "e"].map((t) => createTicket({ project: "app", title: t }));
    const runs = tickets.map((t, n) => seedRun(t, { at: at + n * HOUR, endedAt: at + n * HOUR + 30 * MIN }));
    createTask({ ticketSlug: tickets[0]!.slug, title: "the agent's step", source: "agent" }, atClock(at + 10 * MIN));
    loopAt(tickets[1]!.slug, { type: "enter", id: "read" }, at + HOUR + 10 * MIN);
    // Before its run, so not the run's adoption.
    loopAt(tickets[2]!.slug, { type: "enter", id: "read" }, at + 2 * HOUR - 10 * MIN);
    const i = computeInsights({ now: NOW });
    expect(i.toolFriction.adoption).toEqual({ totalRuns: 5, runsWithTasks: 1, runsWithLoop: 1 });
    expect(i.leads).toEqual([
      {
        id: "runs-without-adoption",
        severity: "info",
        title: "3 finished runs used neither tasks nor the loop",
        detail: "Of 5 runs that finished in this range, 3 added or moved no task and changed no loop step.",
        targetHint: null,
        metric: 3,
      },
    ]);
    expect(runs).toHaveLength(5);
  });

  test("adoption: agent dismissing an annotation does not count, while an agent task later adopted by a human annotation still counts via immutable task.created", () => {
    const at = NOW - 2 * DAY;
    const tDismiss = createTicket({ project: "app", title: "Dismiss only" });
    const tAdopted = createTicket({ project: "app", title: "Agent task adopted by human pin" });
    seedRun(tDismiss, { at, endedAt: at + HOUR });
    seedRun(tAdopted, { at: at + 2 * HOUR, endedAt: at + 3 * HOUR });

    // Agent only dismisses a pin during tDismiss's run: should NOT count as task adoption.
    const ann1 = createAnnotation({ ticketSlug: tDismiss.slug, comment: "false alarm", kind: "note" }, atClock(at + 5 * MIN));
    dismissAnnotation(ann1.id, "duplicate", "agent", atClock(at + 10 * MIN));

    // Agent creates a task during tAdopted's run, then a human attaches an annotation (flipping tasks.source from 'agent' to 'human').
    const agentTask = createTask({ ticketSlug: tAdopted.slug, title: "Agent step", source: "agent" }, atClock(at + 2 * HOUR + 10 * MIN));
    const ann2 = createAnnotation({ ticketSlug: tAdopted.slug, comment: "human note", kind: "note" }, atClock(at + 2 * HOUR + 15 * MIN));
    attachAnnotationToTask(ann2.id, agentTask.id, "human", atClock(at + 2 * HOUR + 20 * MIN));
    expect(getTask(agentTask.id)!.source).toBe("human");

    const i = computeInsights({ now: NOW });
    expect(i.toolFriction.adoption).toEqual({ totalRuns: 2, runsWithTasks: 1, runsWithLoop: 0 });
  });

  test("leads: warnings first, at most five, and a skip lead at three skips of a step", () => {
    const at = NOW - DAY;
    for (const t of ["a", "b", "c"]) loopAt(createTicket({ project: "app", title: t }).slug, { type: "skip", id: "plan", reason: "a one-line fix" }, at);
    let i = computeInsights({ now: NOW });
    expect(i.leads).toEqual([
      { id: "loop-skips:plan", severity: "info", title: "The plan step was skipped 3 times", detail: "Across tickets in this range, plan was skipped 3 times.", targetHint: "plan", metric: 3 },
    ]);
    // Six tools refused at rates from 30% to 80%: six warnings, of which the five highest are kept, and no room for the info.
    [3, 4, 5, 6, 7, 8].forEach((refused, n) => {
      for (let k = 0; k < 10; k++) seedToolCall(at, `tool_${n}`, "mcp", k >= refused);
    });
    i = computeInsights({ now: NOW });
    expect(i.leads.map((l) => [l.id, l.severity])).toEqual([
      ["tool-refusals:mcp:tool_5", "warn"],
      ["tool-refusals:mcp:tool_4", "warn"],
      ["tool-refusals:mcp:tool_3", "warn"],
      ["tool-refusals:mcp:tool_2", "warn"],
      ["tool-refusals:mcp:tool_1", "warn"],
    ]);
  });

  test("loop rework: replayed from loop_events, each pass timed from its own enter, going back counted, and annotations while the hand-off stood", () => {
    const t = createTicket({ project: "app", title: "Loop" });
    const other = createTicket({ project: "web", title: "Elsewhere" });
    const t0 = NOW - 5 * DAY;
    const steps: [LoopChange, number][] = [
      [{ type: "enter", id: "read" }, 0],
      [{ type: "complete", id: "read" }, 10],
      [{ type: "enter", id: "plan" }, 12],
      [{ type: "enter", id: "build" }, 20],
      [{ type: "enter", id: "verify" }, 50],
      [{ type: "enter", id: "build" }, 60],
      [{ type: "enter", id: "build", note: "same pass, a new note" }, 65],
      [{ type: "complete", id: "build" }, 70],
      [{ type: "complete", id: "ship" }, 80],
      [{ type: "enter", id: "build" }, 100],
      [{ type: "complete", id: "build" }, 120],
    ];
    for (const [change, minutes] of steps) loopAt(t.slug, change, t0 + minutes * MIN);
    const pin = (at: number, slug = t.slug) => createAnnotation({ ticketSlug: slug, comment: "c", kind: "note" }, atClock(at));
    pin(t0 + 5 * MIN);
    pin(t0 + 90 * MIN);
    pin(t0 + 110 * MIN);
    pin(t0 + 90 * MIN, other.slug);
    const i = computeInsights({ now: NOW });
    expect(i.loopRework).toEqual({
      stages: [
        { stepId: "read", entries: 1, completions: 1, skips: 0, backwardReturns: 0, avgDurationMs: 10 * MIN },
        { stepId: "plan", entries: 1, completions: 0, skips: 0, backwardReturns: 0, avgDurationMs: 8 * MIN },
        // Three passes (30, 10 and 20 min), two of them going back; the snapshot's enteredAt is only the last.
        { stepId: "build", entries: 3, completions: 2, skips: 0, backwardReturns: 2, avgDurationMs: 20 * MIN },
        { stepId: "verify", entries: 1, completions: 0, skips: 0, backwardReturns: 0, avgDurationMs: 10 * MIN },
        { stepId: "ship", entries: 0, completions: 1, skips: 0, backwardReturns: 0, avgDurationMs: null },
      ],
      tasksReopened: 0,
      postHandoffAnnotations: 1,
    });
    expect(computeInsights({ now: NOW, project: "web" }).loopRework.stages).toEqual([]);
    // A pass that ended before the window isn't timed in it, nor its entry counted.
    expect(computeInsights({ now: t0 + 30 * DAY + 55 * MIN }).loopRework.stages.find((s) => s.stepId === "build")).toEqual({
      stepId: "build",
      entries: 2,
      completions: 2,
      skips: 0,
      backwardReturns: 2,
      avgDurationMs: 15 * MIN,
    });
  });
});

// ── computeTicketTimeline ───────────────────────────────────────────────────

describe("computeTicketTimeline: one ticket's runs, stops, loop, tasks and annotations on one axis", () => {
  test("oldest first, spans with their ends, each said from ids and states, none of his words", () => {
    const t = createTicket({ project: "app", title: "Timeline" });
    const t0 = NOW - DAY;
    const run = seedRun(t, { at: t0, endedAt: t0 + 2 * HOUR });
    runEvent(run, "run.blocked", t0 + 10 * MIN, { blockedKind: "permission", message: "Allow rm -rf secret?" });
    runEvent(run, "run.unblocked", t0 + 15 * MIN);
    loopAt(t.slug, { type: "enter", id: "read", note: "a private note" }, t0 + MIN);
    const task = createTask({ ticketSlug: t.slug, title: "Secret title", source: "agent" }, atClock(t0 + 2 * MIN));
    startTask(task.id, {}, { now: () => t0 + 3 * MIN, actor: "agent" });
    const ann = createAnnotation({ ticketSlug: t.slug, comment: "my private comment", kind: "note" }, atClock(t0 + 19 * MIN));
    dismissAnnotation(ann.id, "a private reason", "human", atClock(t0 + 20 * MIN));
    const timeline = computeTicketTimeline(t.slug, { now: NOW });
    expect(timeline).toEqual([
      { kind: "run", at: t0, endAt: t0 + 2 * HOUR, actor: "you", runId: run.id, ref: "claude", label: "claude run, exited" },
      { kind: "loop", at: t0 + MIN, endAt: null, actor: "agent", runId: null, ref: "read", label: "Started read" },
      { kind: "task", at: t0 + 3 * MIN, endAt: null, actor: "agent", runId: null, ref: task.id, label: `Task ${task.id}: todo → doing` },
      { kind: "blocked", at: t0 + 10 * MIN, endAt: t0 + 15 * MIN, actor: "agent", runId: run.id, ref: "permission", label: "Stopped for you (permission)" },
      { kind: "annotation", at: t0 + 20 * MIN, endAt: null, actor: "you", runId: null, ref: ann.id, label: `Annotation ${ann.id} dismissed` },
    ]);
    const said = JSON.stringify(timeline);
    for (const words of ["Secret title", "my private comment", "a private reason", "a private note", "Allow rm"]) expect(said).not.toContain(words);
    expect(refusal(() => computeTicketTimeline("nope-404")).code).toBe("TICKET_NOT_FOUND");
  });
});

// ── The hub's insights.* requests ───────────────────────────────────────────

describe("insights.get, insights.config, insights.clear and insights.ticket over the Chrome bridge's socket", () => {
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let ticket: Ticket;

  beforeEach(() => {
    savedHome = process.env.CUDDY_HOME;
    const cuddyHome = tmpDir();
    process.env.CUDDY_HOME = cuddyHome;
    setDbPath(join(cuddyHome, ".cuddy", "cuddy.db"));
    setUserConfigPath(join(cuddyHome, ".cuddy", "config.yaml"));
    setLogPath(join(cuddyHome, ".cuddy", "logs"));
    token = ensureChromeToken();
    ticket = createTicket({ project: "app", title: "Weekly planner" });
    standins = makeStandins({ hc: { server: { name: "dev-server", version: "0.1.21", pid: 7777 }, terminals: [] } });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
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
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
  });

  test("each answers by its requestId; a malformed one is refused saying why; none types into a terminal", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);

      const got = await ext.request("insights.get", { rangeDays: 7, project: null }, "insights.result");
      expect(got.ok).toBe(true);
      expect([got.insights.rangeDays, got.insights.project, got.insights.leads, got.insights.summary.toolRefusalRate]).toEqual([7, null, [], null]);
      const blank = await ext.request("insights.get", { project: "  " }, "insights.result");
      expect([blank.ok, blank.insights.rangeDays, blank.insights.project]).toEqual([true, 30, null]);
      for (const bad of [{ rangeDays: 14 }, { rangeDays: "7" }, { project: 42 }]) {
        const refused = await ext.request("insights.get", bad, "insights.result");
        expect([refused.ok, refused.error]).toEqual([false, "insights.get takes rangeDays as 7 | 30 | 90 and project as a string or null, each when given."]);
      }

      const configured = await ext.request("insights.config", { enabled: true, excludedProjects: ["web"] }, "insights.config.result");
      expect(configured).toMatchObject({ ok: true, settings: { enabled: true, excludedProjects: ["web"] } });
      expect(telemetrySettings()).toEqual({ enabled: true, excludedProjects: ["web"] });
      for (const bad of [{}, { enabled: "yes" }, { excludedProjects: ["app", ""] }, { excludedProjects: "app" }]) {
        const refused = await ext.request("insights.config", bad, "insights.config.result");
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain("insights.config takes enabled as a boolean");
      }
      expect(telemetrySettings()).toEqual({ enabled: true, excludedProjects: ["web"] });

      recordToolCall({ surface: "cli", tool: "home", ok: true, code: null, field: null, durationMs: 1, project: "app" });
      recordToolCall({ surface: "mcp", tool: "task_list", ok: false, code: "USAGE", field: null, durationMs: 1, project: "app" });
      const read = await ext.request("insights.get", {}, "insights.result");
      expect([read.insights.summary.toolCallsCount, read.insights.coverage.toolCallsEnabled]).toEqual([2, true]);
      expect(await ext.request("insights.clear", {}, "insights.clear.result")).toMatchObject({ ok: true, deleted: 2 });
      expect(toolCallRows()).toEqual([]);

      const task = createTask({ ticketSlug: ticket.slug, title: "x" });
      startTask(task.id);
      const timeline = await ext.request("insights.ticket", { slug: ` ${ticket.slug} ` }, "insights.ticket.result");
      expect([timeline.ok, timeline.slug, timeline.timeline.map((i: { kind: string; label: string }) => [i.kind, i.label])]).toEqual([
        true,
        ticket.slug,
        [["task", `Task ${task.id}: todo → doing`]],
      ]);
      expect(await ext.request("insights.ticket", { slug: "nope-404" }, "insights.ticket.result")).toMatchObject({ ok: false, error: 'No ticket with slug "nope-404".' });
      expect(await ext.request("insights.ticket", { slug: "" }, "insights.ticket.result")).toMatchObject({
        ok: false,
        error: "insights.ticket requires string requestId and a non-empty slug.",
      });

      expect(standins.calls("hc").filter((c) => typeof c.sent === "string")).toEqual([]);
    } finally {
      ext.close();
    }
  });
});
