/**
 * Annotations (migration 0023, core/annotations.ts): a pin he drops on a
 * workspace's tab waits for its agent to triage it instead of
 * becoming a task on drop. Covers the migration's rehearsal, the triage
 * lifecycle and its refusals, the promotion of a task that carries his
 * annotation, the capture pruner, the Chrome bridge's filing, failed-send
 * queueing and Send now, the Side Panel's annotation.triage over the socket
 * and its pins, and the verbs through the command line and the agent tools.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { activeThreadsForPage } from "../extension/src/thread-format";
import { annotationTargetLabel, attachableTasks, pendingTriageFor } from "../extension/src/pending-triage";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import type { Terminal } from "../src/core/agents/terminal";
import {
  annotationCaptureDirs,
  attachAnnotationToTask,
  createAnnotation,
  createAnnotations,
  createTaskForAnnotation,
  deleteAnnotation,
  dismissAnnotation,
  getAnnotation,
  listAnnotations,
  markAnnotationDelivered,
  markAnnotationQueued,
  type CreateAnnotationInput,
} from "../src/core/annotations";
import { DISMISSED_BY_HAND, QUEUED_MESSAGE } from "../src/core/chrome-bridge";
import { feedbackRootDir, pruneTempDirs } from "../src/core/chrome-feedback";
import { pendingAnnotationPins, THREAD_ID_PATTERN, THREAD_MESSAGE_ID_PATTERN, type ChromeAnnotationSummary, type FeedbackBatch } from "../src/core/chrome-protocol";
import { ChromeThreadStore } from "../src/core/chrome-threads";
import { ensureChromeToken } from "../src/core/chrome-token";
import { getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { rehearse } from "../src/core/rehearse";
import { completeTask, createTask, getTask, resolveTask, startTask, updateTask, type Task } from "../src/core/tasks";
import { createTicket, type Ticket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { serverFor } from "../src/mcp/tools";
import { CHROME_ATTACHMENT_PATH } from "../src/server/chrome";
import { webContext, type WebContext } from "../src/web/context";
import { ledgerMark } from "../src/web/live";
import { regionsNow } from "../src/web/routes";
import { CuddyError } from "../src/ui";
import { applyMigrations } from "./db-test-helpers";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { ExtSocket } from "./chrome-socket";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const VALID_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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

function refusal(fn: () => unknown): CuddyError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CuddyError) return err;
    throw err;
  }
  throw new Error("expected a CuddyError");
}

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

// ── Migration 0023 ──────────────────────────────────────────────────────────

describe("migration 0023: annotations", () => {
  /** A v1 ledger brought to 0022 and used: tickets, tasks, messages and loop events in it, as his live one is before this lands. */
  function atV1Plus0022(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "cuddy.db");
    buildV1Database(path);
    applyMigrations(path, 22);
    const db = new Database(path);
    db.run("INSERT INTO tasks (id, ticket_slug, title, source, created_at, updated_at) VALUES ('tsk-a00001', 'cuddy-1', 'one', 'agent', 1, 1)");
    db.run("INSERT INTO tasks (id, ticket_slug, title, kind, created_at, updated_at) VALUES ('tsk-a00002', 'cuddy-1', 'a pin', 'element', 2, 2)");
    db.run("INSERT INTO task_messages (id, task_id, author, body, created_at) VALUES ('tmsg-a1', 'tsk-a00002', 'user', 'off by 2px', 2)");
    db.run("INSERT INTO loop_events (ticket_slug, at, by, type) VALUES ('cuddy-1', 3, 'agent', 'init')");
    db.close();
    return { dir, path };
  }

  test("rehearsed on a copy of a populated ledger at 0022: it applies 0023 (and 0024 and 0025 after it), adds annotations empty, and every table there was keeps its count", () => {
    const { dir, path } = atV1Plus0022();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applied).toEqual([23, 24, 25, 26]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([
      { table: "annotations", before: null, after: 0 },
      { table: "tool_calls", before: null, after: 0 },
    ]);
    expect(report.checks.find((c) => c.name === "row counts unchanged")?.ok).toBe(true);
    // Zero row-count changes on every table that existed before.
    expect(report.tables.filter((t) => t.before !== null && t.before !== t.after)).toEqual([]);
    expect(report.tables.find((t) => t.table === "tasks")).toEqual({ table: "tasks", before: 2, after: 2 });
    expect(report.tables.find((t) => t.table === "task_messages")).toEqual({ table: "task_messages", before: 1, after: 1 });
    expect(report.tables.find((t) => t.table === "loop_events")).toEqual({ table: "loop_events", before: 1, after: 1 });
  });

  test("migrated: its columns and defaults, no CHECK on its states, its three indexes, and no task row touched", () => {
    const { dir, path } = atV1Plus0022();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      const tasksBefore = db.query("SELECT * FROM tasks ORDER BY id").all();
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([23, 24, 25, 26]);
      expect(columnsOf(db, "annotations")).toEqual([
        "id", "ticket_slug", "task_id", "triage_state", "dismiss_reason", "triaged_by", "kind", "session_id", "page_url", "page_key",
        "page_title", "selector", "target_text", "anchor_json", "comment", "attachments_json", "brief_path", "delivery_state",
        "queued_prompt", "created_at", "updated_at",
      ]);
      db.run("INSERT INTO annotations (id, created_at, updated_at) VALUES ('ann-00000001', 1, 1)");
      expect(db.query("SELECT triage_state, kind, page_title, comment, delivery_state, task_id FROM annotations").get()).toEqual({
        triage_state: "pending",
        kind: "element",
        page_title: "",
        comment: "",
        delivery_state: "sent",
        task_id: null,
      });
      // States are cuddy's to check (0019's rule): a later cuddy can add one without rebuilding the table.
      db.run("UPDATE annotations SET triage_state = 'snoozed'");
      const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'annotations' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((i) => i.name);
      expect(indexes).toEqual(["idx_annotations_page_key", "idx_annotations_task_id", "idx_annotations_ticket_state"]);
      expect(db.query("SELECT * FROM tasks ORDER BY id").all()).toEqual(tasksBefore);
    } finally {
      db.close();
    }
  });
});

// ── The store: triage, once ─────────────────────────────────────────────────

