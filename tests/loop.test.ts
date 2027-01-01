/**
 * A ticket's dev loop (migration 0022, core/loop.ts): the migration,
 * rehearsed on a populated ledger at 0021; the two default loops; the graph
 * checks; every change the fold applies and every one it refuses; the
 * ticket's pull requests as machine evidence; linked task counts; warnings
 * and problems; and writers in other processes racing for one revision.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import {
  activeLoopStepId,
  changeLoop,
  defaultLoopDef,
  findLoopStep,
  nextLoopStep,
  normalizeLoopStepId,
  profileOf,
  pullRequestEvidence,
  readLiveLoops,
  readLoop,
  renderLoop,
  topoOrder,
  validateLoopDag,
  type LoopChange,
} from "../src/core/loop";
import { readAmendOp, readStepId, type LoopNodeDef } from "../src/core/loop-schema";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { rehearse } from "../src/core/rehearse";
import { blockTask, createTask, startTask } from "../src/core/tasks";
import { createTicket, getTicketBySlug, type Ticket } from "../src/core/tickets";
import { CuddyError } from "../src/ui";
import { applyMigrations } from "./db-test-helpers";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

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
  (db.query(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all() as { name: string }[]).map((c) => c.name);

function thrownBy(fn: () => unknown): CuddyError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CuddyError) return err;
    throw err;
  }
  throw new Error("expected a CuddyError");
}

// ── Migration 0022 ──────────────────────────────────────────────────────────

describe("migration 0022: loop_events, tasks.loop_step_id, tickets.deliverable", () => {
  /** A v1 ledger brought to 0021 and used: tickets, tasks and messages in it, as his live one is before this lands. */
  function atV1Plus0021(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "cuddy.db");
    buildV1Database(path);
    applyMigrations(path, 21);
    const db = new Database(path);
    db.run("INSERT INTO tasks (id, ticket_slug, title, source, created_at, updated_at) VALUES ('tsk-a00001', 'cuddy-1', 'one', 'agent', 1, 1)");
    db.run("INSERT INTO tasks (id, ticket_slug, title, kind, created_at, updated_at) VALUES ('tsk-a00002', 'cuddy-1', 'a pin', 'element', 2, 2)");
    db.run("INSERT INTO task_messages (id, task_id, author, body, created_at) VALUES ('tmsg-a1', 'tsk-a00002', 'user', 'off by 2px', 2)");
    db.close();
    return { dir, path };
  }

  test("rehearsed on a copy of a populated ledger at 0021: it applies 0022 (and 0023 and 0024 after it), adds loop_events empty, every check passes and every count stays", () => {
    const { dir, path } = atV1Plus0021();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applied).toEqual([22, 23, 24, 25, 26]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([
      { table: "annotations", before: null, after: 0 },
      { table: "loop_events", before: null, after: 0 },
      { table: "tool_calls", before: null, after: 0 },
    ]);
    expect(report.checks.find((c) => c.name === "row counts unchanged")?.ok).toBe(true);
    expect(report.tables.filter((t) => t.before !== null && t.before !== t.after)).toEqual([]);
    expect(report.tables.find((t) => t.table === "tasks")).toEqual({ table: "tasks", before: 2, after: 2 });
    expect(report.tables.find((t) => t.table === "task_messages")).toEqual({ table: "task_messages", before: 1, after: 1 });
  });

  test("migrated: the new columns are last and NULL on every row there was; loop_events takes rows with data defaulting to {}", () => {
    const { dir, path } = atV1Plus0021();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      const ticketsBefore = (db.query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([22, 23, 24, 25, 26]);
      expect(columnsOf(db, "tasks").at(-1)).toBe("loop_step_id");
      // 0025's draft follows it (draft-tickets-mcp.test.ts holds that migration).
      expect(columnsOf(db, "tickets").slice(-2)).toEqual(["deliverable", "draft"]);
      expect(columnsOf(db, "loop_events")).toEqual(["id", "ticket_slug", "at", "by", "type", "data"]);
      expect(db.query("SELECT COUNT(*) AS n FROM tasks WHERE loop_step_id IS NOT NULL").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM tickets WHERE deliverable IS NOT NULL").get()).toEqual({ n: 0 });
      expect((db.query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n).toBe(ticketsBefore);
      db.run("INSERT INTO loop_events (ticket_slug, at, by, type) VALUES ('cuddy-1', 1, 'agent', 'enter')");
      expect(db.query("SELECT data FROM loop_events").get()).toEqual({ data: "{}" });
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'loop_events' AND name NOT LIKE 'sqlite_%'").all()).toEqual([
        { name: "idx_loop_events_ticket_id" },
      ]);
    } finally {
      db.close();
    }
  });
});

