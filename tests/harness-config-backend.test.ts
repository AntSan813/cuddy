/**
 * Per-session Harness Feature Configuration & Enforcement.
 *
 * Covers:
 * 1. Migration 0026 (`runs.features_json`): rehearsal on populated 0025 DB + column/default invariants.
 * 2. Pure feature contract (`chrome-protocol.ts`): defaults, fail-safe parse, strict validate,
 *    sparse diff encode/resolve (including promote semantics), and all 4 `formatSessionBrief` combos.
 * 3. `run.configure` verb + `agent.adopt --features`: human-only, works on BOTH adopted and workspace
 *    live runs, CLI toggle parsing, sparse persistence, `run.configured` event, text renderer.
 * 4. Choke Point #1 (`callVerb` across MCP & CLI): `tasks: false` refuses `task_*`/`annotation_*`;
 *    `loop: false` refuses `loop_*`; toggling back ON unlocks immediately on the same MCP server;
 *    humans, orchestrators, and untracked ambient callers are unaffected.
 * 5. Choke Point #2 (`/chrome/rpc` HTTP): `browser_threads`, `browser_thread_get`,
 *    `browser_thread_create`, and `browser_reply` refuse with `HARNESS_FEATURE_DISABLED` when
 *    caller's live run has `tasks: false` and succeed when `tasks: true`.
 * 6. Telemetry suppression (`telemetry: false`): suppresses `recordToolCall` (CLI + MCP), suppresses
 *    NEW `run.blocked` while STILL closing open blocks (`run.unblocked`) and emitting `run.finished`/
 *    `run.ended`, suppresses Tier 0 `task.created`/`task.status`/`annotation.triaged`, and excludes
 *    muted runs from `computeInsights` adoption & leads.
 * 7. Lifecycle preservation: `adoptDraftSession` -> `detachSession` -> reattach preserves overrides
 *    (and lets explicit overrides win), `promoteDraftTicket` unlocks `loop: false -> true` + broadcasts
 *    `sessions.updated`, and `agent.resume` carries `features_json` forward.
 * 8. Bridge & WS: `session.configure` (live updates + broadcasts + shell/orchestrator/untracked/bad
 *    payload refusals + credential revocation `code: "REVOKED"` + close `1008`), `briefSession`
 *    dynamic text & both-off refusal, `fileFeedback`/`dispatchSelection`/`deliverAnnotation` refusals
 *    when `tasks: false`, `terminal.launch` with `features`, and `welcome.telemetry` + `telemetry.updated`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync } from "fs";
import { join } from "path";
import { startServer } from "../src/commands/ui";
import { runConfigureText } from "../src/cli/text";
import { argvArgs, cliContext } from "../src/cli/verbs";
import { startAgent, type LaunchDeps } from "../src/core/agents/launch";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  HOST_AUTH_ROLE,
  ORCHESTRATOR_ROLE,
  PROJECT_LABEL,
  ROLE_LABEL,
  RUN_LABEL,
  type Terminal,
  type TerminalFacts,
  type TerminalRef,
} from "../src/core/agents/terminal";
import {
  attachAnnotationToTask,
  createAnnotation,
  dismissAnnotation,
  getAnnotation,
  listAnnotations,
  markAnnotationQueued,
} from "../src/core/annotations";
import { formatSessionBrief as bridgeFormatSessionBrief } from "../src/core/chrome-bridge";
import { resolveChromeCaller } from "../src/core/chrome-client";
import {
  defaultHarnessFeatures,
  encodeHarnessFeatures,
  formatSessionBrief,
  parseHarnessFeaturesPatch,
  resolveHarnessFeatures,
  validateHarnessFeaturesPatch,
} from "../src/core/chrome-protocol";
import { ensureChromeToken, rotateChromeToken } from "../src/core/chrome-token";
import { appliedVersionsOf, getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import type { TerminalBackends } from "../src/core/facts";
import { computeInsights, computeTicketTimeline } from "../src/core/insights";
import { appendEvent, eventsOfTicket } from "../src/core/ledger/events";
import { createRun, endRun, getRun, updateRunFeatures, type Run } from "../src/core/ledger/runs";
import { decide, record as recordSighting } from "../src/core/ledger/sightings";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { changeLoop } from "../src/core/loop";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { rehearse } from "../src/core/rehearse";
import { blockTask, completeTask, createTask, getTask, listTasks, startTask } from "../src/core/tasks";
import { isRunTelemetryEnabled, recordToolCall, updateTelemetrySettings } from "../src/core/telemetry";
import { promoteTicket } from "../src/core/ticket-verbs";
import { createTicket, DRAFT_PROJECT, getTicketBySlug } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { AGENT_ALLOWED_VERBS, callVerb, readArgs, verbNamed, type VerbContext } from "../src/core/verbs";
import { callTool, type ServerSpec } from "../src/mcp/protocol";
import { serverFor } from "../src/mcp/tools";
import { CuddyError } from "../src/ui";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { applyMigrations } from "./db-test-helpers";
import { claudeTerminal } from "./deck-fixtures";
import { makeRepoFixture } from "./e2e-helpers";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { setupWorld, teardownWorld } from "./workspace-fixtures";

const SOCKET = { HC_TERMINAL_SOCKET: "/tmp/hc.sock" };

const quietly = <T>(fn: () => T): T => {
  const orig = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = orig;
  }
};

const columnsOf = (db: Database, table: string) =>
  (db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);

function fakeTerminal(id: "hc" | "tmux", terminals: TerminalFacts[] = []) {
  const calls: string[] = [];
  const addr = (r: TerminalRef) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  const terminal: Terminal = {
    id,
    label: id === "hc" ? "Herdr Core" : "tmux",
    can: { status: id === "hc", machines: id === "hc", events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async (spec) => (calls.push("run"), { machine: null, id: spec.name ?? "tnew" }),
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

const verbCtx = (backends: TerminalBackends, over: Partial<VerbContext> = {}): VerbContext => ({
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

const runVerbCall = (name: string, args: Record<string, unknown>, ctx: VerbContext) => {
  const verb = verbNamed(name);
  return callVerb(verb, ctx, () => readArgs(verb, args, (a) => `missing ${a.name}`));
};

async function tool(server: ServerSpec, name: string, args: Record<string, unknown> = {}) {
  const called = await callTool(server, name, args);
  if (!("answer" in called)) throw new Error(`${name}: ${called.error.message}`);
  return called.answer;
}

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

// ── 1. Migration 0026 ───────────────────────────────────────────────────────

describe("1. migration 0026: runs.features_json", () => {
  function atV1Plus0025(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "cuddy.db");
    buildV1Database(path);
    applyMigrations(path, 25);
    const db = new Database(path);
    db.run("INSERT INTO tasks (id, ticket_slug, title, source, created_at, updated_at) VALUES ('tsk-f00001', 'cuddy-1', 'one', 'agent', 1, 1)");
    db.run("INSERT INTO annotations (id, ticket_slug, comment, created_at, updated_at) VALUES ('ann-f0000001', 'cuddy-1', 'a pin', 2, 2)");
    db.close();
    return { dir, path };
  }

  afterEach(() => cleanupTmpDirs());

  test("rehearsed on a copy of a populated 0025 ledger: applies 0026 alone, adds no table, preserves every row, passes all checks", () => {
    const { dir, path } = atV1Plus0025();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect([report.schemaBefore, report.schemaAfter, report.applied]).toEqual([25, 26, [26]]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([]);
    expect(report.tables.filter((t) => t.before !== t.after)).toEqual([]);
    expect(report.tables.find((t) => t.table === "runs")!.before).toBeGreaterThan(0);
  });

  test("migrated: features_json is NULL on every existing run and defaults to NULL on inserts omitting it; no other table changes", () => {
    const { dir, path } = atV1Plus0025();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      const schemaBefore = db
        .query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'runs' ORDER BY name")
        .all();
      const runsBefore = db.query("SELECT * FROM runs ORDER BY id").all() as Record<string, unknown>[];
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([26]);
      expect(appliedVersionsOf(db).at(-1)).toBe(26);
      expect(columnsOf(db, "runs")).toContain("features_json");
      expect(db.query("SELECT * FROM runs ORDER BY id").all()).toEqual(runsBefore.map((r) => ({ ...r, features_json: null })));

      const ticketId = (db.query("SELECT id FROM tickets ORDER BY id LIMIT 1").get() as { id: number }).id;
      db.run(
        `INSERT INTO runs (ticket_id, project, folder, harness, terminal_backend, trust, started_by, started_at)
         VALUES (?, 'cuddy', '/tmp', 'claude', 'hc', 'ask', 'you', 100)`,
        [ticketId],
      );
      expect(db.query("SELECT features_json FROM runs ORDER BY id DESC LIMIT 1").get()).toEqual({ features_json: null });
      expect(
        db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name <> 'runs' ORDER BY name").all(),
      ).toEqual(schemaBefore);
    } finally {
      db.close();
    }
  });
});

// ── 2. Pure Feature Contract & Brief Formatting ─────────────────────────────

describe("2. pure feature contract (chrome-protocol.ts)", () => {
  test("defaultHarnessFeatures, parseHarnessFeaturesPatch, validateHarnessFeaturesPatch, resolveHarnessFeatures, encodeHarnessFeatures", () => {
    expect(defaultHarnessFeatures({ isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: true });
    expect(defaultHarnessFeatures({ isDraft: true })).toEqual({ tasks: true, loop: false, telemetry: true });

    // Fail-safe parser ignores malformed JSON, primitives, arrays, unknown keys, non-booleans, prototype keys.
    expect(parseHarnessFeaturesPatch(null)).toEqual({});
    expect(parseHarnessFeaturesPatch(undefined)).toEqual({});
    expect(parseHarnessFeaturesPatch("")).toEqual({});
    expect(parseHarnessFeaturesPatch("{not-json")).toEqual({});
    expect(parseHarnessFeaturesPatch("[]")).toEqual({});
    expect(parseHarnessFeaturesPatch("123")).toEqual({});
    expect(parseHarnessFeaturesPatch('{"tasks":false,"extra":true,"loop":"yes","telemetry":1}')).toEqual({ tasks: false });
    expect(parseHarnessFeaturesPatch('{"__proto__":{"tasks":false},"constructor":true,"loop":true}')).toEqual({ loop: true });

    // Strict validator rejects bad shapes, prototype keys, unknown keys, non-booleans, and empty when required.
    expect(validateHarnessFeaturesPatch({ loop: true }, { requireNonEmpty: true })).toEqual({ ok: true, value: { loop: true } });
    expect(validateHarnessFeaturesPatch({}, { requireNonEmpty: false })).toEqual({ ok: true, value: {} });
    expect(validateHarnessFeaturesPatch({}, { requireNonEmpty: true }).ok).toBe(false);
    expect(validateHarnessFeaturesPatch(null).ok).toBe(false);
    expect(validateHarnessFeaturesPatch([]).ok).toBe(false);
    expect(validateHarnessFeaturesPatch("tasks").ok).toBe(false);
    expect(validateHarnessFeaturesPatch({ tasks: "on" }).ok).toBe(false);
    expect(validateHarnessFeaturesPatch({ unknown: true }).ok).toBe(false);
    expect(validateHarnessFeaturesPatch(JSON.parse('{"__proto__":true}')).ok).toBe(false);
    expect(validateHarnessFeaturesPatch({ constructor: false }).ok).toBe(false);
    expect(validateHarnessFeaturesPatch({ prototype: true }).ok).toBe(false);
    expect(validateHarnessFeaturesPatch(Object.create({ tasks: true })).ok).toBe(false);

    // Sparse diff encoding & deterministic key order (tasks, loop, telemetry).
    expect(encodeHarnessFeatures({ tasks: true, loop: true, telemetry: true }, { isDraft: false })).toBeNull();
    expect(encodeHarnessFeatures({ tasks: true, loop: false, telemetry: true }, { isDraft: true })).toBeNull();
    expect(encodeHarnessFeatures({ telemetry: false, loop: false, tasks: false }, { isDraft: false })).toBe(
      '{"tasks":false,"loop":false,"telemetry":false}',
    );
    expect(encodeHarnessFeatures({ tasks: true, loop: true, telemetry: false }, { isDraft: true })).toBe(
      '{"loop":true,"telemetry":false}',
    );

    // Promote semantics: sparse diff naturally unlocks loop on untouched or telemetry-muted drafts while preserving explicit overrides.
    const untouchedDraftJson = encodeHarnessFeatures({ tasks: true, loop: false, telemetry: true }, { isDraft: true });
    expect(untouchedDraftJson).toBeNull();
    expect(resolveHarnessFeatures(untouchedDraftJson, { isDraft: true })).toEqual({ tasks: true, loop: false, telemetry: true });
    expect(resolveHarnessFeatures(untouchedDraftJson, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: true });

    const mutedDraftJson = encodeHarnessFeatures({ tasks: true, loop: false, telemetry: false }, { isDraft: true });
    expect(mutedDraftJson).toBe('{"telemetry":false}');
    expect(resolveHarnessFeatures(mutedDraftJson, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: false });

    const loopOnDraftJson = encodeHarnessFeatures({ tasks: true, loop: true, telemetry: true }, { isDraft: true });
    expect(loopOnDraftJson).toBe('{"loop":true}');
    expect(resolveHarnessFeatures(loopOnDraftJson, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: true });

    const loopOffRealJson = encodeHarnessFeatures({ tasks: true, loop: false, telemetry: true }, { isDraft: false });
    expect(loopOffRealJson).toBe('{"loop":false}');
    expect(resolveHarnessFeatures(loopOffRealJson, { isDraft: false })).toEqual({ tasks: true, loop: false, telemetry: true });
  });

  test("formatSessionBrief handles all 4 combinations and stays byte-for-byte identical when both enabled (and re-exported from chrome-bridge)", () => {
    const slug = "acme-42";
    const expectedTasks = `This terminal is tracked by cuddy on ticket ${slug}. Track multi-step work on the cuddy Tasks board: cuddy task add "<title>" --ticket ${slug} · cuddy task start <id> · cuddy task done <id> · cuddy task block <id> "<reason>"`;
    const expectedLoopTail = `Move the dev loop as stages progress: cuddy loop view --ticket ${slug} · cuddy loop start <step> --ticket ${slug} · cuddy loop done <step> --ticket ${slug}`;
    const expectedLoopOnly = `This terminal is tracked by cuddy on ticket ${slug}. ${expectedLoopTail}`;

    expect(formatSessionBrief(slug)).toBe(`${expectedTasks}\n${expectedLoopTail}`);
    expect(bridgeFormatSessionBrief(slug)).toBe(formatSessionBrief(slug));
    expect(formatSessionBrief(slug, { tasks: true, loop: true })).toBe(`${expectedTasks}\n${expectedLoopTail}`);
    expect(formatSessionBrief(slug, { tasks: true, loop: false })).toBe(expectedTasks);
    expect(formatSessionBrief(slug, { tasks: false, loop: true })).toBe(expectedLoopOnly);
    expect(formatSessionBrief(slug, { tasks: false, loop: false })).toBe("");
  });
});

// ── 3. run.configure Verb & agent.adopt --features ──────────────────────────

describe("3. run.configure verb & agent.adopt --features", () => {
  let backends: TerminalBackends;
  let hcCalls: string[];

  beforeEach(() => {
    freshLedger();
    registerProject("app", "/repos/app");
    const hc = fakeTerminal("hc", [claudeTerminal({ id: "t4", cwd: "/tmp/scratch", status: "idle" })]);
    hcCalls = hc.calls;
    backends = { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal };
  });
  afterEach(resetLedger);

  test("run.configure is strictly human-only, works on BOTH adopted and workspace live runs, stores sparse diff, logs run.configured, and renders text", async () => {
    expect(AGENT_ALLOWED_VERBS.has("run.configure")).toBe(false);

    // Adopted run on a draft ticket
    const draft = createTicket({ project: DRAFT_PROJECT, title: "Draft chat", status: "in_progress", draft: true });
    const adoptedRun = createRun({
      ticket_id: draft.id,
      workspace_uid: null,
      project: DRAFT_PROJECT,
      folder: "/tmp/scratch",
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t4",
      trust: "ask",
      started_by: "you",
    });

    // Agent caller refused BEFORE reading args
    await expect(
      runVerbCall("run.configure", { run: adoptedRun.id, loop: "on" }, verbCtx(backends, { actor: "agent", actorRef: String(adoptedRun.id) })),
    ).rejects.toMatchObject({ code: "AGENT_NOT_ALLOWED" });

    // CLI argvArgs supports --tasks off, --loop on, --telemetry false
    expect(argvArgs(verbNamed("run.configure"), ["--ticket", draft.slug, "--loop", "on", "--telemetry", "false"])).toEqual({
      ticket: draft.slug,
      loop: "on",
      telemetry: "false",
    });

    // Configure adopted draft run via --terminal
    const cfgDraft = await runVerbCall("run.configure", { terminal: "hc:t4", loop: "on", telemetry: "off" }, verbCtx(backends));
    expect(cfgDraft).toMatchObject({
      ticket: draft.slug,
      features: { tasks: true, loop: true, telemetry: false },
    });
    expect(getRun(adoptedRun.id)!.features_json).toBe('{"loop":true,"telemetry":false}');
    const draftEvents = eventsOfTicket(draft.id).filter((e) => e.kind === "run.configured");
    expect(draftEvents).toHaveLength(1);
    expect(JSON.parse(draftEvents[0]!.data)).toEqual({
      run_id: adoptedRun.id,
      features: { tasks: true, loop: true, telemetry: false },
    });
    expect(runConfigureText(cfgDraft as { run: Run; ticket: string | null; features: { tasks: boolean; loop: boolean; telemetry: boolean } }).join("\n")).toContain(
      "tasks=on · loop=on · telemetry=off",
    );

    // Resetting back to draft defaults clears features_json back to NULL (sparse diff)
    await runVerbCall("run.configure", { run: adoptedRun.id, loop: "false", telemetry: "true" }, verbCtx(backends));
    expect(getRun(adoptedRun.id)!.features_json).toBeNull();

    // Workspace run (workspace_uid !== null): MUST succeed (NO WORKSPACE_RUN_LOCKED refusal!)
    const wsTicket = createTicket({ project: "app", title: "Workspace work", status: "in_progress" });
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/feat", branch: "feat", index: 1, created_at: "2026-12-01", ticket_id: wsTicket.id });
    const wsUid = (getDb().query("SELECT uid FROM workspaces WHERE dir = '/ws/app/feat'").get() as { uid: string }).uid;
    const wsRun = createRun({
      ticket_id: wsTicket.id,
      workspace_uid: wsUid,
      project: "app",
      folder: "/ws/app/feat",
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t5",
      launch_id: "L-ws-1",
      trust: "ask",
      started_by: "you",
    });

    const cfgWs = await runVerbCall("run.configure", { ticket: wsTicket.slug, tasks: "off" }, verbCtx(backends));
    expect(cfgWs).toMatchObject({
      ticket: wsTicket.slug,
      features: { tasks: false, loop: true, telemetry: true },
    });
    expect(getRun(wsRun.id)!.features_json).toBe('{"tasks":false}');

    // Bad args, missing target, multiple targets, missing feature flags, missing/ended runs refused cleanly
    await expect(runVerbCall("run.configure", { tasks: "off" }, verbCtx(backends))).rejects.toMatchObject({ code: "USAGE" });
    await expect(runVerbCall("run.configure", { run: wsRun.id, ticket: wsTicket.slug, tasks: "off" }, verbCtx(backends))).rejects.toMatchObject({ code: "USAGE" });
    await expect(runVerbCall("run.configure", { run: wsRun.id }, verbCtx(backends))).rejects.toMatchObject({ code: "USAGE" });
    await expect(runVerbCall("run.configure", { run: wsRun.id, tasks: "maybe" }, verbCtx(backends))).rejects.toMatchObject({ code: "USAGE" });
    await expect(runVerbCall("run.configure", { run: 99999, tasks: "off" }, verbCtx(backends))).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });

    endRun(wsRun.id, "stopped");
    await expect(runVerbCall("run.configure", { run: wsRun.id, tasks: "on" }, verbCtx(backends))).rejects.toMatchObject({ code: "RUN_ENDED" });
    expect(() => updateRunFeatures(wsRun.id, null)).toThrow(/already ended/);
    expect(() => updateRunFeatures(99999, null)).toThrow(/No run #99999/);

    // Zero terminal keystrokes
    expect(hcCalls).toEqual([]);
  });

  test("agent.adopt --features persists sparse overrides and strictly rejects invalid/prototype payloads", async () => {
    // Reject bad JSON / unknown key / non-boolean / prototype key before creating ticket or run
    for (const bad of ["{bad", '{"unknown":true}', '{"tasks":"yes"}', '{"__proto__":true}', { constructor: false }, []]) {
      await expect(
        runVerbCall("agent.adopt", { terminal: "t4", title: "Bad features", draft: true, features: bad }, verbCtx(backends)),
      ).rejects.toMatchObject({ code: "USAGE" });
    }
    expect(getDb().query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });

    // Valid JSON string from CLI
    const adopted = await runVerbCall(
      "agent.adopt",
      { terminal: "t4", title: "Custom draft", draft: true, features: '{"loop":true,"telemetry":false}' },
      verbCtx(backends),
    );
    const run = adopted.run as Run;
    expect(run.features_json).toBe('{"loop":true,"telemetry":false}');
  });
});

// ── 4. Choke Point #1 (callVerb: MCP + CLI) ─────────────────────────────────

describe("4. Choke Point #1: callVerb gates task.*, annotation.*, and loop.* across MCP and CLI", () => {
  let folder: string;
  let backends: TerminalBackends;
  const ENV = { HC_TERMINAL_ID: "t9", ...SOCKET };

  beforeEach(() => {
    freshLedger();
    registerProject("app", "/repos/app");
    folder = tmpDir();
    const hc = fakeTerminal("hc", [claudeTerminal({ id: "t9", cwd: folder, status: "idle" })]);
    backends = { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal };
  });
  afterEach(resetLedger);

  test("tasks: false refuses task_* and annotation_* over MCP & agent CLI; loop: false refuses loop_*; flipping ON unlocks on the SAME server; humans/orchestrators/untracked unaffected", async () => {
    const ticket = createTicket({ project: "app", title: "Real ticket", status: "in_progress" });
    const liveRun = createRun({
      ticket_id: ticket.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
    });
    const existingTask = createTask({ ticketSlug: ticket.slug, title: "Existing task", source: "human" });
    const existingAnn = createAnnotation({ ticketSlug: ticket.slug, comment: "Fix margin", kind: "note" });

    // Start ONE MCP server and keep it alive across feature toggles!
    const server = serverFor(folder, ENV);

    // Baseline: both tasks and loop enabled on real ticket
    expect(await tool(server, "task_list")).toMatchObject({ isError: false });
    expect(await tool(server, "annotation_list")).toMatchObject({ isError: false });
    expect(await tool(server, "loop_view")).toMatchObject({ isError: false });

    // Turn Tasks OFF -> all task_* and annotation_* refuse over MCP AND agent CLI, while loop_* still works!
    await runVerbCall("run.configure", { run: liveRun.id, tasks: "off" }, verbCtx(backends));

    for (const [name, args] of [
      ["task_add", { title: "Blocked add" }],
      ["task_list", {}],
      ["task_view", { id: existingTask.id }],
      ["task_update", { id: existingTask.id, title: "Nope" }],
      ["task_start", { id: existingTask.id }],
      ["task_done", { id: existingTask.id }],
      ["task_block", { id: existingTask.id, reason: "nope" }],
      ["task_unblock", { id: existingTask.id }],
      ["task_reply", { id: existingTask.id, message: "nope" }],
      ["annotation_list", {}],
      ["annotation_attach", { annotation_id: existingAnn.id, task_id: existingTask.id }],
      ["annotation_dismiss", { annotation_id: existingAnn.id, reason: "nope" }],
    ] as const) {
      expect(await tool(server, name, args as Record<string, unknown>)).toMatchObject({
        isError: true,
        result: { error: { code: "HARNESS_FEATURE_DISABLED" } },
      });
    }
    // Agent CLI surface also refuses via callVerb
    const agentCliCtx = { ...cliContext(ENV), cwd: folder, interactive: null };
    await expect(runVerbCall("task.add", { title: "CLI blocked", ticket: ticket.slug }, agentCliCtx)).rejects.toMatchObject({
      code: "HARNESS_FEATURE_DISABLED",
    });
    await expect(runVerbCall("annotation.list", { ticket: ticket.slug }, agentCliCtx)).rejects.toMatchObject({
      code: "HARNESS_FEATURE_DISABLED",
    });
    // Loop still works while tasks=off!
    expect(await tool(server, "loop_view")).toMatchObject({ isError: false });

    // Turn Loop OFF, Tasks ON -> loop_* refuses over MCP & agent CLI, while task_* and annotation_* work immediately on the SAME server!
    await runVerbCall("run.configure", { run: liveRun.id, tasks: "on", loop: "off" }, verbCtx(backends));

    expect(await tool(server, "task_list")).toMatchObject({ isError: false });
    expect(await tool(server, "annotation_list")).toMatchObject({ isError: false });

    for (const [name, args] of [
      ["loop_view", {}],
      ["loop_start", { step_id: "read" }],
      ["loop_done", { step_id: "read" }],
      ["loop_skip", { step_id: "plan", reason: "nope" }],
      ["loop_add_step", { id: "spike", label: "Spike", after: ["read"], reason: "nope" }],
    ] as const) {
      expect(await tool(server, name, args as Record<string, unknown>)).toMatchObject({
        isError: true,
        result: { error: { code: "HARNESS_FEATURE_DISABLED" } },
      });
    }
    await expect(runVerbCall("loop.view", { ticket: ticket.slug }, agentCliCtx)).rejects.toMatchObject({
      code: "HARNESS_FEATURE_DISABLED",
    });

    // Human caller (actor: "you") is NEVER blocked even when loop=off on the run
    expect(await runVerbCall("loop.view", { ticket: ticket.slug }, verbCtx(backends))).toMatchObject({ ticket: ticket.slug });

    // Flip Loop back ON -> immediately unlocks on the SAME un-restarted MCP server!
    await runVerbCall("run.configure", { run: liveRun.id, loop: "on" }, verbCtx(backends));
    expect(await tool(server, "loop_view")).toMatchObject({ isError: false });
    expect(await tool(server, "loop_start", { step_id: "read" })).toMatchObject({ isError: false });

    // Turn BOTH off on liveRun, then verify orchestrator & untracked ambient agent (here.run === null) are UNAFFECTED!
    await runVerbCall("run.configure", { run: liveRun.id, tasks: "off", loop: "off" }, verbCtx(backends));

    const orchServer = serverFor(tmpDir(), { CUDDY_ORCHESTRATOR_PROJECT: "app" });
    expect(await tool(orchServer, "task_list", { ticket: ticket.slug })).toMatchObject({ isError: false });
    expect(await tool(orchServer, "annotation_list", { ticket: ticket.slug })).toMatchObject({ isError: false });
    expect(await tool(orchServer, "loop_view", { ticket: ticket.slug })).toMatchObject({ isError: false });

    const ambientServer = serverFor(tmpDir(), {});
    expect(await tool(ambientServer, "task_list", { ticket: ticket.slug })).toMatchObject({ isError: false });
    expect(await tool(ambientServer, "loop_view", { ticket: ticket.slug })).toMatchObject({ isError: false });
  });
});

// ── 6. Telemetry Suppression (telemetry: false) ─────────────────────────────

describe("6. telemetry suppression (telemetry: false)", () => {
  let folder: string;
  let backends: TerminalBackends;

  beforeEach(() => {
    freshLedger();
    registerProject("app", "/repos/app");
    folder = tmpDir();
    const hc = fakeTerminal("hc", [claudeTerminal({ id: "t9", cwd: folder, status: "idle" })]);
    backends = { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal };
    updateTelemetrySettings({ enabled: true, excludedProjects: [] });
  });
  afterEach(resetLedger);

  test("suppresses recordToolCall for BOTH CLI and MCP when run has telemetry: false, while recording telemetry: true runs", async () => {
    const tMuted = createTicket({ project: "app", title: "Muted run", status: "in_progress" });
    const mutedRun = createRun({
      ticket_id: tMuted.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      features_json: '{"telemetry":false}',
    });
    const tActive = createTicket({ project: "app", title: "Active run", status: "in_progress" });
    const activeRun = createRun({
      ticket_id: tActive.id,
      project: "app",
      folder: tmpDir(),
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t10",
      trust: "ask",
      started_by: "you",
    });

    expect(isRunTelemetryEnabled(mutedRun.id)).toBe(false);
    expect(isRunTelemetryEnabled(activeRun.id)).toBe(true);
    expect(isRunTelemetryEnabled(999999)).toBe(true); // fail-open when missing

    // Direct recordToolCall
    expect(recordToolCall({ surface: "mcp", tool: "task_list", ok: true, code: null, field: null, durationMs: 5, runId: mutedRun.id, ticketId: tMuted.id, project: "app" })).toBe(false);
    expect(recordToolCall({ surface: "mcp", tool: "task_list", ok: true, code: null, field: null, durationMs: 5, runId: activeRun.id, ticketId: tActive.id, project: "app" })).toBe(true);

    // MCP serverFor onToolCall path
    const mutedEnv = { HC_TERMINAL_ID: "t9", ...SOCKET };
    const mutedServer = serverFor(folder, mutedEnv);
    expect(await tool(mutedServer, "task_list")).toMatchObject({ isError: false });

    // Agent CLI cliContext onVerbCall path
    const mutedCli = { ...cliContext(mutedEnv), cwd: folder, interactive: null };
    await runVerbCall("task.list", { ticket: tMuted.slug }, mutedCli);

    const activeEnv = { HC_TERMINAL_ID: "t10", ...SOCKET };
    const activeCli = { ...cliContext(activeEnv), cwd: activeRun.folder, interactive: null };
    await runVerbCall("task.list", { ticket: tActive.slug }, activeCli);

    const rows = getDb().query("SELECT run_id, surface, tool FROM tool_calls ORDER BY id").all() as { run_id: number | null; surface: string; tool: string }[];
    expect(rows.filter((r) => r.run_id === mutedRun.id)).toEqual([]);
    expect(rows.filter((r) => r.run_id === activeRun.id)).toEqual([
      { run_id: activeRun.id, surface: "mcp", tool: "task_list" },
      { run_id: activeRun.id, surface: "cli", tool: "task.list" },
    ]);
  });

  test("sightings suppress NEW run.blocked when telemetry: false, STILL close already-open blocks with run.unblocked, and STILL emit run.finished & run.ended", () => {
    const ticket = createTicket({ project: "app", title: "Block edge case", status: "in_progress" });
    const run = createRun({
      ticket_id: ticket.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      started_at: 1_000,
    });

    // 1. Telemetry ON: enters blocked -> emits run.blocked
    const ev1 = recordSighting(run, { kind: "status", status: "blocked", blockedKind: "permission", message: "Run rm?", turn: 1, at: 2_000, seq: 1 });
    expect(ev1.map((e) => e.kind)).toEqual(["run.blocked"]);

    // 2. Toggle telemetry OFF mid-block
    const muted = updateRunFeatures(run.id, '{"telemetry":false}');

    // 3. Another blocked prompt while muted -> suppressed (NO new run.blocked!)
    const ev2 = recordSighting(muted, { kind: "status", status: "blocked", blockedKind: "question", message: "Another prompt?", turn: 1, at: 3_000, seq: 2 });
    expect(ev2).toEqual([]);

    // 4. Leaves blocked -> MUST still emit run.unblocked so the open block closes cleanly!
    const ev3 = recordSighting(muted, { kind: "status", status: "working", blockedKind: null, message: null, turn: 1, at: 4_000, seq: 3 });
    expect(ev3.map((e) => e.kind)).toEqual(["run.unblocked"]);

    // 5. Enters blocked again while still muted -> suppressed!
    const ev4 = recordSighting(muted, { kind: "status", status: "blocked", blockedKind: "permission", message: "Later prompt", turn: 2, at: 5_000, seq: 4 });
    expect(ev4).toEqual([]);

    // 6. Done & exit while muted -> operational lifecycle events STILL emitted!
    const ev5 = recordSighting(muted, { kind: "status", status: "done", blockedKind: null, message: "All set", turn: 2, at: 6_000, seq: 5 });
    expect(ev5.map((e) => e.kind)).toEqual(["run.finished"]);
    const ev6 = recordSighting(muted, { kind: "exit", exitCode: 0, exitReason: "exited", exitSignal: null, at: 7_000, seq: 6 });
    expect(ev6.map((e) => e.kind)).toEqual(["run.ended"]);

    // Pure decide() unit check
    expect(
      decide(muted, { kind: "status", status: "blocked", blockedKind: "permission", message: "x", turn: 1, at: 100, seq: null }, { blocked: null, turnFinished: false }).events,
    ).toEqual([]);

    // Operational ticket timeline still sees ONE cleanly closed 2s block span (2000..4000), never an open/phantom 24h span.
    const timeline = computeTicketTimeline(ticket.slug, { now: 10_000 });
    expect(timeline.filter((item) => item.kind === "blocked")).toEqual([
      { kind: "blocked", at: 2_000, endAt: 4_000, actor: "agent", runId: run.id, ref: "permission", label: "Stopped for you (permission)" },
    ]);

    // ComputeInsights excludes the muted run's mid-run toggled blocks completely!
    const snap = computeInsights({ rangeDays: 7, now: 10_000 });
    expect(snap.summary.blockedSpansCount).toBe(0);
    expect(snap.summary.totalBlockedMs).toBe(0);

    // If a run toggles telemetry OFF mid-block and later back ON, the cleanly closed 2s block span (never a 24h capped span) is counted accurately.
    const tToggleBack = createTicket({ project: "app", title: "Toggle back on", status: "in_progress" });
    const runBack = createRun({
      ticket_id: tToggleBack.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t10",
      trust: "ask",
      started_by: "you",
      started_at: 1_000,
    });
    recordSighting(runBack, { kind: "status", status: "blocked", blockedKind: "permission", message: "Approve?", turn: 1, at: 2_000, seq: 1 });
    const mutedBack = updateRunFeatures(runBack.id, '{"telemetry":false}');
    recordSighting(mutedBack, { kind: "status", status: "working", blockedKind: null, message: null, turn: 1, at: 4_000, seq: 2 });
    updateRunFeatures(runBack.id, null);
    const snapBack = computeInsights({ rangeDays: 7, now: 10_000 });
    expect(snapBack.summary.blockedSpansCount).toBe(1);
    expect(snapBack.summary.totalBlockedMs).toBe(2_000);
  });

  test("suppresses Tier 0 task.created, task.status, and annotation.triaged when live run has telemetry: false; resumes once re-enabled", () => {
    const ticket = createTicket({ project: "app", title: "Quiet tasks", status: "in_progress" });
    const run = createRun({
      ticket_id: ticket.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      features_json: '{"telemetry":false}',
    });

    const t1 = createTask({ ticketSlug: ticket.slug, title: "Work item", source: "agent" });
    startTask(t1.id);
    completeTask(t1.id, { actor: "agent", note: "done" });
    const ann1 = createAnnotation({ ticketSlug: ticket.slug, comment: "Pin 1", kind: "note" });
    attachAnnotationToTask(ann1.id, t1.id, "agent");
    const ann2 = createAnnotation({ ticketSlug: ticket.slug, comment: "Pin 2", kind: "note" });
    dismissAnnotation(ann2.id, "dup", "agent");

    // Tasks and annotations persisted normally, while ZERO Tier 0 Insights events were written!
    expect(listTasks({ ticketSlug: ticket.slug, includeDone: true })).toHaveLength(1);
    expect(getAnnotation(ann1.id)!.triageState).toBe("attached");
    expect(getAnnotation(ann2.id)!.triageState).toBe("dismissed");
    const mutedTier0 = eventsOfTicket(ticket.id).filter((e) => ["task.created", "task.status", "annotation.triaged"].includes(e.kind));
    expect(mutedTier0).toEqual([]);

    // Re-enable telemetry -> events resume!
    updateRunFeatures(run.id, null);
    const t2 = createTask({ ticketSlug: ticket.slug, title: "Loud item", source: "agent" });
    startTask(t2.id);
    const ann3 = createAnnotation({ ticketSlug: ticket.slug, comment: "Pin 3", kind: "note" });
    dismissAnnotation(ann3.id, "ok", "agent");

    const resumedTier0 = eventsOfTicket(ticket.id).filter((e) => ["task.created", "task.status", "annotation.triaged"].includes(e.kind));
    expect(resumedTier0.map((e) => e.kind)).toEqual(["task.created", "task.status", "annotation.triaged"]);
  });

  test("computeInsights readAdoption excludes runs with telemetry: false from runsCount and runs-without-adoption leads (and handles malformed JSON safely)", () => {
    const now = 100_000;
    // 4 finished muted runs with zero tasks/loop -> must NOT count or fire runs-without-adoption lead!
    for (let i = 0; i < 4; i++) {
      const t = createTicket({ project: "app", title: `Muted ${i}` });
      const r = createRun({
        ticket_id: t.id,
        project: "app",
        folder,
        harness: "claude",
        terminal_backend: "hc",
        trust: "ask",
        started_by: "you",
        started_at: now - 5_000,
        features_json: '{"telemetry":false}',
      });
      endRun(r.id, "exited", now - 1_000);
    }
    // 1 normal run + 1 run with malformed features_json + 2 runs with non-telemetry overrides ('{"loop":true}', '{"tasks":false}')
    // Runs with '{"loop":true}' or '{"tasks":false}' (absent $.telemetry) MUST NOT be dropped by SQL 3VL!
    const tNormal = createTicket({ project: "app", title: "Normal" });
    const rNormal = createRun({
      ticket_id: tNormal.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
    });
    endRun(rNormal.id, "exited", now - 1_000);

    const tBadJson = createTicket({ project: "app", title: "Corrupt features_json" });
    const rBadJson = createRun({
      ticket_id: tBadJson.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
      features_json: "{malformed",
    });
    endRun(rBadJson.id, "exited", now - 1_000);

    const tLoopOn = createTicket({ project: "app", title: "Loop override only", draft: true });
    const rLoopOn = createRun({
      ticket_id: tLoopOn.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
      features_json: '{"loop":true}',
    });
    endRun(rLoopOn.id, "exited", now - 1_000);

    const tTasksOff = createTicket({ project: "app", title: "Tasks off only" });
    const rTasksOff = createRun({
      ticket_id: tTasksOff.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
      features_json: '{"tasks":false}',
    });
    endRun(rTasksOff.id, "exited", now - 1_000);

    const tLoopAndTelOff = createTicket({ project: "app", title: "Loop and telemetry both off" });
    const rLoopAndTelOff = createRun({
      ticket_id: tLoopAndTelOff.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
      features_json: '{"loop":false,"telemetry":false}',
    });
    endRun(rLoopAndTelOff.id, "exited", now - 1_000);

    const snap = computeInsights({ rangeDays: 7, now });
    expect(snap.summary.runsCount).toBe(4);
    expect(snap.toolFriction.adoption.totalRuns).toBe(4);
    // 4 unadopted non-muted finished runs -> lead says 4 of 4 (none of the 5 muted runs leak in!)
    expect(snap.leads.find((l) => l.id === "runs-without-adoption")).toMatchObject({
      metric: 4,
      title: "4 finished runs used neither tasks nor the loop",
    });
  });

  test("computeInsights excludes telemetry: false runs from ticketsTouched, loopRework.stages, loop-skips leads, postHandoffAnnotations, and mid-run toggled blocks/tools", () => {
    const now = 200_000;
    const t0 = now - 20_000;
    updateTelemetrySettings({ enabled: true });

    // 3 muted tickets: each starts a muted run, writes run.* events, skips `plan`, completes `ship`, drops an annotation,
    // and also logs pre-toggle block/tool/task events before toggling telemetry OFF mid-run!
    for (let i = 0; i < 3; i++) {
      const t = createTicket({ project: "app", title: `Muted full ${i}`, status: "in_progress" });
      const r = createRun({
        ticket_id: t.id,
        project: "app",
        folder,
        harness: "claude",
        terminal_backend: "hc",
        trust: "ask",
        started_by: "you",
        started_at: t0,
      });
      // Operational & pre-toggle telemetry written BEFORE toggling telemetry OFF mid-run:
      appendEvent({ kind: "run.started", actor: "you", project: "app", ticket_id: t.id, run_id: r.id, at: t0, data: {} });
      appendEvent({ kind: "run.blocked", actor: "daemon", project: "app", ticket_id: t.id, run_id: r.id, at: t0 + 1_000, data: { blockedKind: "permission" } });
      appendEvent({ kind: "run.unblocked", actor: "daemon", project: "app", ticket_id: t.id, run_id: r.id, at: t0 + 2_000, data: { status: "working" } });
      recordToolCall({ surface: "mcp", tool: "task_start", ok: false, code: "TASK_NOT_FOUND", field: "id", durationMs: 12, runId: r.id, ticketId: t.id, project: "app", at: t0 + 1_500 });
      // Human CLI tool call (runId: null) inside the muted run window on this ticket
      recordToolCall({ surface: "cli", tool: "task.list", ok: true, code: null, field: null, durationMs: 5, runId: null, ticketId: t.id, project: "app", at: t0 + 1_600 });
      const tsk = createTask({ ticketSlug: t.slug, title: "Muted task", source: "agent" }, { now: () => t0 + 1_700 });
      completeTask(tsk.id, { actor: "agent", note: "done" }, { now: () => t0 + 1_800 });

      // Now toggle telemetry OFF mid-run!
      updateRunFeatures(r.id, '{"telemetry":false}');
      appendEvent({ kind: "run.configured", actor: "you", project: "app", ticket_id: t.id, run_id: r.id, at: t0 + 2_500, data: {} });

      // Loop activity (skip plan + complete ship) during muted run window
      changeLoop(t.slug, "agent", { type: "skip", id: "plan", reason: "muted skip" }, { now: () => t0 + 3_000 });
      changeLoop(t.slug, "agent", { type: "complete", id: "ship" }, { now: () => t0 + 4_000 });
      // Post-handoff annotation created during muted run & tagged with session_id = run:<id>
      createAnnotation({ ticketSlug: t.slug, sessionId: `run:${r.id}`, comment: "Muted pin", kind: "note" }, { now: () => t0 + 5_000 });

      endRun(r.id, "exited", t0 + 6_000);
      appendEvent({ kind: "run.ended", actor: "daemon", project: "app", ticket_id: t.id, run_id: r.id, at: t0 + 6_000, data: { reason: "exited" } });
    }

    // Also: a ticket with an UNMUTED handoff + a muted run later + an annotation tagged with the muted run's session_id
    const tMixed = createTicket({ project: "app", title: "Mixed unmuted + muted", status: "in_progress" });
    changeLoop(tMixed.slug, "agent", { type: "enter", id: "read" }, { now: () => t0 + 1_000 });
    changeLoop(tMixed.slug, "agent", { type: "complete", id: "ship" }, { now: () => t0 + 2_000 });
    const mutedOnMixed = createRun({
      ticket_id: tMixed.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      started_at: t0 + 3_000,
      features_json: '{"telemetry":false}',
    });
    // Annotation during muted run window -> excluded from postHandoffAnnotations
    createAnnotation({ ticketSlug: tMixed.slug, sessionId: `run:${mutedOnMixed.id}`, comment: "During muted run", kind: "note" }, { now: () => t0 + 4_000 });
    endRun(mutedOnMixed.id, "exited", t0 + 5_000);
    // Annotation AFTER muted run ended, still carrying muted session_id -> excluded!
    createAnnotation({ ticketSlug: tMixed.slug, sessionId: `run:${mutedOnMixed.id}`, comment: "Session-linked muted pin", kind: "note" }, { now: () => t0 + 6_000 });
    // Annotation AFTER muted run ended, not linked to muted session -> INCLUDED (1 post-handoff annotation)!
    createAnnotation({ ticketSlug: tMixed.slug, sessionId: null, comment: "Real post-handoff pin", kind: "note" }, { now: () => t0 + 7_000 });

    const snap = computeInsights({ rangeDays: 7, now });
    // Only tMixed was touched outside muted runs (all 3 muted-only tickets excluded!)
    expect(snap.summary.ticketsTouched).toBe(1);
    expect(snap.summary.runsCount).toBe(0);
    expect(snap.summary.blockedSpansCount).toBe(0);
    expect(snap.summary.totalBlockedMs).toBe(0);
    expect(snap.summary.tasksCompleted).toBe(0);
    expect(snap.summary.tasksReopened).toBe(0);
    expect(snap.summary.annotationsTriaged).toBe(0);
    expect(snap.summary.toolCallsCount).toBe(0);
    expect(snap.summary.toolRefusalRate).toBeNull();
    // Only tMixed's unmuted loop stages (read enter + ship complete) appear — ZERO muted `plan` skips!
    expect(snap.loopRework.stages.map((s) => [s.stepId, s.entries, s.completions, s.skips])).toEqual([
      ["read", 1, 0, 0],
      ["ship", 0, 1, 0],
    ]);
    expect(snap.loopRework.postHandoffAnnotations).toBe(1);
    expect(snap.leads.some((l) => l.id.startsWith("loop-skips:"))).toBe(false);
    expect(snap.leads.some((l) => l.id.startsWith("tool-refusals:"))).toBe(false);
  });

  test("recordToolCall suppresses ticketId-scoped calls (e.g. human CLI) when the ticket's live run has telemetry: false", () => {
    updateTelemetrySettings({ enabled: true });
    const ticket = createTicket({ project: "app", title: "Human CLI muted ticket", status: "in_progress" });
    const run = createRun({
      ticket_id: ticket.id,
      project: "app",
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      features_json: '{"telemetry":false}',
    });

    // Human CLI call has runId: null and ticketId: ticket.id -> MUST be suppressed!
    expect(
      recordToolCall({
        surface: "cli",
        tool: "task.list",
        ok: true,
        code: null,
        field: null,
        durationMs: 4,
        runId: null,
        ticketId: ticket.id,
        project: "app",
      }),
    ).toBe(false);
    expect(getDb().query("SELECT * FROM tool_calls").all()).toEqual([]);

    // Re-enable telemetry -> ticketId-scoped call records normally!
    updateRunFeatures(run.id, null);
    expect(
      recordToolCall({
        surface: "cli",
        tool: "task.list",
        ok: true,
        code: null,
        field: null,
        durationMs: 4,
        runId: null,
        ticketId: ticket.id,
        project: "app",
      }),
    ).toBe(true);
    expect(getDb().query("SELECT * FROM tool_calls").all()).toHaveLength(1);
  });

  test("MCP instructionsFor dynamically reflects enabled tasks & loop features", () => {
    const wsDir = tmpDir();
    mkdirSync(wsDir, { recursive: true });
    const wsTicket = createTicket({ project: "app", title: "Workspace dynamic instructions", status: "in_progress" });
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "dyn-instr", index: 1, created_at: "2026-12-01", ticket_id: wsTicket.id });
    const wsUid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(wsDir) as { uid: string }).uid;
    const wsRun = createRun({
      ticket_id: wsTicket.id,
      workspace_uid: wsUid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      launch_id: "L-dyn-ws",
      trust: "ask",
      started_by: "you",
    });

    // 1. Standard workspace run (tasks: true, loop: true): includes BOTH tasks/Canvas threads AND dev loop!
    const bothOn = serverFor(wsDir, { CUDDY_LAUNCH_ID: "L-dyn-ws" }).instructions;
    expect(bothOn).toContain("Tasks board");
    expect(bothOn).toContain("task_add");
    expect(bothOn).toContain("annotation_list");
    expect(bothOn).toContain("browser_threads");
    expect(bothOn).toContain("loop_start");
    expect(bothOn).toContain("loop_done");

    // 2. Tasks OFF, Loop ON: omits tasks/annotations/Canvas threads guidance, keeps dev loop & honest disabled note!
    updateRunFeatures(wsRun.id, '{"tasks":false}');
    const tasksOff = serverFor(wsDir, { CUDDY_LAUNCH_ID: "L-dyn-ws" }).instructions;
    expect(tasksOff).not.toContain("Tasks board");
    expect(tasksOff).not.toContain("task_add");
    expect(tasksOff).not.toContain("annotation_list");
    expect(tasksOff).not.toContain("browser_threads");
    expect(tasksOff).not.toContain("browser_thread_create");
    expect(tasksOff).not.toContain("browser_reply");
    expect(tasksOff).toContain("Tasks & Pins");
    expect(tasksOff).toContain("currently disabled in the Harness configuration menu");
    expect(tasksOff).toContain("loop_start");
    expect(tasksOff).toContain("loop_done");
    expect(tasksOff).toContain("browser_snapshot");

    // 3. Adopted draft run (default tasks: true, loop: false): omits dev loop guidance, keeps tasks & honest disabled note!
    const draft = createTicket({ project: DRAFT_PROJECT, title: "Draft dynamic instructions", status: "in_progress", draft: true });
    const draftRun = createRun({
      ticket_id: draft.id,
      workspace_uid: null,
      project: DRAFT_PROJECT,
      folder,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t44",
      trust: "ask",
      started_by: "you",
    });
    const draftEnv = { HC_TERMINAL_ID: "t44", ...SOCKET };
    const draftInstr = serverFor(folder, draftEnv).instructions;
    expect(draftInstr).toContain("Tasks board");
    expect(draftInstr).toContain("task_add");
    expect(draftInstr).toContain("browser_threads");
    expect(draftInstr).not.toContain("loop_start");
    expect(draftInstr).not.toContain("loop_done");
    expect(draftInstr).toContain("Dev Loop (loop_*) is currently disabled in the Harness configuration menu");

    // 4. Both tasks: false and loop: false on draft: omits both & notes both disabled!
    updateRunFeatures(draftRun.id, '{"tasks":false}');
    const bothOff = serverFor(folder, draftEnv).instructions;
    expect(bothOff).not.toContain("Tasks board");
    expect(bothOff).not.toContain("loop_start");
    expect(bothOff).toContain("Tasks & Pins");
    expect(bothOff).toContain("Dev Loop (loop_*) is currently disabled");
    expect(bothOff).toContain("ticket_view");
    expect(bothOff).toContain("browser_snapshot");
  });

  test("ticket.promote canonicalizes '{\"loop\":true}' -> null while still auto-unlocking loop: true on null and '{\"telemetry\":false}' drafts", () => {
    // Case A: Draft with {"loop":true} -> promoted -> features_json canonicalized to null!
    const d1 = createTicket({ project: DRAFT_PROJECT, title: "Loop explicitly on", status: "in_progress", draft: true });
    const r1 = createRun({
      ticket_id: d1.id,
      project: DRAFT_PROJECT,
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      features_json: '{"loop":true}',
    });
    promoteTicket(d1.slug, { project: "app" });
    expect(getRun(r1.id)!.features_json).toBeNull();
    expect(resolveHarnessFeatures(getRun(r1.id)!.features_json, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: true });

    // Case B: Draft with {"loop":true,"telemetry":false} -> promoted -> canonicalized to '{"telemetry":false}'!
    const d2 = createTicket({ project: DRAFT_PROJECT, title: "Loop on + telemetry off", status: "in_progress", draft: true });
    const r2 = createRun({
      ticket_id: d2.id,
      project: DRAFT_PROJECT,
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      features_json: '{"loop":true,"telemetry":false}',
    });
    promoteTicket(d2.slug, { project: "app" });
    expect(getRun(r2.id)!.features_json).toBe('{"telemetry":false}');
    expect(resolveHarnessFeatures(getRun(r2.id)!.features_json, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: false });

    // Case C: Untouched draft (null) -> promoted -> stays null and auto-unlocks loop: true!
    const d3 = createTicket({ project: DRAFT_PROJECT, title: "Untouched draft", status: "in_progress", draft: true });
    const r3 = createRun({
      ticket_id: d3.id,
      project: DRAFT_PROJECT,
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      features_json: null,
    });
    promoteTicket(d3.slug, { project: "app" });
    expect(getRun(r3.id)!.features_json).toBeNull();
    expect(resolveHarnessFeatures(getRun(r3.id)!.features_json, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: true });

    // Case D: Draft with {"telemetry":false} -> promoted -> stays '{"telemetry":false}' and auto-unlocks loop: true!
    const d4 = createTicket({ project: DRAFT_PROJECT, title: "Telemetry off draft", status: "in_progress", draft: true });
    const r4 = createRun({
      ticket_id: d4.id,
      project: DRAFT_PROJECT,
      folder,
      harness: "claude",
      terminal_backend: "hc",
      trust: "ask",
      started_by: "you",
      features_json: '{"telemetry":false}',
    });
    promoteTicket(d4.slug, { project: "app" });
    expect(getRun(r4.id)!.features_json).toBe('{"telemetry":false}');
    expect(resolveHarnessFeatures(getRun(r4.id)!.features_json, { isDraft: false })).toEqual({ tasks: true, loop: true, telemetry: false });
  });
});

// ── 7. Resume Lifecycle Preservation ────────────────────────────────────────

describe("7. agent.resume carries features_json forward to the resumed run", () => {
  let savedHome: string | undefined;
  let repo: string;

  beforeEach(() => {
    const world = setupWorld();
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = world.dir;
    setLogPath(join(world.dir, "logs"));
    repo = makeRepoFixture(world.dir, "app", {
      withOrigin: true,
      yaml: `project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\n  base_branch: main\n  max_workspaces: 3\nservices: {}\n`,
    });
    registerProject("app", repo);
  });

  afterEach(() => {
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    teardownWorld();
  });

  test("resuming an ended run preserves its configured features_json on the new run", async () => {
    const ticket = createTicket({ project: "app", title: "Resumable feature ticket", status: "in_progress" });
    const wsDir = tmpDir();
    mkdirSync(wsDir, { recursive: true });
    registerWorkspace("app", repo, { dir: wsDir, branch: "resume-feat", index: 1, created_at: "2026-12-01", ticket_id: ticket.id });
    const wsUid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(wsDir) as { uid: string }).uid;
    const prior = createRun({
      ticket_id: ticket.id,
      workspace_uid: wsUid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-prior",
      harness_session_id: "sess-123",
      trust: "ask",
      started_by: "you",
      features_json: '{"loop":false,"telemetry":false}',
    });
    endRun(prior.id, "stopped");

    const hc = fakeTerminal("hc", []);
    const deps: LaunchDeps = {
      backends: { hc: hc.terminal, tmux: fakeTerminal("tmux").terminal },
      now: () => 50_000,
      home: "devbox",
      memory: () => ({
        state: "ok",
        machine: null,
        freeMb: 8192,
        totalMb: 16384,
        thresholdMb: 512,
        top: [],
        services: [],
        why: "ok",
      }),
      harness: () => ({
        id: "claude",
        label: "Claude",
        can: { resume: true, remoteChat: false, status: true, usage: false },
        available: async () => ({ ok: true }),
        wire: async () => ({ written: [], skipped: [] }),
        sessionArgv: () => ({ argv: ["claude"], env: {}, unset: [] }),
        readBlocked: () => null,
        transcripts: () => ({ read: async () => [] }),
      }) as never,
    };

    const resumed = await startAgent(
      {
        ticket,
        harness: "claude",
        machine: null,
        trust: "ask",
        kickoff: true,
        take: false,
        force: { lowMemory: false },
        resume: prior,
        actor: "you",
        actorRef: null,
      },
      deps,
    );
    expect(resumed.run.id).not.toBe(prior.id);
    expect(resumed.run.features_json).toBe('{"loop":false,"telemetry":false}');
    expect(getRun(resumed.run.id)!.features_json).toBe('{"loop":false,"telemetry":false}');
  });
});

// ── 5 & 8. Chrome Bridge, WS, Choke Point #2 (/chrome/rpc), & Lifecycle ─────

describe("5 & 8. Chrome Bridge, WS RPCs, Choke Point #2 (/chrome/rpc), and draft/promote/reattach lifecycles", () => {
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let chatDir: string;
  let wsDir: string;
  let repo: string;

  beforeEach(() => {
    const world = setupWorld();
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = world.dir;
    setLogPath(join(world.dir, "logs"));
    token = ensureChromeToken();
    chatDir = tmpDir();
    wsDir = tmpDir();
    mkdirSync(wsDir, { recursive: true });
    repo = makeRepoFixture(world.dir, "app", {
      withOrigin: true,
      yaml: `project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\n  base_branch: main\n  max_workspaces: 3\nservices: {}\n`,
    });
    registerProject("app", repo);

    const startedAt = Date.now() - 60_000;
    standins = makeStandins({
      hc: {
        server: { name: "dev-server", version: "0.1.21", pid: 7777 },
        terminals: [
          { address: "t4", argv: ["env", "--", "claude"], cwd: chatDir, created_ms: startedAt, status: { state: "idle", app: "claude-code" } },
          { address: "t5", argv: ["env", "--", "claude"], cwd: wsDir, created_ms: startedAt, status: { state: "idle", app: "claude-code" }, labels: { [RUN_LABEL]: "L-ws-live" } },
          { address: "t6", argv: ["/bin/bash"], cwd: chatDir, created_ms: startedAt, status: { state: "idle" } },
          {
            address: "t7",
            argv: ["env", "--", "claude"],
            cwd: repo,
            created_ms: startedAt,
            status: { state: "idle", app: "claude-code" },
            labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: "app" },
          },
          { address: "t8", argv: ["env", "--", "claude"], cwd: chatDir, created_ms: startedAt, status: { state: "idle", app: "claude-code" } },
          {
            address: "t9",
            argv: ["hc", "host", "login", "remote"],
            cwd: chatDir,
            created_ms: startedAt,
            status: { state: "idle" },
            labels: { [ROLE_LABEL]: HOST_AUTH_ROLE },
          },
          { address: "t10", argv: ["/bin/bash"], cwd: wsDir, created_ms: startedAt, status: { state: "idle" } },
        ],
      },
    });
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

  const typed = () => standins.calls("hc").filter((c) => ["send", "keys", "interrupt"].includes(String(c.argv[0])));
  const sentPrompts = () => standins.calls("hc").filter((c) => "sent" in c);

  async function rpc(method: string, caller: Record<string, unknown>, args: Record<string, unknown> = {}) {
    const res = await fetch(`http://127.0.0.1:${server!.port}/chrome/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, caller, args }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  test("welcome carries telemetry, insights.config broadcasts telemetry.updated, and sessions carry features only when tracked", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      const welcome = await ext.hello(token);
      expect(welcome.telemetry).toEqual({ enabled: false, excludedProjects: [] });
      // Untracked agent (hc:t4) and plain shell (hc:t6) omit features
      const t4Summary = (welcome.sessions as Record<string, any>[]).find((s) => s.key === "hc:t4");
      const t6Summary = (welcome.sessions as Record<string, any>[]).find((s) => s.key === "hc:t6");
      expect(t4Summary?.harnessStatus).toBe("off");
      expect(t4Summary).not.toHaveProperty("features");
      expect(t6Summary?.harnessStatus).toBe("off");
      expect(t6Summary).not.toHaveProperty("features");

      const cfgRes = await ext.request(
        "insights.config",
        { enabled: true, excludedProjects: ["app"] },
        "insights.config.result",
      );
      expect(cfgRes).toMatchObject({ ok: true, settings: { enabled: true, excludedProjects: ["app"] } });
      const pushed = await ext.next((m) => m.type === "telemetry.updated");
      expect(pushed.telemetry).toEqual({ enabled: true, excludedProjects: ["app"] });
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("session.configure updates adopted & workspace runs, broadcasts updates, refuses shells/orchestrators/untracked/bad payloads, and handles credential revocation (code REVOKED + close 1008)", async () => {
    const wsTicket = createTicket({ project: "app", title: "Workspace ticket", status: "in_progress" });
    registerWorkspace("app", repo, { dir: wsDir, branch: "ws-cfg", index: 1, created_at: "2026-12-01", ticket_id: wsTicket.id });
    const wsUid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(wsDir) as { uid: string }).uid;
    const wsRun = createRun({
      ticket_id: wsTicket.id,
      workspace_uid: wsUid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t5",
      launch_id: "L-ws-live",
      trust: "ask",
      started_by: "you",
    });

    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // Adopt t4 as draft
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Config target" },
        "session.adopt_draft.result",
      );
      expect(adopted).toMatchObject({ ok: true, features: { tasks: true, loop: false, telemetry: true } });

      // Configure adopted run -> broadcasts sessions.updated + threads.updated
      const cfgAdopted = await ext.request(
        "session.configure",
        { sessionKey: `run:${adopted.runId}`, features: { loop: true, telemetry: false } },
        "session.configure.result",
      );
      expect(cfgAdopted).toMatchObject({
        ok: true,
        runId: adopted.runId,
        features: { tasks: true, loop: true, telemetry: false },
      });
      await ext.latest("sessions.updated", (m) =>
        m.sessions.some(
          (s: Record<string, any>) =>
            s.key === `run:${adopted.runId}` &&
            s.features?.tasks === true &&
            s.features?.loop === true &&
            s.features?.telemetry === false,
        ),
      );
      await ext.next((m) => m.type === "threads.updated");

      // Configure workspace run (works on workspace runs!)
      const cfgWs = await ext.request(
        "session.configure",
        { sessionKey: `run:${wsRun.id}`, features: { tasks: false } },
        "session.configure.result",
      );
      expect(cfgWs).toMatchObject({
        ok: true,
        runId: wsRun.id,
        features: { tasks: false, loop: true, telemetry: true },
      });

      // Refuses shell, orchestrator, host-auth (with a message of its own), untracked agent terminal, and malformed/empty/prototype payloads
      expect(await ext.request("session.configure", { sessionKey: "hc:t6", features: { loop: false } }, "session.configure.result")).toMatchObject({
        ok: false,
        code: "NOT_CONFIGURABLE",
        error: "Plain shell terminals can't be configured with Harness features.",
      });
      expect(await ext.request("session.configure", { sessionKey: "hc:t7", features: { loop: false } }, "session.configure.result")).toMatchObject({
        ok: false,
        code: "NOT_CONFIGURABLE",
        error: "Orchestrator terminals don't use per-session Harness features.",
      });
      expect(await ext.request("session.configure", { sessionKey: "hc:t9", features: { loop: false } }, "session.configure.result")).toMatchObject({
        ok: false,
        code: "NOT_CONFIGURABLE",
        error: "Host login terminals don't use per-session Harness features.",
      });
      expect(await ext.request("session.configure", { sessionKey: "hc:t8", features: { loop: false } }, "session.configure.result")).toMatchObject({
        ok: false,
        code: "RUN_NOT_FOUND",
      });
      for (const bad of [{}, [], null, { unknown: true }, { tasks: "on" }, JSON.parse('{"__proto__":true}'), { constructor: false }]) {
        expect(
          await ext.request("session.configure", { sessionKey: `run:${adopted.runId}`, features: bad }, "session.configure.result"),
        ).toMatchObject({ ok: false, code: "USAGE" });
      }
      expect(typed()).toEqual([]);

      // Credential revocation: rotate token, send raw session.configure frame -> gets code: "REVOKED" + WS close 1008!
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ext.ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      // Disconnect fs.watch race by testing a fresh socket that immediately sends after disk rotation
      const ext2 = new ExtSocket(server!.port);
      const closed2 = new Promise<{ code: number; reason: string }>((resolve) => {
        ext2.ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      await ext2.hello(token);
      rotateChromeToken();
      ext2.ws.send(JSON.stringify({ type: "session.configure", requestId: "rev-1", sessionKey: `run:${adopted.runId}`, features: { loop: false } }));
      const closeEv = await closed2;
      expect(closeEv.code).toBe(1008);
      // Either the per-frame revocation check answered with session.configure.result { code: "REVOKED" } OR fs.watch pushed error { code: "REVOKED" } before frame arrived.
      const revokedMsg = ext2.messages.find(
        (m) => (m.type === "session.configure.result" && m.requestId === "rev-1" && m.code === "REVOKED") || (m.type === "error" && m.code === "REVOKED"),
      );
      expect(revokedMsg).toBeDefined();
      await closed; // ext also closed cleanly on rotation
      ext2.close();
    } finally {
      ext.close();
    }
  });

  test("Choke Point #2 (/chrome/rpc): browser_threads, browser_thread_get, browser_thread_create, and browser_reply refuse with HARNESS_FEATURE_DISABLED when caller tasks: false", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "RPC gate target" },
        "session.adopt_draft.result",
      );
      const runId = adopted.runId as number;

      // Baseline (tasks=true): create note thread & list/get/reply all succeed
      const created = await rpc("browser_thread_create", { runId }, { body: "Initial note", ticketSlug: adopted.ticket.slug });
      expect(created.status).toBe(200);
      expect(created.body.ok).toBe(true);
      const threadId = created.body.thread.id as string;

      expect((await rpc("browser_threads", { runId })).status).toBe(200);
      expect((await rpc("browser_thread_get", { runId }, { thread_id: threadId })).status).toBe(200);
      expect((await rpc("browser_reply", { runId }, { thread_id: threadId, message: "Ack" })).status).toBe(200);

      // Disable tasks on run -> all 4 thread RPCs refuse with 409 + HARNESS_FEATURE_DISABLED across runId, sessionKey, and hcTerminalId callers!
      await ext.request("session.configure", { sessionKey: `run:${runId}`, features: { tasks: false } }, "session.configure.result");

      for (const caller of [{ runId }, { sessionKey: `run:${runId}` }, { hcTerminalId: "t4" }]) {
        const listRes = await rpc("browser_threads", caller);
        expect(listRes.status).toBe(409);
        expect(listRes.body).toMatchObject({ ok: false, error: { code: "HARNESS_FEATURE_DISABLED" } });
      }
      expect((await rpc("browser_thread_get", { runId }, { thread_id: threadId })).body).toMatchObject({
        ok: false,
        error: { code: "HARNESS_FEATURE_DISABLED" },
      });
      expect((await rpc("browser_thread_create", { runId }, { body: "Blocked note" })).body).toMatchObject({
        ok: false,
        error: { code: "HARNESS_FEATURE_DISABLED" },
      });
      expect((await rpc("browser_reply", { runId }, { thread_id: threadId, message: "Blocked reply" })).body).toMatchObject({
        ok: false,
        error: { code: "HARNESS_FEATURE_DISABLED" },
      });
      // Browser_done / browser_link / browser_resolve / thread.reopen also refuse with HARNESS_FEATURE_DISABLED!
      for (const [m, extraArgs] of [
        ["browser_done", { thread_id: threadId }],
        ["thread.done", { thread_id: threadId }],
        ["browser_link", { thread_id: threadId, ticket_slug: adopted.ticket.slug }],
        ["thread.link", { thread_id: threadId, ticket_slug: null }],
        ["browser_resolve", { thread_id: threadId }],
        ["thread.resolve", { thread_id: threadId }],
        ["thread.reopen", { thread_id: threadId }],
      ] as const) {
        const res = await rpc(m, { runId }, { ...extraArgs });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ ok: false, error: { code: "HARNESS_FEATURE_DISABLED" } });
      }
      // threads.ticket_done stays unaffected (human ticket.status -> done)
      expect((await rpc("threads.ticket_done", { runId }, { ticket_slug: adopted.ticket.slug })).status).toBe(200);

      // Non-thread browser tool (browser_tabs) still succeeds while tasks=false, and untracked caller ({}) still reads threads!
      const replyTabs = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.type === "rpc.request" && msg.method === "tabs.list") {
          ext.ws.send(JSON.stringify({ type: "rpc.response", id: msg.id, ok: true, result: { tabs: [] } }));
        }
      };
      ext.ws.addEventListener("message", replyTabs);
      try {
        expect((await rpc("browser_tabs", { runId })).status).toBe(200);
      } finally {
        ext.ws.removeEventListener("message", replyTabs);
      }
      expect((await rpc("browser_threads", {})).status).toBe(200);

      // Re-enable tasks -> all thread RPCs immediately succeed again!
      await ext.request("session.configure", { sessionKey: `run:${runId}`, features: { tasks: true } }, "session.configure.result");
      expect((await rpc("browser_threads", { runId })).status).toBe(200);
      expect((await rpc("browser_thread_get", { runId }, { thread_id: threadId })).status).toBe(200);
      expect((await rpc("browser_reply", { runId }, { thread_id: threadId, message: "Back on" })).status).toBe(200);
      expect((await rpc("browser_link", { runId }, { thread_id: threadId, ticket_slug: adopted.ticket.slug })).status).toBe(200);
      expect((await rpc("browser_done", { runId }, { thread_id: threadId })).status).toBe(200);
      expect((await rpc("browser_resolve", { runId }, { thread_id: threadId })).status).toBe(200);
      expect((await rpc("thread.reopen", { runId }, { thread_id: threadId })).status).toBe(200);
    } finally {
      ext.close();
    }
  });

  test("panel send seams, readThreadsMark CLI live change, tmux subdir/non-string/human actor RPC hardening, and project rename telemetry.updated", async () => {
    const wsTicket = createTicket({ project: "app", title: "Tmux subdir & seams ticket", status: "in_progress" });
    const subDir = join(wsDir, "packages", "web");
    mkdirSync(subDir, { recursive: true });
    registerWorkspace("app", repo, { dir: wsDir, branch: "tmux-ws", index: 1, created_at: "2026-12-01", ticket_id: wsTicket.id });
    const wsUid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(wsDir) as { uid: string }).uid;
    // Live tmux workspace run with tasks: false, sharing wsDir with plain shell t10!
    const tmuxRun = createRun({
      ticket_id: wsTicket.id,
      workspace_uid: wsUid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "tmux",
      terminal_id: "%77",
      trust: "ask",
      started_by: "you",
      features_json: '{"tasks":false}',
    });

    // Folder-only caller from a workspace subdirectory (tmux run + sibling plain shell t10 in wsDir!) MUST refuse!
    const subdirRes = await rpc("browser_threads", { folder: subDir });
    expect(subdirRes.status).toBe(409);
    expect(subdirRes.body).toMatchObject({ ok: false, error: { code: "HARNESS_FEATURE_DISABLED" } });

    // Non-string caller fields NEVER crash with HTTP 500 TypeError (both via HTTP & direct call)!
    const malformedRes = await rpc("browser_threads", { sessionKey: 123, hcTerminalId: {}, folder: [], runId: "nope", actor: 99 });
    expect(malformedRes.status).toBe(200);
    expect(malformedRes.body.ok).toBe(true);
    await expect(web.chrome.requireCallerTasksEnabled({ sessionKey: 123, hcTerminalId: {}, folder: [] })).resolves.toBeUndefined();

    // Explicit human caller (`actor: "you"`, as produced by resolveChromeCaller in a human shell inside wsDir!) passes through!
    const humanCaller = resolveChromeCaller(subDir, {});
    expect(humanCaller.actor).toBe("you");
    expect((await rpc("browser_threads", humanCaller as unknown as Record<string, unknown>)).status).toBe(200);
    // Whereas agent terminal env (tmux pane holding tmuxRun) gets actor: "agent" -> refused!
    const agentTmuxCaller = resolveChromeCaller(subDir, { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%77" });
    expect(agentTmuxCaller.actor).toBe("agent");
    expect((await rpc("browser_threads", agentTmuxCaller as unknown as Record<string, unknown>)).status).toBe(409);
    // And MCP browser_threads (even with empty env!) ALWAYS sends actor: "agent" -> refused!
    const mcpServer = serverFor(subDir, { CUDDY_SERVE_PORT: String(server!.port) });
    const mcpThreads = await tool(mcpServer, "browser_threads", {});
    expect(mcpThreads.isError).toBe(true);
    expect(mcpThreads.result).toMatchObject({ ok: false, error: { code: "HARNESS_FEATURE_DISABLED" } });

    // ReadThreadsMark() changes immediately after CLI `run.configure`!
    const markBefore = web.chrome.readThreadsMark();
    expect(markBefore).not.toBeNull();
    await runVerbCall("run.configure", { run: tmuxRun.id, tasks: "on", loop: "off" }, verbCtx(web.verbs.backends));
    const markAfter = web.chrome.readThreadsMark();
    expect(markAfter).not.toBe(markBefore);
    await runVerbCall("run.configure", { run: tmuxRun.id, loop: "on" }, verbCtx(web.verbs.backends));
    const markDefault = web.chrome.readThreadsMark();
    expect(markDefault).not.toBe(markAfter);

    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // Side Panel send seams (replyToThreadFromPanel, deliverQueuedThread, unblockReplyFromPanel) respect tasks: false!
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Panel send seams" },
        "session.adopt_draft.result",
      );
      const runKey = `run:${adopted.runId}`;
      const slug = adopted.ticket.slug as string;

      // Seed a thread, a queued thread, and a blocked task while tasks=true
      const createdNote = await web.chrome.createNoteThread({ body: "Check header", ticketSlug: slug, sessionId: runKey });
      const threadId = createdNote.thread.id;
      const queuedNote = await web.chrome.createNoteThread({ body: "Queued feedback", ticketSlug: slug, sessionId: runKey });
      getDb()
        .query("UPDATE tasks SET delivery_state = 'queued', queued_prompt = 'Queued thread prompt' WHERE id = ?")
        .run(queuedNote.thread.id);
      const blockedTask = createTask({ ticketSlug: slug, title: "Waiting on API key", source: "agent", sessionId: runKey });
      blockTask(blockedTask.id, "Need staging key");

      // Turn tasks: false
      await ext.request("session.configure", { sessionKey: runKey, features: { tasks: false } }, "session.configure.result");
      const typedBefore = typed().length;

      // 1. replyToThreadFromPanel refuses with zero terminal send & zero reply appended
      const msgCountBefore = web.chrome.getThread(threadId)!.messages.length;
      const replyRes = await web.chrome.replyToThreadFromPanel({ threadId, body: "Please adjust", sessionId: runKey });
      expect(replyRes).toMatchObject({
        status: "error",
        briefPath: null,
        message: "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.",
      });
      expect(web.chrome.getThread(threadId)!.messages).toHaveLength(msgCountBefore);
      expect(typed()).toHaveLength(typedBefore);

      // 2. deliverQueuedThread refuses with zero terminal send & leaves thread queued
      const deliverRes = await web.chrome.deliverQueuedThread(queuedNote.thread.id);
      expect(deliverRes).toMatchObject({
        status: "error",
        message: "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.",
      });
      expect(web.chrome.getThread(queuedNote.thread.id)!.deliveryState).toBe("queued");
      expect(typed()).toHaveLength(typedBefore);

      // 3. unblockReplyFromPanel SAVES human's reply & unblocks task in SQLite, skips terminal send, returns delivery: "no_session"!
      const unblockRes = await web.chrome.unblockReplyFromPanel({
        taskId: blockedTask.id,
        body: "Use staging key from 1Password",
        sessionId: runKey,
      });
      expect(unblockRes.delivery).toBe("no_session");
      expect(unblockRes.message).toContain("Tasks & Pins are off");
      expect(unblockRes.task.blockedReason).toBeNull();
      expect(getTask(blockedTask.id)!.blockedReason).toBeNull();
      expect(getTask(blockedTask.id)!.messages.some((m) => m.body === "Use staging key from 1Password")).toBe(true);
      expect(typed()).toHaveLength(typedBefore);

      // Re-enable tasks: true -> replyToThreadFromPanel and deliverQueuedThread succeed!
      await ext.request("session.configure", { sessionKey: runKey, features: { tasks: true } }, "session.configure.result");
      expect((await web.chrome.replyToThreadFromPanel({ threadId, body: "Now send this", sessionId: runKey })).status).toBe("sent");
      expect((await web.chrome.deliverQueuedThread(queuedNote.thread.id)).status).toBe("sent");

      // EditSettingsProject renaming an excluded project broadcasts telemetry.updated with renamed project!
      await ext.request("insights.config", { enabled: true, excludedProjects: ["app"] }, "insights.config.result");
      await ext.latest(
        "telemetry.updated",
        (m) => Array.isArray(m.telemetry?.excludedProjects) && m.telemetry.excludedProjects.includes("app"),
      );
      const edited = await web.chrome.editSettingsProject({ project: "app", name: "app-renamed" });
      expect(edited.edit.renamed).toBe(true);
      const pushedTelemetry = await ext.latest(
        "telemetry.updated",
        (m) => Array.isArray(m.telemetry?.excludedProjects) && m.telemetry.excludedProjects.includes("app-renamed"),
      );
      expect(pushedTelemetry.telemetry).toEqual({ enabled: true, excludedProjects: ["app-renamed"] });
    } finally {
      ext.close();
    }
  });

  test("lifecycle preservation: adopt with features -> detach -> reattach preserves & merges overrides; promote unlocks loop and broadcasts sessions.updated", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // 1. Adopt t4 with custom features { loop: true, telemetry: false }
      const first = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Carry features", features: { loop: true, telemetry: false } },
        "session.adopt_draft.result",
      );
      expect(first).toMatchObject({ ok: true, features: { tasks: true, loop: true, telemetry: false } });
      expect(getRun(first.runId)!.features_json).toBe('{"loop":true,"telemetry":false}');

      // Detach -> reattach with NO features -> preserves { loop: true, telemetry: false } on the same draft!
      expect(await ext.request("session.detach", { sessionKey: `run:${first.runId}` }, "session.detach.result")).toMatchObject({ ok: true });
      const second = await ext.request("session.adopt_draft", { sessionKey: "hc:t4" }, "session.adopt_draft.result");
      expect(second).toMatchObject({
        ok: true,
        ticket: { slug: first.ticket.slug },
        features: { tasks: true, loop: true, telemetry: false },
      });

      // Detach -> reattach WITH explicit override { telemetry: true } -> override wins, loop: true preserved!
      expect(await ext.request("session.detach", { sessionKey: `run:${second.runId}` }, "session.detach.result")).toMatchObject({ ok: true });
      const third = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", features: { telemetry: true } },
        "session.adopt_draft.result",
      );
      expect(third).toMatchObject({
        ok: true,
        ticket: { slug: first.ticket.slug },
        features: { tasks: true, loop: true, telemetry: true },
      });
      expect(getRun(third.runId)!.features_json).toBe('{"loop":true}');

      // 2. Untouched draft with telemetry: false promoted -> unlocks loop: false -> true while keeping telemetry: false, and broadcasts sessions.updated!
      const draft2 = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t8", title: "Promote unlock", features: { telemetry: false } },
        "session.adopt_draft.result",
      );
      expect(draft2.features).toEqual({ tasks: true, loop: false, telemetry: false });
      expect(getRun(draft2.runId)!.features_json).toBe('{"telemetry":false}');

      const promoted = await ext.request("ticket.promote", { slug: draft2.ticket.slug, project: "app" }, "ticket.promote.result");
      expect(promoted.ok).toBe(true);
      expect(getTicketBySlug(draft2.ticket.slug)!.draft).toBe(false);
      await ext.latest("sessions.updated", (m) =>
        m.sessions.some(
          (s: Record<string, any>) =>
            s.key === `run:${draft2.runId}` &&
            s.features?.tasks === true &&
            s.features?.loop === true &&
            s.features?.telemetry === false,
        ),
      );
      expect(typed()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("briefSession dynamic output & both-off refusal, plus fileFeedback/dispatchSelection/deliverAnnotation refusals when tasks: false, plus terminal.launch features", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Brief & Pins target" },
        "session.adopt_draft.result",
      );
      const runKey = `run:${adopted.runId}`;
      const slug = adopted.ticket.slug as string;

      // Seed a queued annotation while tasks=true so we can test deliverAnnotation refusal after toggling tasks=false
      const queuedAnn = createAnnotation({ ticketSlug: slug, sessionId: runKey, comment: "Queued pin", kind: "note" });
      markAnnotationQueued([queuedAnn.id], "Queued pin prompt");

      // Turn tasks=false, loop=true -> briefSession sends loop-only 1-line brief
      await ext.request("session.configure", { sessionKey: runKey, features: { tasks: false, loop: true } }, "session.configure.result");
      const loopOnlyBrief = await ext.request("session.brief", { sessionKey: runKey }, "session.brief.result");
      expect(loopOnlyBrief).toMatchObject({ ok: true, status: "sent", briefText: formatSessionBrief(slug, { tasks: false, loop: true }) });

      const typedBeforeRefusals = typed().length;
      const promptsBeforeRefusals = sentPrompts().length;
      const annCountBefore = listAnnotations({ ticketSlug: slug, state: "all" }).length;

      // fileFeedback WITH pins refused BEFORE writing files or annotations or typing!
      const pinRefused = await web.chrome.dispatchFeedback({
        id: "fb-tasks-off-pin",
        sessionKey: runKey,
        tabId: null,
        url: "http://localhost:3000/",
        title: "App",
        viewport: { width: 1280, height: 800, dpr: 1 },
        message: "Fix this button",
        pins: [
          {
            id: "pin-1",
            index: 1,
            kind: "element",
            url: "http://localhost:3000/",
            title: "App",
            viewport: { width: 1280, height: 800, dpr: 1 },
            note: "Misaligned",
            elements: [],
            regionRect: { x: 10, y: 10, width: 50, height: 20 },
            createdAt: Date.now(),
          },
        ],
      });
      expect(pinRefused).toMatchObject({
        status: "error",
        briefPath: null,
        message: "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.",
      });
      expect(listAnnotations({ ticketSlug: slug, state: "all" })).toHaveLength(annCountBefore);
      expect(typed()).toHaveLength(typedBeforeRefusals);

      // dispatchSelection refused BEFORE creating thread/files/typing!
      const threadsBefore = web.chrome.listThreads({ status: "all" }).length;
      const selRefused = await web.chrome.dispatchSelection({
        sessionKey: runKey,
        text: "Selected paragraph",
        pageUrl: "http://localhost:3000/docs",
        pageTitle: "Docs",
      });
      expect(selRefused).toMatchObject({
        status: "error",
        briefPath: null,
        message: "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.",
      });
      expect(web.chrome.listThreads({ status: "all" })).toHaveLength(threadsBefore);
      expect(typed()).toHaveLength(typedBeforeRefusals);

      // deliverAnnotation refused with zero terminal send while tasks=false!
      const deliverRefused = await web.chrome.deliverQueuedAnnotation(queuedAnn.id);
      expect(deliverRefused).toMatchObject({
        ok: false,
        status: "error",
        error: "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.",
      });
      expect(getAnnotation(queuedAnn.id)!.deliveryState).toBe("queued");
      expect(typed()).toHaveLength(typedBeforeRefusals);

      // Plain note feedback WITHOUT pins still sends normally when tasks=false!
      const plainNote = await web.chrome.dispatchFeedback({
        id: "fb-tasks-off-note",
        sessionKey: runKey,
        tabId: null,
        url: "http://localhost:3000/",
        title: "App",
        viewport: { width: 1280, height: 800, dpr: 1 },
        message: "Just a quick question",
        pins: [],
      });
      expect(plainNote.status).toBe("sent");
      expect(sentPrompts()).toHaveLength(promptsBeforeRefusals + 1);

      // Turn BOTH tasks=false and loop=false -> briefSession refuses with zero terminal send!
      await ext.request("session.configure", { sessionKey: runKey, features: { tasks: false, loop: false } }, "session.configure.result");
      const typedBeforeBothOff = typed().length;
      const bothOffBrief = await ext.request("session.brief", { sessionKey: runKey }, "session.brief.result");
      expect(bothOffBrief).toMatchObject({
        ok: false,
        status: "error",
        message: "Tasks & Pins and Dev Loop are both off for this session — enable at least one before briefing the agent.",
      });
      expect(typed()).toHaveLength(typedBeforeBothOff);

      // Re-enable tasks -> deliverQueuedAnnotation now succeeds!
      await ext.request("session.configure", { sessionKey: runKey, features: { tasks: true } }, "session.configure.result");
      const deliverOk = await web.chrome.deliverQueuedAnnotation(queuedAnn.id);
      expect(deliverOk).toMatchObject({ ok: true, status: "sent" });
      expect(getAnnotation(queuedAnn.id)!.deliveryState).toBe("sent");

      // terminal.launch with invalid features refuses BEFORE spawning terminal
      const runsBeforeLaunch = standins.calls("hc").filter((c) => c.argv[0] === "run").length;
      const badLaunch = await ext.request(
        "terminal.launch",
        { machine: null, mode: "agent", harness: "claude", cwd: chatDir, enableHarness: true, features: { badKey: true } },
        "terminal.launch.result",
      );
      expect(badLaunch.ok).toBe(false);
      expect(standins.calls("hc").filter((c) => c.argv[0] === "run")).toHaveLength(runsBeforeLaunch);

      // terminal.launch with enableHarness: true + custom features forwards features and exposes them on session summary!
      const launched = await ext.request(
        "terminal.launch",
        {
          machine: null,
          mode: "agent",
          harness: "claude",
          cwd: chatDir,
          name: "Custom feature launch",
          enableHarness: true,
          features: { loop: true, telemetry: false },
        },
        "terminal.launch.result",
      );
      expect(launched).toMatchObject({
        ok: true,
        session: {
          harnessStatus: "adopted",
          features: { tasks: true, loop: true, telemetry: false },
        },
      });
    } finally {
      ext.close();
    }
  });
});