describe("triage: pending, then attached or dismissed, once", () => {
  let ticket: Ticket;
  let other: Ticket;
  const PIN: CreateAnnotationInput = {
    comment: "The save button is off by 2px",
    kind: "element",
    sessionId: "hc:t4",
    pageUrl: "http://localhost:30401/plan",
    pageKey: "http://localhost:30401/plan",
    pageTitle: "Planner",
    selector: "button.save",
    targetText: "Save",
    anchor: { selector: "button.save", tag: "button", textSnippet: "Save", docX: 10, docY: 20, rect: { x: 10, y: 20, width: 80, height: 24 }, viewport: { width: 1280, height: 800, dpr: 1 } },
    attachments: [
      { kind: "crop", relPath: "2026-12-15T00-00-00-000Z-aaaaaa/pin-1.png" },
      { kind: "viewport", relPath: "2026-12-15T00-00-00-000Z-aaaaaa/viewport-annotated.png" },
    ],
    briefPath: "/nowhere/feedback.md",
  };

  beforeEach(() => {
    setDbPath(join(tmpDir(), "cuddy.db"));
    ticket = createTicket({ project: "app", title: "Weekly planner" });
    other = createTicket({ project: "app", title: "Other" });
  });

  test("created pending with a fresh ann- id; listed pending by default, oldest first, a ticket's or every one's; deleted", () => {
    let t = 1_000;
    const now = () => ++t;
    const [a, b] = createAnnotations([{ ...PIN, ticketSlug: ticket.slug }, { ...PIN, ticketSlug: other.slug, comment: "Elsewhere" }], { now });
    expect(a!.id).toMatch(/^ann-[0-9a-f]{8}$/);
    expect(a).toMatchObject({ ticketSlug: ticket.slug, taskId: null, triageState: "pending", triagedBy: null, deliveryState: "sent", queuedPrompt: null, comment: PIN.comment, attachments: PIN.attachments });
    expect(listAnnotations().map((x) => x.id)).toEqual([a!.id, b!.id]);
    expect(listAnnotations({ ticketSlug: ticket.slug }).map((x) => x.id)).toEqual([a!.id]);
    dismissAnnotation(b!.id, "not a change");
    expect(listAnnotations().map((x) => x.id)).toEqual([a!.id]);
    expect(listAnnotations({ state: "dismissed" }).map((x) => x.id)).toEqual([b!.id]);
    expect(listAnnotations({ state: "all" })).toHaveLength(2);
    expect(refusal(() => createAnnotation({ ...PIN, kind: "task" as never })).code).toBe("INVALID_ANNOTATION");
    expect(deleteAnnotation(a!.id)).toBe(true);
    expect(deleteAnnotation(a!.id)).toBe(false);
  });

  test("pending → attached: in one write its comment and screenshots become the developer's message on the task; attached again or dismissed after is refused, naming what happened", () => {
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const task = createTask({ ticketSlug: ticket.slug, title: "Fix the toolbar" });
    const { annotation, task: after } = attachAnnotationToTask(a.id, task.id, "agent");
    expect(annotation).toMatchObject({ triageState: "attached", taskId: task.id, triagedBy: "agent", deliveryState: "sent" });
    expect(after.messages).toEqual([
      expect.objectContaining({ author: "user", body: PIN.comment, authorLabel: `via annotation ${a.id}`, attachments: PIN.attachments }),
    ]);
    const again = refusal(() => attachAnnotationToTask(a.id, task.id));
    expect([again.code, again.message]).toEqual(["ANNOTATION_TRIAGED", `Annotation ${a.id} is already attached to task ${task.id}: only a pending annotation can be attached or dismissed.`]);
    expect(refusal(() => dismissAnnotation(a.id, "late")).code).toBe("ANNOTATION_TRIAGED");
    expect(refusal(() => attachAnnotationToTask("ann-00000000", task.id)).code).toBe("ANNOTATION_NOT_FOUND");
    // A task that isn't refuses, and leaves the annotation as it was.
    const b = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    expect(refusal(() => attachAnnotationToTask(b.id, "tsk-000000")).code).toBe("TASK_NOT_FOUND");
    expect(getAnnotation(b.id)).toMatchObject({ triageState: "pending", taskId: null });
  });

  test("attach refuses a task of another ticket, naming both, and writes nothing", () => {
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const theirs = createTask({ ticketSlug: other.slug, title: "Theirs" });
    const err = refusal(() => attachAnnotationToTask(a.id, theirs.id));
    expect(err.code).toBe("ANNOTATION_TICKET_MISMATCH");
    expect(err.message).toContain(ticket.slug);
    expect(err.message).toContain(other.slug);
    expect(getAnnotation(a.id)!.triageState).toBe("pending");
    expect(getTask(theirs.id)!.messages).toEqual([]);
  });

  test("pending → a task of its own (task add --annotation): his, under its ticket, with its pin, his comment first and the adder's words after", () => {
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const { annotation, task } = createTaskForAnnotation(a.id, { title: "Align the save button", body: "Looks like a flex gap.", by: "agent" });
    expect(annotation).toMatchObject({ triageState: "attached", taskId: task.id, triagedBy: "agent" });
    expect(task).toMatchObject({
      ticketSlug: ticket.slug,
      title: "Align the save button",
      source: "human",
      kind: "element",
      status: "todo",
      pageUrl: PIN.pageUrl,
      selector: "button.save",
      sessionId: "hc:t4",
      anchor: expect.objectContaining({ selector: "button.save", docX: 10 }),
    });
    expect(task.messages.map((m) => [m.author, m.body])).toEqual([
      ["user", PIN.comment],
      ["agent", "Looks like a flex gap."],
    ]);
    // Untitled, it takes his comment; and it refuses once triaged.
    const b = createAnnotation({ ...PIN, ticketSlug: ticket.slug, comment: "Header wraps on mobile" });
    expect(createTaskForAnnotation(b.id).task.title).toBe("Header wraps on mobile");
    expect(refusal(() => createTaskForAnnotation(b.id)).code).toBe("ANNOTATION_TRIAGED");
    // A ticket named that isn't the annotation's is refused, and no task is left behind.
    const c = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const before = getDb().query("SELECT COUNT(*) AS n FROM tasks").get();
    expect(refusal(() => createTaskForAnnotation(c.id, { ticketSlug: other.slug })).code).toBe("ANNOTATION_TICKET_MISMATCH");
    expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual(before);
  });

  test("pending → dismissed, saying why; a reason is required; dismissed again is refused naming the reason", () => {
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    expect(refusal(() => dismissAnnotation(a.id, "  ")).code).toBe("INVALID_ANNOTATION");
    expect(dismissAnnotation(a.id, "a duplicate of ann-1", "agent")).toMatchObject({ triageState: "dismissed", dismissReason: "a duplicate of ann-1", triagedBy: "agent", taskId: null });
    const err = refusal(() => dismissAnnotation(a.id, "again"));
    expect(err.message).toBe(`Annotation ${a.id} is already dismissed ("a duplicate of ann-1"): only a pending annotation can be attached or dismissed.`);
    expect(refusal(() => attachAnnotationToTask(a.id, createTask({ ticketSlug: ticket.slug, title: "x" }).id)).code).toBe("ANNOTATION_TRIAGED");
  });

  test("an agent's task that takes his annotation becomes his: listed with his, given the pin it lacked, and the agent finishing it puts it in review", () => {
    const step = createTask({ ticketSlug: ticket.slug, title: "Polish the toolbar", source: "agent" });
    const mine = createTask({ ticketSlug: ticket.slug, title: "Mine" });
    startTask(step.id);
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const { task } = attachAnnotationToTask(a.id, step.id, "agent");
    expect(task).toMatchObject({ source: "human", kind: "element", pageUrl: PIN.pageUrl, pageKey: PIN.pageKey, pageTitle: "Planner", selector: "button.save", targetText: "Save", status: "doing" });
    expect(task.anchor).toEqual(PIN.anchor!);
    // His first, now: it sorts among his tasks.
    expect(getTask(step.id)!.source).toBe("human");
    expect(completeTask(step.id, { actor: "agent", note: "Fixed the gap." }).status).toBe("review");
    // He closes it.
    expect(completeTask(step.id, { actor: "user" }).status).toBe("done");
    expect(mine.source).toBe("human");
  });

  test("a task with a pin of its own keeps it; a finished one is open again; a plain task carrying a page-less note still goes to review", () => {
    const pinned = createTask({ ticketSlug: ticket.slug, title: "His pin", kind: "region" });
    const finished = createTask({ ticketSlug: ticket.slug, title: "Done once" });
    resolveTask(finished.id);
    const keeps = attachAnnotationToTask(createAnnotation({ ...PIN, ticketSlug: ticket.slug }).id, pinned.id).task;
    expect(keeps).toMatchObject({ kind: "region", pageUrl: null, selector: null });
    const reopened = attachAnnotationToTask(createAnnotation({ ...PIN, ticketSlug: ticket.slug }).id, finished.id).task;
    expect(reopened).toMatchObject({ status: "todo", resolvedAt: null, kind: "element" });

    const plain = createTask({ ticketSlug: ticket.slug, title: "Plain", source: "agent" });
    const note = createAnnotation({ ticketSlug: ticket.slug, kind: "note", comment: "Also check the empty state" });
    expect(attachAnnotationToTask(note.id, plain.id).task).toMatchObject({ kind: "task", source: "human", pageUrl: null });
    expect(completeTask(plain.id, { actor: "agent" }).status).toBe("review");
    // A plain task of his carrying none is done, as before.
    expect(completeTask(createTask({ ticketSlug: ticket.slug, title: "Bare" }).id, { actor: "agent" }).status).toBe("done");
  });

  test("updateTask rewords it or moves its step (null: none), its status, pin and conversation as they were; nothing to change, or a blank title, is refused", () => {
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug });
    const { task } = createTaskForAnnotation(a.id);
    startTask(task.id);
    const before = getTask(task.id)!;
    const renamed = updateTask(task.id, { title: "  Align save  ", loopStepId: "build" });
    expect(renamed).toMatchObject({ title: "Align save", loopStepId: "build", status: "doing", kind: "element", selector: "button.save" });
    expect(renamed.messages).toEqual(before.messages);
    expect(updateTask(task.id, { loopStepId: null })).toMatchObject({ title: "Align save", loopStepId: null });
    expect(refusal(() => updateTask(task.id, {})).code).toBe("USAGE");
    expect(refusal(() => updateTask(task.id, { title: " " })).code).toBe("INVALID_TASK");
    expect(refusal(() => updateTask("tsk-000000", { title: "x" })).code).toBe("TASK_NOT_FOUND");
  });

  test("queued: one Send's prompt kept on each of its annotations still pending; delivered once; triaging one drops its wait", () => {
    const [a, b, c] = createAnnotations([1, 2, 3].map(() => ({ ...PIN, ticketSlug: ticket.slug })));
    // One triaged while its Send was trying has nothing left to deliver: passed by, the rest queued.
    dismissAnnotation(c!.id, "no");
    expect(markAnnotationQueued([a!.id, b!.id, c!.id], "UI feedback: triage ann-…").map((x) => x.id)).toEqual([a!.id, b!.id]);
    expect(getAnnotation(a!.id)).toMatchObject({ deliveryState: "queued", queuedPrompt: "UI feedback: triage ann-…" });
    expect(getAnnotation(c!.id)).toMatchObject({ deliveryState: "sent", queuedPrompt: null });
    // An id no annotation has is refused, queueing none.
    expect(refusal(() => markAnnotationQueued([a!.id, "ann-00000000"], "p2")).code).toBe("ANNOTATION_NOT_FOUND");
    expect(getAnnotation(a!.id)!.queuedPrompt).toBe("UI feedback: triage ann-…");
    // Triaging a queued one drops its own wait, not its batch's.
    attachAnnotationToTask(b!.id, createTask({ ticketSlug: ticket.slug, title: "t" }).id);
    expect(getAnnotation(b!.id)).toMatchObject({ deliveryState: "sent", queuedPrompt: null });
    expect(markAnnotationDelivered("UI feedback: triage ann-…")).toEqual([a!.id]);
    expect(getAnnotation(a!.id)).toMatchObject({ deliveryState: "sent", queuedPrompt: null, triageState: "pending" });
    expect(markAnnotationDelivered("UI feedback: triage ann-…")).toEqual([]);
  });

  test("ledgerMark moves when an annotation is dropped or triaged, so the dashboard redraws", () => {
    const first = ledgerMark();
    const a = createAnnotation({ ...PIN, ticketSlug: ticket.slug }, { now: () => 5_000 });
    const dropped = ledgerMark();
    expect(dropped).not.toBe(first);
    dismissAnnotation(a.id, "no", "human", { now: () => 6_000 });
    expect(ledgerMark()).not.toBe(dropped);
  });
});