// ── A ledger with tickets ───────────────────────────────────────────────────

let change: Ticket;
let findings: Ticket;
let clock: number;
const now = () => clock;

beforeEach(() => {
  setDbPath(join(tmpDir(), "cuddy.db"));
  clock = 1_000;
  change = createTicket({ project: "app", title: "Aging report importer" });
  findings = createTicket({ project: "app", title: "Why is the importer slow?", deliverable: "findings" });
});

const as = (by: "agent" | "human", changes: LoopChange | LoopChange[], slug = change.slug) => {
  clock += 1_000;
  return changeLoop(slug, by, changes, { now });
};
const stateOf = (slug = change.slug) => Object.fromEntries(readLoop(slug).nodes.map((n) => [n.id, n.state]));
const loopRows = (slug = change.slug) => (getDb().query("SELECT type, by FROM loop_events WHERE ticket_slug = ? ORDER BY id").all(slug) as { type: string; by: string }[]).map((r) => `${r.by}:${r.type}`);

// ── The default loops ───────────────────────────────────────────────────────

describe("the default loops", () => {
  test("a change: read → plan → build → verify (tests) → ship (handoff, pr); a findings ticket: read → investigate → report (handoff, manual)", () => {
    expect(defaultLoopDef("change").map((n) => [n.id, n.label, n.kind, n.after.join(","), n.evidenceKind ?? ""])).toEqual([
      ["read", "Read", "work", "", ""],
      ["plan", "Plan", "work", "read", ""],
      ["build", "Build", "work", "plan", ""],
      ["verify", "Verify", "work", "build", "tests"],
      ["ship", "Ship", "handoff", "verify", "pr"],
    ]);
    expect(defaultLoopDef("findings").map((n) => [n.id, n.label, n.kind, n.after.join(","), n.evidenceKind ?? ""])).toEqual([
      ["read", "Read", "work", "", ""],
      ["investigate", "Investigate", "work", "read", ""],
      ["report", "Report", "handoff", "investigate", "manual"],
    ]);
    for (const profile of ["change", "findings"] as const) expect(validateLoopDag(defaultLoopDef(profile))).toEqual([]);
    expect([profileOf(null), profileOf("change"), profileOf("findings"), profileOf("other")]).toEqual(["change", "change", "findings", "change"]);
  });

  test("a ticket with no events reads as its deliverable's default, nothing started, and writes nothing", () => {
    const loop = readLoop(change.slug);
    expect(loop).toMatchObject({ version: 1, ticketSlug: change.slug, revision: 1, profile: "change", activeStepId: null, warnings: [], problems: [] });
    expect(loop.nodes.every((n) => n.state === "pending" && n.source === "default")).toBe(true);
    expect(nextLoopStep(loop)?.id).toBe("read");
    expect(readLoop(findings.slug).profile).toBe("findings");
    expect(readLoop(findings.slug).nodes.map((n) => n.id)).toEqual(["read", "investigate", "report"]);
    expect(loopRows()).toEqual([]);
  });

  test("the first change records the loop it started from (init), so changing the ticket's deliverable later never redraws a loop under way", () => {
    getDb().run("UPDATE tickets SET deliverable = 'findings' WHERE slug = ?", [change.slug]);
    expect(readLoop(change.slug).profile).toBe("findings");
    getDb().run("UPDATE tickets SET deliverable = NULL WHERE slug = ?", [change.slug]);
    as("agent", { type: "enter", id: "read" });
    expect(loopRows()).toEqual(["agent:init", "agent:enter"]);
    getDb().run("UPDATE tickets SET deliverable = 'findings' WHERE slug = ?", [change.slug]);
    expect(readLoop(change.slug).profile).toBe("change");
    expect(readLoop(change.slug).nodes.map((n) => n.id)).toEqual(["read", "plan", "build", "verify", "ship"]);
    // Said where the loop is read, so nobody follows steps the ticket no longer wants without knowing.
    expect(readLoop(change.slug).warnings).toEqual([
      "This ticket now delivers findings, but its loop was started for a change: amend it (cuddy loop amend) if its steps should change.",
    ]);
    getDb().run("UPDATE tickets SET deliverable = 'change' WHERE slug = ?", [change.slug]);
    expect(readLoop(change.slug).warnings).toEqual([]);
  });

  test("a ticket that isn't one is refused", () => {
    expect(thrownBy(() => readLoop("nope-1")).code).toBe("TICKET_NOT_FOUND");
    expect(thrownBy(() => as("agent", { type: "enter", id: "read" }, "nope-1")).code).toBe("TICKET_NOT_FOUND");
    expect(activeLoopStepId("nope-1")).toBeNull();
  });
});

// ── The graph ───────────────────────────────────────────────────────────────

describe("the graph's checks", () => {
  const node = (id: string, after: string[] = []): LoopNodeDef => ({ id, label: id, kind: "work", after, source: "default" });

  test("topoOrder: each step after what it waits on, ties in definition order; short of the steps in or behind a cycle", () => {
    expect(topoOrder([node("c", ["a", "b"]), node("a"), node("b", ["a"])]).map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(topoOrder([node("a"), node("x"), node("b", ["a"])]).map((n) => n.id)).toEqual(["a", "x", "b"]);
    expect(topoOrder([node("a"), node("b", ["c"]), node("c", ["b"]), node("d", ["c"])]).map((n) => n.id)).toEqual(["a"]);
  });

  test("validateLoopDag names no step, a step twice, a missing or self predecessor, and a cycle", () => {
    expect(validateLoopDag([])).toEqual(["A loop needs at least one step."]);
    expect(validateLoopDag([node("a"), node("a")])).toEqual(["Step `a` is defined twice."]);
    expect(validateLoopDag([node("a", ["a"]), node("b", ["zz"])])).toEqual([
      "Step `a` cannot come after itself.",
      "Step `b` comes after `zz`, which is not a step.",
    ]);
    expect(validateLoopDag([node("a"), node("b", ["c"]), node("c", ["b"])])).toEqual(["Steps `b`, `c` are in or behind a cycle."]);
  });

  test("step ids are slugs, never an object's own key; ops are read strictly", () => {
    expect(readStepId("build")).toEqual({ ok: true, value: "build" });
    for (const bad of ["Build", "a b", "", "x".repeat(49), "__proto__", "constructor", 3]) expect(readStepId(bad).ok).toBe(false);
    expect(readAmendOp({ op: "add_step", step: { id: "migrate", label: " Migrate  data ", after: ["build"] } })).toEqual({
      ok: true,
      value: { op: "add_step", step: { id: "migrate", label: "Migrate data", kind: "work", after: ["build"] } },
    });
    expect(readAmendOp({ op: "add_node", node: {} }).ok).toBe(false);
    expect(readAmendOp({ op: "rename_step", id: "plan", label: "" }).ok).toBe(false);
  });

  test("a step named loosely is found as the loop spells it; one it hasn't is refused, naming its steps", () => {
    expect(normalizeLoopStepId(" Verify ", ["read", "verify"])).toBe("verify");
    expect(normalizeLoopStepId("hand off", ["hand_off"])).toBe("hand_off");
    expect(findLoopStep(change.slug, "BUILD")).toBe("build");
    const e = thrownBy(() => findLoopStep(change.slug, "deploy"));
    expect([e.code, e.message]).toEqual(["LOOP_NO_STEP", `No step "deploy" in ${change.slug}'s loop. Its steps: \`read\`, \`plan\`, \`build\`, \`verify\`, \`ship\`.`]);
  });
});

// ── Changes ─────────────────────────────────────────────────────────────────

describe("moving through the loop", () => {
  test("start: the step is under way, with when and a note; starting it again writes nothing", () => {
    const w = as("agent", { type: "enter", id: "read", note: "the ticket and the importer" });
    expect(w).toMatchObject({ paused: null, wrote: 1 });
    const read = w.loop.nodes[0]!;
    expect([w.loop.activeStepId, read.state, read.enteredAt, read.note]).toEqual(["read", "active", 2_000, "the ticket and the importer"]);
    const again = as("agent", { type: "enter", id: "read" });
    expect(again.wrote).toBe(0);
    expect(loopRows()).toEqual(["agent:init", "agent:enter"]);
  });

  test("starting another step pauses the one under way back to pending, never done", () => {
    as("agent", { type: "enter", id: "read" });
    const w = as("agent", { type: "enter", id: "build" });
    expect(w.paused).toBe("read");
    expect(stateOf()).toMatchObject({ read: "pending", build: "active" });
  });

  test("done with the next step is one write: both, or neither", () => {
    as("agent", { type: "enter", id: "read" });
    const w = as("agent", [{ type: "complete", id: "read" }, { type: "enter", id: "plan" }]);
    expect([w.wrote, w.loop.activeStepId]).toEqual([2, "plan"]);
    expect(stateOf()).toMatchObject({ read: "done", plan: "active" });
    // A refusal in the second leaves the first unwritten too.
    const before = loopRows();
    expect(thrownBy(() => as("agent", [{ type: "complete", id: "plan" }, { type: "enter", id: "nowhere" }])).code).toBe("LOOP_REFUSED");
    expect(loopRows()).toEqual(before);
    expect(stateOf()).toMatchObject({ plan: "active" });
  });

  test("done again writes nothing but a new note; done on a pending step is allowed", () => {
    as("agent", { type: "complete", id: "read" });
    expect(as("agent", { type: "complete", id: "read" }).wrote).toBe(0);
    expect(as("agent", { type: "complete", id: "read", note: "found the CSV reader" }).wrote).toBe(1);
    expect(readLoop(change.slug).nodes[0]).toMatchObject({ state: "done", note: "found the CSV reader" });
  });

  test("the hand-off settles the steps left pending as not needed; going back to work reopens it", () => {
    for (const id of ["read", "plan", "build"]) as("agent", { type: "complete", id });
    as("agent", { type: "complete", id: "ship" });
    expect(stateOf()).toEqual({ read: "done", plan: "done", build: "done", verify: "not-needed", ship: "done" });
    expect(nextLoopStep(readLoop(change.slug))).toBeNull();
    as("agent", { type: "enter", id: "build" });
    expect(stateOf()).toEqual({ read: "done", plan: "done", build: "active", verify: "pending", ship: "pending" });
  });

  test("skip says why and who; skipping twice is refused; require puts it back to pending", () => {
    as("agent", { type: "enter", id: "plan" });
    const w = as("agent", { type: "skip", id: "plan", reason: "a one-line fix" });
    expect(w.loop.activeStepId).toBeNull();
    expect(w.loop.nodes[1]).toMatchObject({ state: "skipped", skipReason: "a one-line fix", skippedBy: "agent" });
    expect(nextLoopStep(w.loop)?.id).toBe("read");
    expect(thrownBy(() => as("agent", { type: "skip", id: "plan", reason: "again" })).message).toBe("`plan` is already skipped: a one-line fix");
    expect(thrownBy(() => as("human", { type: "require", id: "read" })).message).toBe("`read` is pending, not skipped.");
    const back = as("human", { type: "require", id: "plan" });
    expect(back.loop.nodes[1]).toMatchObject({ state: "pending" });
    expect(back.loop.nodes[1]!.skipReason).toBeUndefined();
  });

  test("a skip with no reason, or a step the loop hasn't, is refused and writes nothing", () => {
    expect(thrownBy(() => as("agent", { type: "skip", id: "plan", reason: "  " })).message).toBe("The skip can't be recorded: a skip says why.");
    expect(thrownBy(() => as("agent", { type: "enter", id: "deploy" })).message).toBe(
      "No step `deploy` in this loop. Its steps: `read`, `plan`, `build`, `verify`, `ship`.",
    );
    expect(loopRows()).toEqual([]);
  });
});

describe("revising the graph", () => {
  const addStep = (id: string, after: string[], before?: string[], kind: "work" | "handoff" = "work"): LoopChange => ({
    type: "amend",
    ops: [{ op: "add_step", step: { id, label: id, kind, after }, ...(before ? { before } : {}) }],
    reason: "needs it",
  });

  test("add_step with before splices it in: what came after now waits on it; without, a parallel branch", () => {
    const w = as("agent", addStep("migrate", ["build"], ["verify"]));
    expect(w.loop.revision).toBe(2);
    expect(w.loop.nodes.map((n) => [n.id, n.after.join("+"), n.source])).toEqual([
      ["read", "", "default"],
      ["plan", "read", "default"],
      ["build", "plan", "default"],
      ["migrate", "build", "agent"],
      ["verify", "migrate", "default"],
      ["ship", "verify", "default"],
    ]);
    const branch = as("human", addStep("docs", ["build"]));
    expect(branch.loop.nodes.find((n) => n.id === "docs")).toMatchObject({ after: ["build"], source: "human", kind: "work" });
    expect(branch.loop.nodes.find((n) => n.id === "verify")!.after).toEqual(["migrate"]);
  });

  test("an agent can't add a hand-off, an existing id, or one before a step there isn't; nothing is written", () => {
    expect(thrownBy(() => as("agent", addStep("deploy", ["ship"], undefined, "handoff"))).message).toBe("An agent cannot add a hand-off step (`deploy`): add a work step.");
    expect(thrownBy(() => as("agent", addStep("build", ["read"]))).message).toBe("Step `build` already exists.");
    expect(thrownBy(() => as("agent", addStep("x", ["read"], ["nowhere"]))).message).toBe("No step `nowhere` to put `x` before.");
    expect(thrownBy(() => as("agent", addStep("Bad Id", ["read"]))).message).toContain("A step id is 1 to 48 lower-case letters");
    expect(loopRows()).toEqual([]);
    expect(readLoop(change.slug).revision).toBe(1);
  });

  test("an amend leaving a cycle is refused whole; remove_step keeps the chain; rename and set_deps apply", () => {
    expect(thrownBy(() => as("human", { type: "amend", ops: [{ op: "set_deps", id: "read", after: ["ship"] }], reason: "loop it" })).message).toContain(
      "The amended loop is not valid: Steps `read`, `plan`, `build`, `verify`, `ship` are in or behind a cycle.",
    );
    const w = as("human", {
      type: "amend",
      ops: [
        { op: "remove_step", id: "plan" },
        { op: "rename_step", id: "verify", label: "Prove it" },
      ],
      reason: "no plan needed",
    });
    expect(w.loop.nodes.map((n) => [n.id, n.label, n.after.join("+")])).toEqual([
      ["read", "Read", ""],
      ["build", "Build", "read"],
      ["verify", "Prove it", "build"],
      ["ship", "Ship", "verify"],
    ]);
  });

  test("removing the step under way leaves nothing under way", () => {
    as("agent", { type: "enter", id: "plan" });
    expect(as("human", { type: "amend", ops: [{ op: "remove_step", id: "plan" }], reason: "not needed" }).loop.activeStepId).toBeNull();
  });

  test("an amend against a revision since changed is refused, naming both", () => {
    as("agent", addStep("migrate", ["build"]));
    const e = thrownBy(() => as("human", { type: "amend", expectedRevision: 1, ops: [{ op: "rename_step", id: "plan", label: "Design" }], reason: "rename" }));
    expect(e.message).toStartWith("The loop is at revision 2, not 1: someone changed it since you read it.");
    expect(as("human", { type: "amend", expectedRevision: 2, ops: [{ op: "rename_step", id: "plan", label: "Design" }], reason: "rename" }).loop.revision).toBe(3);
  });

  test("writers in other processes racing to amend the same revision: exactly one wins, the rest are refused, none half-written", async () => {
    const path = join(tmpDir(), "race.db");
    setDbPath(path);
    const ticket = createTicket({ project: "app", title: "Race" });
    resetDbPath();
    const script = join(tmpDir(), "amend.ts");
    const src = resolve(import.meta.dir, "..", "src", "core");
    writeFileSync(
      script,
      `import { setDbPath } from ${JSON.stringify(join(src, "db.ts"))};
import { changeLoop } from ${JSON.stringify(join(src, "loop.ts"))};
setDbPath(process.argv[2]);
const id = "s" + process.argv[3];
try {
  changeLoop(process.argv[4], "agent", { type: "amend", expectedRevision: 1, ops: [{ op: "add_step", step: { id, label: id, kind: "work", after: ["read"] } }], reason: "race" });
  console.log("won");
} catch (err) {
  console.log(err.code ?? String(err));
}
`,
    );
    const runs = Array.from({ length: 6 }, (_, i) =>
      Bun.spawn([process.execPath, script, path, String(i), ticket.slug], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" }),
    );
    const said = await Promise.all(runs.map(async (p) => (await new Response(p.stdout).text()).trim()));
    expect(said.filter((s) => s === "won")).toHaveLength(1);
    expect(said.filter((s) => s !== "won")).toEqual(Array(5).fill("LOOP_REFUSED"));
    setDbPath(path);
    const loop = readLoop(ticket.slug);
    expect(loop.revision).toBe(2);
    expect(loop.nodes.filter((n) => n.source === "agent")).toHaveLength(1);
    expect(getDb().query("SELECT type FROM loop_events ORDER BY id").all()).toEqual([{ type: "init" }, { type: "amend" }]);
  });
});

// ── Evidence and tasks ──────────────────────────────────────────────────────

describe("evidence", () => {
  const pr = (number: number, state: string, opts: { draft?: boolean; ticket?: Ticket } = {}) => {
    getDb().run(
      "INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('app', ?, 'b', 't', ?, ?, ?, ?, ?)",
      [number, state, opts.draft ? 1 : 0, `https://github.com/o/app/pull/${number}`, (opts.ticket ?? change).id, number * 10],
    );
  };

  beforeEach(() => registerProject("app", tmpDir()));

  test("attached evidence shows on its step, with who and when", () => {
    const w = as("human", { type: "evidence", id: "verify", evidence: { kind: "tests", state: "passed", summary: "bun test: 3833 pass" } });
    expect(w.loop.nodes.find((n) => n.id === "verify")!.evidence).toEqual({
      kind: "tests",
      state: "passed",
      summary: "bun test: 3833 pass",
      updatedAt: 2_000,
      source: "human",
    });
  });

  test("the ticket's pull requests are ship's evidence, and outrank anything attached: open or merged passed, all closed failed", () => {
    as("agent", { type: "evidence", id: "ship", evidence: { kind: "pr", state: "failed", summary: "no PR yet" } });
    expect(readLoop(change.slug).nodes.at(-1)!.evidence).toMatchObject({ source: "agent", state: "failed" });
    pr(7, "CLOSED");
    expect(readLoop(change.slug).nodes.at(-1)!.evidence).toEqual({
      kind: "pr",
      state: "failed",
      summary: "PR #7 closed",
      artifact: "https://github.com/o/app/pull/7",
      updatedAt: 70,
      source: "machine",
    });
    pr(12, "OPEN", { draft: true });
    expect(readLoop(change.slug).nodes.at(-1)!.evidence).toEqual({
      kind: "pr",
      state: "passed",
      summary: "PR #12 open, draft; PR #7 closed",
      artifact: "https://github.com/o/app/pull/12",
      updatedAt: 120,
      source: "machine",
    });
    // Another ticket's pull request is not this one's.
    expect(readLoop(findings.slug).nodes.some((n) => n.evidence)).toBe(false);
    expect(pullRequestEvidence([])).toBeUndefined();
    expect(pullRequestEvidence([{ number: 3, state: "MERGED", is_draft: 0, url: "u", last_synced_at: 5 }])?.state).toBe("passed");
  });

  test("warnings: a step done though its evidence failed, and failing evidence behind the step under way", () => {
    as("human", { type: "evidence", id: "verify", evidence: { kind: "tests", state: "failed", summary: "2 fail" } });
    as("agent", { type: "enter", id: "ship" });
    expect(readLoop(change.slug).warnings).toEqual(["Verify (`verify`)'s tests evidence failed (2 fail) while Ship (`ship`) is under way."]);
    as("agent", { type: "complete", id: "verify" });
    expect(readLoop(change.slug).warnings).toEqual(["Verify (`verify`) is marked done, but its tests evidence failed (2 fail)."]);
  });
});

describe("linked tasks", () => {
  test("each step counts the tasks of its ticket that name it: total, open, in progress, blocked, done", () => {
    const opts = { now };
    const a = createTask({ ticketSlug: change.slug, title: "a", source: "agent", loopStepId: "build" }, opts);
    const b = createTask({ ticketSlug: change.slug, title: "b", source: "agent", loopStepId: "build" }, opts);
    createTask({ ticketSlug: change.slug, title: "c", source: "agent", loopStepId: "build" }, opts);
    createTask({ ticketSlug: change.slug, title: "none", source: "agent" }, opts);
    createTask({ ticketSlug: findings.slug, title: "other ticket", source: "agent", loopStepId: "build" }, opts);
    startTask(a.id, {}, opts);
    blockTask(a.id, "waits on the schema", opts);
    getDb().run("UPDATE tasks SET status = 'done' WHERE id = ?", [b.id]);
    const build = readLoop(change.slug).nodes.find((n) => n.id === "build")!;
    expect(build.taskCounts).toEqual({ total: 3, open: 2, inProgress: 1, blocked: 1, done: 1 });
    expect(readLoop(change.slug).nodes.find((n) => n.id === "read")!.taskCounts).toEqual({ total: 0, open: 0, inProgress: 0, blocked: 0, done: 0 });
  });

  test("a start's step-if-none is judged on the row the write reads: a step another writer set meanwhile is never overwritten", () => {
    const opts = { now };
    const t = createTask({ ticketSlug: change.slug, title: "t", source: "agent" }, opts);
    // As \`task start\` read it: on no step, so it would go on the step under way. Then another writer puts it on verify.
    getDb().run("UPDATE tasks SET loop_step_id = 'verify' WHERE id = ?", [t.id]);
    expect(startTask(t.id, { loopStepIfNone: "build" }, opts).loopStepId).toBe("verify");
    expect(startTask(t.id, { loopStepId: null }, opts).loopStepId).toBeNull();
    expect(startTask(t.id, { loopStepIfNone: "build" }, opts).loopStepId).toBe("build");
    expect(startTask(t.id, { loopStepId: "read", loopStepIfNone: "build" }, opts).loopStepId).toBe("read");
  });
});

// ── Problems, live loops, words ─────────────────────────────────────────────

describe("reading what it can", () => {
  test("an event that can't be read or applied is a problem, and the rest still applies", () => {
    as("agent", { type: "enter", id: "read" });
    getDb().run("INSERT INTO loop_events (ticket_slug, at, by, type, data) VALUES (?, 1, 'agent', 'enter', 'not json')", [change.slug]);
    getDb().run("INSERT INTO loop_events (ticket_slug, at, by, type, data) VALUES (?, 1, 'robot', 'enter', '{}')", [change.slug]);
    getDb().run(`INSERT INTO loop_events (ticket_slug, at, by, type, data) VALUES (?, 1, 'agent', 'enter', '{"id":"deploy"}')`, [change.slug]);
    as("agent", { type: "complete", id: "read" });
    const loop = readLoop(change.slug);
    expect(loop.nodes[0]!.state).toBe("done");
    expect(loop.problems).toHaveLength(3);
    expect(loop.problems[0]).toMatch(/^Loop event \d+ \(enter\) can't be read: its data isn't JSON\.$/);
    expect(loop.problems[1]).toMatch(/who made it is agent or human, not "robot"/);
    expect(loop.problems[2]).toBe("Its event 3 (enter `deploy`) was not applied: No step `deploy` in this loop. Its steps: `read`, `plan`, `build`, `verify`, `ship`.");
  });

  test("the live loops are those of tickets with a live workspace, by slug", () => {
    registerProject("app", tmpDir());
    registerWorkspace("app", tmpDir(), { dir: join(tmpDir(), "ws"), branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: change.id });
    as("agent", { type: "enter", id: "plan" });
    const live = readLiveLoops();
    expect(Object.keys(live)).toEqual([change.slug]);
    expect(live[change.slug]!.activeStepId).toBe("plan");
    expect(getTicketBySlug(findings.slug)?.deliverable).toBe("findings");
  });

  test("renderLoop: where it stands, a line per step with its state, evidence and tasks, then warnings", () => {
    as("agent", [{ type: "complete", id: "read" }, { type: "enter", id: "plan", note: "two passes" }]);
    as("agent", { type: "skip", id: "verify", reason: "no tests here" });
    createTask({ ticketSlug: change.slug, title: "t", source: "agent", loopStepId: "plan" });
    expect(renderLoop(readLoop(change.slug))).toEqual([
      `${change.slug}'s loop (change). Under way: \`plan\`. (revision 1)`,
      "",
      "- ✓ `read` Read · done",
      "- ▶ `plan` Plan · active · 1 task, 1 open · note: two passes",
      "- ○ `build` Build · pending",
      "- ↷ `verify` Verify · skipped · skipped by agent: no tests here",
      "- ○ `ship` Ship · pending",
    ]);
  });
});