// ── The capture pruner ──────────────────────────────────────────────────────

describe("capture pruning never takes what a pending or queued annotation names", () => {
  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env.CUDDY_HOME;
    const home = tmpDir();
    process.env.CUDDY_HOME = home;
    setDbPath(join(home, ".cuddy", "cuddy.db"));
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
  });

  test("a pending one's screenshots and a queued one's brief stay; an attached one's stay with its open task; a dismissed one's and any unreferenced folder go", () => {
    const root = feedbackRootDir();
    const dirs = ["1-pending-shots", "2-queued-brief", "3-attached", "4-dismissed", "5-unreferenced"];
    for (const d of dirs) {
      mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, d, "pin-1.png"), "png");
      writeFileSync(join(root, d, "feedback.md"), "# brief");
    }
    const ticket = createTicket({ project: "app", title: "T" });
    const shots = (d: string) => [{ kind: "crop" as const, relPath: `${d}/pin-1.png` }];
    createAnnotation({ ticketSlug: ticket.slug, comment: "pending", attachments: shots("1-pending-shots") });
    const queued = createAnnotation({ ticketSlug: ticket.slug, comment: "queued", briefPath: join(root, "2-queued-brief", "feedback.md") });
    markAnnotationQueued([queued.id], "prompt");
    const attached = createAnnotation({ ticketSlug: ticket.slug, comment: "attached", attachments: shots("3-attached") });
    attachAnnotationToTask(attached.id, createTask({ ticketSlug: ticket.slug, title: "open" }).id);
    const dismissed = createAnnotation({ ticketSlug: ticket.slug, comment: "dismissed", attachments: shots("4-dismissed") });
    dismissAnnotation(dismissed.id, "no");

    expect([...annotationCaptureDirs()].sort()).toEqual(["1-pending-shots", "2-queued-brief"]);
    const keep = new ChromeThreadStore().activeAttachmentDirs();
    // Keep none of the rest: the worst case for what is referenced.
    pruneTempDirs(root, 0, keep);
    expect(dirs.map((d) => [d, existsSync(join(root, d))])).toEqual([
      ["1-pending-shots", true],
      ["2-queued-brief", true],
      ["3-attached", true],
      ["4-dismissed", false],
      ["5-unreferenced", false],
    ]);
  });
});

// ── The Chrome bridge ───────────────────────────────────────────────────────

const HC_TERMINALS = [
  { address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle" as const, app: "claude-code" } },
  { address: "t3", argv: ["env", "--", "claude"], cwd: "/ws/app/c", status: { state: "blocked" as const, kind: "permission", app: "claude-code", msg: "Approve rm?" } },
];

/** The shared test extension, with annotation.triage as one call. */
class Ext extends ExtSocket {
  triage(body: Record<string, unknown>): Promise<Record<string, any>> {
    return this.request("annotation.triage", body, "annotation.triage.result");
  }
}

describe("the Chrome bridge: pins on a workspace's tab wait for triage", () => {
  const yamlFor = (workspacesDir: string) =>
    `project:\n  name: app\n  workspaces_dir: ${workspacesDir}\n  base_branch: main\n  max_workspaces: 10\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n    addressable: true\n`;
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let ticket: Ticket;
  /** How hc send behaves for this test: as hc does, throwing, or saying the terminal is gone. */
  let sendMode: "real" | "throw" | "gone";

  beforeEach(() => {
    savedHome = process.env.CUDDY_HOME;
    const home = tmpDir();
    process.env.CUDDY_HOME = home;
    setDbPath(join(home, ".cuddy", "cuddy.db"));
    setUserConfigPath(join(home, ".cuddy", "config.yaml"));
    setLogPath(join(home, ".cuddy", "logs"));
    token = ensureChromeToken();
    sendMode = "real";
    const repo = tmpDir();
    writeFileSync(join(repo, "cuddy.yaml"), yamlFor(tmpDir()));
    registerProject("app", repo);
    const wsDir = tmpDir();
    ticket = createTicket({ project: "app", title: "Weekly planner", status: "in_progress" });
    registerWorkspace("app", repo, { dir: wsDir, branch: "feat-planner", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id, slug: "feat-planner", ports: { web: 30401 } });
    standins = makeStandins({
      hc: {
        server: { name: "dev-server", version: "0.1.21", pid: 7777 },
        terminals: [
          ...HC_TERMINALS,
          { address: "t4", argv: ["env", "--", "claude"], cwd: wsDir, status: { state: "idle", app: "claude-code" } },
          { address: "t5", argv: ["env", "--", "agy"], cwd: wsDir, status: { state: "blocked", kind: "question", app: "antigravity", msg: "Which tab should this live on?" } },
          { address: "t6", argv: ["env", "--", "agy"], cwd: wsDir, status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Waiting" } },
        ],
        screens: { t1: "> ready\n", t3: "Allow command? [y/n]\n", t4: "> ready\n", t5: "Finished the changes. Which tab should this live on?\n❯ \n", t6: "All done.\n❯ \n" },
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const flaky: Terminal = {
      ...hc,
      send: (ref, text, opts) => (sendMode === "throw" ? Promise.reject(new Error("hc: connection refused")) : sendMode === "gone" ? Promise.resolve("gone") : hc.send(ref, text, opts)),
    };
    web = webContext({
      backends: { hc: flaky, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    web.stop();
    resetUserConfigPath();
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
  });

  const sends = () => standins.calls("hc").filter((c) => typeof c.sent === "string");
  const batch = (id: string, over: Partial<FeedbackBatch> = {}, url = "http://localhost:30401/plan"): FeedbackBatch => ({
    id,
    sessionKey: "hc:t1",
    tabId: 9,
    url,
    title: "Planner",
    viewport: { width: 1280, height: 800, dpr: 1 },
    message: "",
    pins: [
      {
        id: `pin-${id}`,
        index: 1,
        kind: "element",
        url,
        title: "Planner",
        viewport: { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
        note: "The save button is off by 2px",
        elements: [
          {
            selector: "button.save",
            tag: "button",
            id: null,
            classes: ["save"],
            role: "button",
            ariaLabel: null,
            text: "Save",
            rect: { x: 10, y: 20, width: 80, height: 24 },
            computedStyles: {},
            outerHtml: "<button class=save>Save</button>",
          } as never,
        ],
        regionRect: { x: 10, y: 20, width: 80, height: 24 },
        cropPngBase64: VALID_PNG_BASE64,
        createdAt: Date.now(),
      },
    ],
    viewportPngBase64: VALID_PNG_BASE64,
    ...over,
  });

  test("hc send throws: the annotation is kept, queued with its prompt, the brief beside its row, and he is told why; Send now then delivers it once", async () => {
    sendMode = "throw";
    const res = await web.chrome.dispatchFeedback(batch("b1"));
    expect(res.status).toBe("queued");
    expect(res.message).toContain("hc: connection refused");
    const [id] = res.annotationIds!;
    const a = getAnnotation(id!)!;
    expect(a).toMatchObject({ ticketSlug: ticket.slug, triageState: "pending", deliveryState: "queued", briefPath: res.briefPath, sessionId: "hc:t1", kind: "element", selector: "button.save" });
    expect(a.queuedPrompt).toContain(`pending annotation ${id}`);
    expect(a.queuedPrompt).toContain(res.briefPath!);
    // The brief and both screenshots are on disk, named by the row.
    expect(existsSync(res.briefPath!)).toBe(true);
    expect(readFileSync(res.briefPath!, "utf8")).toContain(`- Annotation ID: ${id}`);
    expect(a.attachments.map((s) => s.kind)).toEqual(["crop", "viewport"]);
    for (const s of a.attachments) expect(existsSync(join(feedbackRootDir(), s.relPath))).toBe(true);
    expect(sends()).toEqual([]);
    // A retry of the same Send files nothing twice.
    expect((await web.chrome.dispatchFeedback(batch("b1"))).annotationIds).toEqual([id!]);
    expect(listAnnotations({ state: "all" })).toHaveLength(1);

    // Send now, still failing: it stays queued, saying why.
    const failed = await web.chrome.triageAnnotation(id!, "deliver");
    expect(failed).toMatchObject({ ok: false, status: "error" });
    expect(failed.error).toContain("hc: connection refused");
    expect(getAnnotation(id!)!.deliveryState).toBe("queued");

    sendMode = "real";
    expect(await web.chrome.triageAnnotation(id!, "deliver")).toMatchObject({ ok: true, status: "sent", annotation: { deliveryState: "sent" } });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.sent).toBe(a.queuedPrompt!);
    // Delivered: a second Send now sends nothing.
    expect(await web.chrome.triageAnnotation(id!, "deliver")).toMatchObject({ ok: true, status: "sent" });
    expect(sends()).toHaveLength(1);
  });

  test("hc says its terminal is gone, or the session waits on a prompt: kept and queued either way, never lost, nothing typed past the prompt", async () => {
    sendMode = "gone";
    const gone = await web.chrome.dispatchFeedback(batch("b1"));
    expect(gone.status).toBe("queued");
    expect(gone.message).toContain("terminal is gone");
    expect(getAnnotation(gone.annotationIds![0]!)!.deliveryState).toBe("queued");

    sendMode = "real";
    const blocked = await web.chrome.dispatchFeedback(batch("b2", { sessionKey: "hc:t3" }));
    expect(blocked).toMatchObject({ status: "queued", message: QUEUED_MESSAGE });
    expect(getAnnotation(blocked.annotationIds![0]!)).toMatchObject({ deliveryState: "queued", sessionId: "hc:t3" });
    expect(await web.chrome.triageAnnotation(blocked.annotationIds![0]!, "deliver")).toMatchObject({ ok: false, status: "blocked" });
    expect(sends()).toEqual([]);
  });

  test("a pending annotation is a pin on its page; once a task carries it, the page draws the task's pin alone; its screenshots are served by its own id", async () => {
    const res = await web.chrome.dispatchFeedback(batch("b1"));
    expect(res.status).toBe("sent");
    const [id] = res.annotationIds!;
    const summaries = web.chrome.listAnnotationSummaries();
    expect(summaries.map((s) => s.id)).toEqual([id!]);
    const pins = pendingAnnotationPins(summaries);
    expect(pins).toEqual([expect.objectContaining({ id, triage: "pending", status: "open", kind: "element", selector: "button.save", pageKey: "http://localhost:30401/plan" })]);
    const page = (threads: ReturnType<typeof pendingAnnotationPins>) => activeThreadsForPage([...threads, ...pendingAnnotationPins(web.chrome.listAnnotationSummaries())], "http://localhost:30401/plan");
    expect(page(web.chrome.listThreads()).map((t) => t.id)).toEqual([id!]);

    // Its screenshots, through the hub's attachment route: by its own id, as its message's.
    const shot = `/chrome/attachments/${id}/${id}/0`;
    expect(CHROME_ATTACHMENT_PATH.test(shot)).toBe(true);
    expect(new RegExp(`^${THREAD_ID_PATTERN}$`).test(id!)).toBe(true);
    expect(new RegExp(`^${THREAD_MESSAGE_ID_PATTERN}$`).test(id!)).toBe(true);
    expect(web.chrome.threadAttachmentFile(id!, id!, 0)?.path).toEndWith("pin-1.png");
    expect(web.chrome.threadAttachmentFile(id!, id!, 1, ticket.slug)?.path).toEndWith("viewport-annotated.png");
    expect(web.chrome.threadAttachmentFile(id!, "tmsg-00000000", 0)).toBeNull();
    expect(web.chrome.threadAttachmentFile(id!, id!, 0, "other-1")).toBeNull();
    expect(web.chrome.threadAttachmentFile(id!, id!, 2)).toBeNull();

    // Not yet a task: an agent's reply to it is refused, saying to triage it first.
    await expect(web.chrome.mcpReplyThread(id!, "On it", {})).rejects.toMatchObject({ code: "ANNOTATION_NOT_ATTACHED" });

    const triaged = await web.chrome.triageAnnotation(id!, "create_task");
    expect(triaged).toMatchObject({ ok: true, annotation: { triageState: "attached" }, task: { source: "human", kind: "element", ticketSlug: ticket.slug } });
    const taskId = triaged.task!.id;
    expect(web.chrome.listAnnotationSummaries()).toEqual([]);
    // One pin on the page: the task's, where the annotation's was.
    const drawn = page(web.chrome.listThreads());
    expect(drawn.map((t) => [t.id, t.triage ?? null])).toEqual([[taskId, null]]);
    expect(drawn[0]!.anchor).toEqual(pins[0]!.anchor);
    // The task's first message is his comment, with the annotation's screenshots.
    expect(drawn[0]!.messages[0]).toMatchObject({ author: "user", body: "The save button is off by 2px", attachments: pins[0]!.messages[0]!.attachments });

    // One reply path: an agent answering the annotation answers its task.
    const replied = await web.chrome.mcpReplyThread(id!, "Fixed the gap.", {});
    expect(replied.thread.id).toBe(taskId);
    expect(replied.thread.messages.at(-1)).toMatchObject({ author: "agent", body: "Fixed the gap." });
  });

  test("a pin anywhere else waits for triage too: on another tab, a public page and the Side Panel on no ticket, one he linked to another ticket under it; none is a task on drop", async () => {
    const elsewhere = await web.chrome.dispatchFeedback(batch("b1", {}, "http://localhost:5173/"));
    const publicPage = await web.chrome.dispatchFeedback(batch("b2", { tabId: 12 }, "https://docs.example.com/api"));
    const sidePanel = await web.chrome.dispatchFeedback(batch("b3", { tabId: null }, "http://127.0.0.1:8558/cuddy-sidepanel/threads"));
    const other = createTicket({ project: "app", title: "Other" });
    const linked = await web.chrome.dispatchFeedback(batch("b4", { ticketSlug: other.slug }));
    for (const r of [elsewhere, publicPage, sidePanel, linked]) {
      expect(r.status).toBe("sent");
      expect(r.threadIds ?? []).toEqual([]);
    }
    const filed = (r: typeof elsewhere) => getAnnotation(r.annotationIds![0]!)!;
    for (const r of [elsewhere, publicPage, sidePanel]) expect(filed(r)).toMatchObject({ ticketSlug: null, sessionId: "hc:t1", triageState: "pending", taskId: null, kind: "element" });
    expect(filed(linked)).toMatchObject({ ticketSlug: other.slug, triageState: "pending", taskId: null });
    expect(filed(sidePanel).pageUrl).toBe("http://127.0.0.1:8558/cuddy-sidepanel/threads");
    expect(web.chrome.listThreads({ includeResolved: true })).toEqual([]);
    // The public page's pending pin draws on that page, as a workspace page's does.
    expect(pendingAnnotationPins(web.chrome.listAnnotationSummaries()).map((p) => p.pageUrl)).toContain("https://docs.example.com/api");
    // A tab agents may not read is never named to them for browser_snapshot.
    expect(readFileSync(publicPage.briefPath!, "utf8")).not.toContain("browser_snapshot");
    expect(sends()).toHaveLength(4);
    // Triaging a null-ticket annotation from a ticket's board creates its task under that ticket.
    const triagedToTicket = await web.chrome.triageAnnotation(publicPage.annotationIds![0]!, "create_task", { ticketSlug: other.slug });
    expect(triagedToTicket).toMatchObject({ ok: true, task: { ticketSlug: other.slug, source: "human", kind: "element" } });
  });

  test("annotation.triage over the socket: create_task, attach and dismiss write cuddy.db and push threads.updated without the triaged one; refusals answer; nothing is typed", async () => {
    const [a, b, c, d] = createAnnotations(
      ["Create a task for me", "Attach me", "Dismiss me", "Dismiss me too"].map((comment) => ({
        ticketSlug: ticket.slug,
        comment,
        pageUrl: "http://localhost:30401/plan",
        pageKey: "http://localhost:30401/plan",
        selector: "h1",
      })),
    );
    const target = createTask({ ticketSlug: ticket.slug, title: "Fix the header", source: "agent" });
    server = startServer(0, "127.0.0.1", () => web);
    const ext = new Ext(server.port);
    try {
      const welcome = await ext.hello(token);
      expect((welcome.annotations as ChromeAnnotationSummary[]).map((x) => x.id)).toEqual([a!.id, b!.id, c!.id, d!.id]);

      const created = await ext.triage({ annotationId: a!.id, action: "create_task", title: "  Write the header copy  " });
      expect(created).toMatchObject({ ok: true, annotation: { id: a!.id, triageState: "attached" }, task: { title: "Write the header copy", source: "human" } });
      const attached = await ext.triage({ annotationId: b!.id, action: "attach", taskId: target.id });
      expect(attached).toMatchObject({ ok: true, task: { id: target.id, source: "human" } });
      expect(await ext.triage({ annotationId: c!.id, action: "dismiss" })).toMatchObject({ ok: true, annotation: { triageState: "dismissed" } });
      expect(getAnnotation(c!.id)).toMatchObject({ dismissReason: DISMISSED_BY_HAND, triagedBy: "human" });
      expect(await ext.triage({ annotationId: d!.id, action: "dismiss", reason: "Already fixed" })).toMatchObject({ ok: true });
      expect(getAnnotation(d!.id)!.dismissReason).toBe("Already fixed");
      const pushed = await ext.latest("threads.updated", (m) => Array.isArray(m.annotations) && m.annotations.length === 0);
      expect((pushed.tasks as { id: string }[]).some((t) => t.id === created.task.id)).toBe(true);

      // Refusals: malformed, already triaged (naming it), no such task.
      expect(await ext.triage({ annotationId: b!.id, action: "attach" })).toMatchObject({ ok: false, error: "annotation.triage attach requires non-empty taskId." });
      expect(await ext.triage({ annotationId: b!.id, action: "snooze" })).toMatchObject({ ok: false });
      expect((await ext.triage({ annotationId: c!.id, action: "create_task" })).error).toContain(`Annotation ${c!.id} is already dismissed`);
      const e = createAnnotation({ ticketSlug: ticket.slug, comment: "e" });
      expect((await ext.triage({ annotationId: e.id, action: "attach", taskId: "tsk-000000" })).error).toContain('No task "tsk-000000"');

      // An annotation written past the bridge (an agent's tool, another process) reaches the panel by the poll.
      const external = createAnnotation({ ticketSlug: ticket.slug, comment: "from elsewhere" });
      await ext.latest("threads.updated", (m) => (m.annotations as { id: string }[]).some((x) => x.id === external.id));

      // Not one keystroke reached a terminal.
      expect(sends()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("Send now over the socket delivers a queued annotation's prompt, his one explicit Send", async () => {
    sendMode = "throw";
    const res = await web.chrome.dispatchFeedback(batch("b1"));
    const [id] = res.annotationIds!;
    sendMode = "real";
    server = startServer(0, "127.0.0.1", () => web);
    const ext = new Ext(server.port);
    try {
      const welcome = await ext.hello(token);
      expect(welcome.annotations).toEqual([expect.objectContaining({ id, deliveryState: "queued" })]);
      // The queued prompt itself never leaves the hub.
      expect("queuedPrompt" in (welcome.annotations as object[])[0]!).toBe(false);
      expect(await ext.triage({ annotationId: id, action: "deliver" })).toMatchObject({ ok: true, status: "sent", annotation: { deliveryState: "sent" } });
      expect(sends()).toHaveLength(1);
    } finally {
      ext.close();
    }
  });

  test("blocked sessions: conversational question sends immediately; visible modal refuses even force; false-positive blocked without visible modal sends on explicit force", async () => {
    const conversational = await web.chrome.dispatchFeedback(batch("b-conv", { sessionKey: "hc:t5" }));
    expect(conversational.status).toBe("sent");
    expect(sends()).toEqual([expect.objectContaining({ to: "t5" })]);

    // Real visible [y/n] modal on t3: ordinary send queues, and even force: true refuses so a comment never approves a dialog.
    const modal = await web.chrome.dispatchFeedback(batch("b-modal", { sessionKey: "hc:t3" }));
    expect(modal.status).toBe("queued");
    const [modalId] = modal.annotationIds!;
    expect(getAnnotation(modalId!)).toMatchObject({ deliveryState: "queued", sessionId: "hc:t3" });
    expect(await web.chrome.triageAnnotation(modalId!, "deliver")).toMatchObject({ ok: false, status: "blocked" });
    expect(await web.chrome.triageAnnotation(modalId!, "deliver", { force: true })).toMatchObject({ ok: false, status: "blocked" });
    expect(sends()).toHaveLength(1);

    // False-positive blocked on t6 (no modal dialog on live screen): ordinary send fails closed to queued, explicit Send anyway (force: true) delivers safely.
    const falsePos = await web.chrome.dispatchFeedback(batch("b-fp", { sessionKey: "hc:t6" }));
    expect(falsePos.status).toBe("queued");
    const [fpId] = falsePos.annotationIds!;
    expect(await web.chrome.triageAnnotation(fpId!, "deliver")).toMatchObject({ ok: false, status: "blocked" });
    expect(await web.chrome.triageAnnotation(fpId!, "deliver", { force: true })).toMatchObject({ ok: true, status: "sent", annotation: { deliveryState: "sent" } });
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toMatchObject({ to: "t6" });
  });
});

// ── The Side Panel's own choices ────────────────────────────────────────────

describe("the Side Panel's Pending triage", () => {
  const summary = (over: Partial<ChromeAnnotationSummary>): ChromeAnnotationSummary => ({
    id: "ann-00000001",
    ticketSlug: "app-1",
    taskId: null,
    triageState: "pending",
    kind: "element",
    sessionId: null,
    pageUrl: "http://localhost:30401/plan?x=1",
    pageKey: "http://localhost:30401/plan",
    pageTitle: "Planner",
    selector: null,
    targetText: null,
    anchor: null,
    comment: "c",
    attachments: [],
    deliveryState: "sent",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });

  test("a ticket's pending ones oldest first, with those on no ticket sent to the picked session; open tasks to attach to, his first; what each is on", () => {
    const list = [
      summary({ id: "ann-2", createdAt: 2 }),
      summary({ id: "ann-1", createdAt: 1 }),
      summary({ id: "ann-3", ticketSlug: "other-1", sessionId: "hc:t1" }),
      summary({ id: "ann-4", triageState: "attached" }),
      // On no ticket: a public page's and the Side Panel's own, to the picked session; another to another session.
      summary({ id: "ann-5", ticketSlug: null, sessionId: "hc:t1", pageUrl: "https://docs.example.com/api", createdAt: 5 }),
      summary({ id: "ann-6", ticketSlug: null, sessionId: "hc:t1", pageUrl: "http://127.0.0.1:8558/cuddy-sidepanel/sea", createdAt: 6 }),
      summary({ id: "ann-7", ticketSlug: null, sessionId: "hc:t9", createdAt: 7 }),
      summary({ id: "ann-8", ticketSlug: null, sessionId: null, createdAt: 8 }),
    ];
    const ids = (scope: { ticketSlug: string | null; sessionKey: string | null }) => pendingTriageFor(list, scope).map((a) => a.id);
    expect(ids({ ticketSlug: "app-1", sessionKey: null })).toEqual(["ann-1", "ann-2"]);
    expect(ids({ ticketSlug: "app-1", sessionKey: "hc:t1" })).toEqual(["ann-1", "ann-2", "ann-5", "ann-6"]);
    // No ticket scoped (All tickets or unscoped session): every pending annotation stays reachable even if its session exited.
    expect(ids({ ticketSlug: null, sessionKey: "hc:t1" })).toEqual(["ann-1", "ann-3", "ann-2", "ann-5", "ann-6", "ann-7", "ann-8"]);
    expect(ids({ ticketSlug: null, sessionKey: null })).toEqual(["ann-1", "ann-3", "ann-2", "ann-5", "ann-6", "ann-7", "ann-8"]);
    const task = (id: string, source: "human" | "agent", status: Task["status"], ticketSlug = "app-1") => ({ id, source, status, ticketSlug }) as never;
    expect(attachableTasks([task("t1", "agent", "todo"), task("t2", "human", "doing"), task("t3", "human", "done"), task("t4", "human", "todo", "other-1")], "app-1").map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(annotationTargetLabel(summary({ selector: "button.save" }))).toBe("button.save");
    expect(annotationTargetLabel(summary({ targetText: "Save" }))).toBe("“Save”");
    expect(annotationTargetLabel(summary({ kind: "region" }))).toBe("A region of the page");
    expect(annotationTargetLabel(summary({}))).toBe("/plan");
  });

  test("the hub's answer to a triage reaches the panel that asked; pages draw pending ones as pins (the Tasks tab's redraw on a triage: chrome-tasks-view.test.ts)", () => {
    const src = (f: string) => readFileSync(resolve(import.meta.dir, "..", "extension", "src", f), "utf8");
    // Every open page hears the answer; panel-port.ts hands it to the ask that sent it (its routing is tested in chrome-extension.test.ts).
    expect(src("sidepanel.ts")).toContain("connectPanelPort(");
    expect(src("panel-port.ts")).toContain("ANNOTATION_TRIAGE_RESULT: true,");
    const bg = src("background.ts");
    expect(bg).toContain('case "ANNOTATION_TRIAGE":');
    expect(bg).toContain('case "annotation.triage.result":');
    expect(bg).toContain("activeThreadsForPage(pagePins(), tab.url)");
    // A pending pin's card offers no thread action: no Resolve, triage in the panel.
    const content = src("content.ts");
    expect(content).toContain('if (pendingTriage) headBtns.append(closeBtn);');
    expect(content).toContain('pendingTriage ? "Triage in panel →" : "Reply in panel →"');
  });
});

// ── The verbs: command line and agent tools ─────────────────────────────────

describe("cuddy annotation, task update and task add --annotation, on the command line", () => {
  let e: E2E;
  let wsDir: string;
  let ticket: Ticket;
  const inLedger = <T>(fn: () => T): T => {
    setDbPath(join(e.home, ".cuddy", "cuddy.db"));
    try {
      return fn();
    } finally {
      resetDbPath();
    }
  };
  const cli = (args: string[]) => e.run(args, { cwd: wsDir });
  const json = (args: string[]) => {
    const r = cli([...args, "--json"]);
    return { code: r.status, body: JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, any> };
  };

  beforeEach(() => {
    e = setupE2E();
    wsDir = join(e.home, "ws", "planner");
    mkdirSync(wsDir, { recursive: true });
    inLedger(() => {
      registerProject("app", join(e.home, "repo"));
      ticket = createTicket({ project: "app", title: "Weekly planner" });
      registerWorkspace("app", join(e.home, "repo"), { dir: wsDir, branch: "planner", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
    });
  });

  test("list, attach --agent, dismiss, task add --annotation and task update: each writes the ledger as it says", () => {
    const [a, b, c] = inLedger(() =>
      createAnnotations([
        { ticketSlug: ticket.slug, comment: "Save is off by 2px", selector: "button.save", pageUrl: "http://localhost:30401/plan" },
        { ticketSlug: ticket.slug, comment: "Same as the first" },
        { ticketSlug: ticket.slug, comment: "Week should start Monday" },
      ]),
    );
    const step = inLedger(() => createTask({ ticketSlug: ticket.slug, title: "Fix the toolbar", source: "agent" }));

    const listed = stripAnsi(cli(["annotation", "list"]).stdout);
    expect(listed).toContain(`Pending annotations on ${ticket.slug}`);
    expect(listed).toContain(`${a!.id} · button.save · pending`);
    expect(json(["annotation", "list", "--state", "all"]).body).toMatchObject({ ok: true, ticket: ticket.slug, state: "all", annotations: [{ id: a!.id }, { id: b!.id }, { id: c!.id }] });

    const attached = json(["annotation", "attach", a!.id, step.id, "--agent"]);
    expect(attached).toMatchObject({ code: 0, body: { ok: true, annotation: { triageState: "attached", taskId: step.id, triagedBy: "agent" }, task: { id: step.id, source: "human" } } });
    const again = json(["annotation", "attach", a!.id, step.id]);
    expect(again).toMatchObject({ code: 1, body: { ok: false, error: { code: "ANNOTATION_TRIAGED" } } });

    expect(stripAnsi(cli(["annotation", "dismiss", b!.id, "a duplicate"]).stdout)).toBe(`✓ Dismissed ${b!.id}\n  a duplicate\n`);
    expect(inLedger(() => getAnnotation(b!.id))).toMatchObject({ triageState: "dismissed", triagedBy: "human" });

    const added = json(["task", "add", "Start the week on Monday", "--annotation", c!.id, "--agent", "--body", "Locale-aware."]);
    expect(added.body).toMatchObject({ ok: true, task: { ticketSlug: ticket.slug, source: "human", title: "Start the week on Monday" }, annotation: { id: c!.id, triageState: "attached" } });
    expect(added.body.task.messages.map((m: { author: string }) => m.author)).toEqual(["user", "agent"]);

    const renamed = json(["task", "update", step.id, "--title", "Fix the toolbar gap"]);
    expect(renamed.body).toMatchObject({ ok: true, task: { id: step.id, title: "Fix the toolbar gap", status: "todo" } });
    expect(json(["task", "update", step.id]).body).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(stripAnsi(cli(["annotation", "list"]).stdout)).toBe(`No pending annotations on ${ticket.slug}.\n`);
  }, 60_000);
});

describe("annotation_list, annotation_attach, annotation_dismiss, task_update and task_add's annotation_id, as the agent's tools", () => {
  let wsDir: string;
  let ticket: Ticket;
  beforeEach(() => {
    const home = tmpDir();
    setDbPath(join(home, "cuddy.db"));
    wsDir = join(home, "ws", "planner");
    mkdirSync(wsDir, { recursive: true });
    registerProject("app", join(home, "repo"));
    ticket = createTicket({ project: "app", title: "Weekly planner" });
    registerWorkspace("app", join(home, "repo"), { dir: wsDir, branch: "planner", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
  });

  const tool = (name: string) => serverFor(wsDir, {}).tools.find((t) => t.name === name)!;
  const call = async (name: string, args: Record<string, unknown>) => (await tool(name).call(args)) as { result: Record<string, any>; isError: boolean };

  test("each triages as the agent, on this workspace's ticket; a refusal is the model's to act on", async () => {
    const [a, b, c] = createAnnotations(["one", "two", "three"].map((comment) => ({ ticketSlug: ticket.slug, comment })));
    const step = createTask({ ticketSlug: ticket.slug, title: "A step", source: "agent" });

    const listed = await call("annotation_list", {});
    expect(listed.result).toMatchObject({ ok: true, ticket: ticket.slug, state: "pending" });
    expect(listed.result.annotations.map((x: { id: string }) => x.id)).toEqual([a!.id, b!.id, c!.id]);

    expect((await call("annotation_attach", { annotation_id: a!.id, task_id: step.id })).result).toMatchObject({ ok: true, annotation: { triagedBy: "agent" }, task: { source: "human" } });
    expect((await call("annotation_dismiss", { annotation_id: b!.id, reason: "duplicate" })).result).toMatchObject({ ok: true, annotation: { triageState: "dismissed", triagedBy: "agent" } });
    const added = await call("task_add", { title: "Three", annotation_id: c!.id });
    expect(added.result).toMatchObject({ ok: true, task: { source: "human", ticketSlug: ticket.slug }, annotation: { triagedBy: "agent" } });
    expect((await call("task_update", { id: step.id, title: "A better step", loop_step_id: null })).result).toMatchObject({ ok: true, task: { title: "A better step", loopStepId: null } });

    const refused = await call("annotation_attach", { annotation_id: a!.id, task_id: step.id });
    expect(refused).toMatchObject({ isError: true, result: { ok: false, error: { code: "ANNOTATION_TRIAGED" } } });
    expect(await call("annotation_dismiss", { annotation_id: c!.id, reason: "x", agent: true })).toMatchObject({ isError: true, result: { error: { code: "USAGE" } } });
    expect(await call("task_add", { title: "x", annotation_id: "ann-00000000" })).toMatchObject({ isError: true, result: { error: { code: "ANNOTATION_NOT_FOUND" } } });
    // The agent finishing the task that carries his annotation puts it in review.
    expect((await call("task_done", { id: step.id, note: "done" })).result.task.status).toBe("review");
  });

  test("an annotation on no ticket (a public page's, the Side Panel's own): the agent puts it where it belongs", async () => {
    const [toAttach, toAdd, toDismiss, here] = createAnnotations(
      ["Rename this endpoint", "The Sea's count sits low", "Not a change", "Belongs to this workspace"].map((comment) => ({ ticketSlug: null, comment, sessionId: "hc:t1" })),
    );
    const other = createTicket({ project: "app", title: "Docs" });
    const step = createTask({ ticketSlug: other.slug, title: "Docs pass", source: "agent" });

    expect(listAnnotations({ state: "pending" }).filter((a) => a.ticketSlug === null).map((a) => a.id)).toEqual([toAttach!.id, toAdd!.id, toDismiss!.id, here!.id]);
    expect(listAnnotations({ ticketSlug: null, state: "pending" }).map((a) => a.id)).toEqual([toAttach!.id, toAdd!.id, toDismiss!.id, here!.id]);
    // Inside a ticket workspace, an agent can still discover unassigned and cross-ticket annotations via ticket: "unassigned" / "all".
    const onHere = createAnnotation({ ticketSlug: ticket.slug, comment: "On this ticket" });
    expect(((await call("annotation_list", {})).result.annotations as { id: string }[]).map((a) => a.id)).toEqual([onHere.id]);
    expect(((await call("annotation_list", { ticket: "unassigned" })).result.annotations as { id: string }[]).map((a) => a.id)).toEqual([
      toAttach!.id,
      toAdd!.id,
      toDismiss!.id,
      here!.id,
    ]);
    expect(((await call("annotation_list", { ticket: "all" })).result.annotations as { id: string }[]).map((a) => a.id)).toEqual([
      toAttach!.id,
      toAdd!.id,
      toDismiss!.id,
      here!.id,
      onHere.id,
    ]);
    await call("annotation_dismiss", { annotation_id: onHere.id, reason: "Cleanup" });
    // Onto a task of the ticket it belongs with: the task keeps its ticket.
    expect((await call("annotation_attach", { annotation_id: toAttach!.id, task_id: step.id })).result).toMatchObject({
      ok: true,
      annotation: { triageState: "attached", taskId: step.id, ticketSlug: null, triagedBy: "agent" },
      task: { ticketSlug: other.slug, source: "human" },
    });
    // A task of its own under the ticket the agent names, or, unnamed, this workspace's.
    expect((await call("task_add", { title: "Lift the count", annotation_id: toAdd!.id, ticket: other.slug })).result).toMatchObject({ ok: true, task: { ticketSlug: other.slug, source: "human" } });
    expect((await call("task_add", { title: "Here", annotation_id: here!.id })).result).toMatchObject({ ok: true, task: { ticketSlug: ticket.slug } });
    expect((await call("annotation_dismiss", { annotation_id: toDismiss!.id, reason: "Works as intended" })).result).toMatchObject({ ok: true, annotation: { triageState: "dismissed" } });
    expect(listAnnotations({ state: "pending" })).toEqual([]);
  });

  test("attaching to an unscoped task assigns the annotation's ticket; attaching a spatial pin to a note task adopts the pin", () => {
    const unscoped = createTask({ ticketSlug: null, title: "Unscoped task", source: "agent" });
    const [ann1] = createAnnotations([{
      ticketSlug: ticket.slug,
      kind: "element",
      comment: "Attach to unscoped",
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      selector: "button.save",
      anchor: { docX: 10, docY: 20, viewportWidth: 1280, viewportHeight: 800 },
    }]);
    const attached1 = attachAnnotationToTask(ann1!.id, unscoped.id, "agent");
    expect(attached1.task.ticketSlug).toBe(ticket.slug);
    expect(attached1.task.kind).toBe("element");

    const noteTask = createTask({ ticketSlug: ticket.slug, title: "Plain note", source: "human", kind: "note", pageUrl: "http://localhost:30401/plan" });
    const [ann2] = createAnnotations([{
      ticketSlug: ticket.slug,
      kind: "element",
      comment: "Now pinned to header",
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      selector: "header h1",
      anchor: { docX: 40, docY: 12, viewportWidth: 1280, viewportHeight: 800 },
    }]);
    const attached2 = attachAnnotationToTask(ann2!.id, noteTask.id, "agent");
    expect(attached2.task.kind).toBe("element");
    expect(attached2.task.selector).toBe("header h1");
    expect(attached2.task.anchor).toMatchObject({ docX: 40, docY: 12 });
  });
});
