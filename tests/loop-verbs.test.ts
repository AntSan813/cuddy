/**
 * `cuddy loop …` end to end (core/loop-verbs.ts through cli/verbs.ts), and
 * the task verbs' loop step: every subcommand as text and as --json's one
 * line, against a fixture ledger in a temp home. The ticket is the
 * workspace's the command runs in, unless --ticket names one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "fs";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { piExtensionSource } from "../src/core/agents/harness/pi";
import { readLoop } from "../src/core/loop";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { createTask, getTask } from "../src/core/tasks";
import { createTicket, getTicketBySlug, type Ticket } from "../src/core/tickets";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";

let e: E2E;
let wsDir: string;
let ticket: Ticket;
let research: Ticket;

/** Run in-process against the test's ledger: the one its cuddy reads. */
function inLedger<T>(fn: () => T): T {
  setDbPath(join(e.home, ".cuddy", "cuddy.db"));
  try {
    return fn();
  } finally {
    resetDbPath();
  }
}

beforeEach(() => {
  e = setupE2E();
  wsDir = join(e.home, "ws", "importer");
  mkdirSync(wsDir, { recursive: true });
  inLedger(() => {
    registerProject("app", join(e.home, "repo"));
    ticket = createTicket({ project: "app", title: "Aging report importer" });
    research = createTicket({ project: "app", title: "Why is it slow?", deliverable: "findings" });
    registerWorkspace("app", join(e.home, "repo"), { dir: wsDir, branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
  });
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** `cuddy <args>` in the workspace, with its --json line and exit code. */
function json(args: string[], cwd = wsDir): { code: number | null; body: Record<string, any> } {
  const r = e.run([...args, "--json"], { cwd });
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect([args.join(" "), lines.length]).toEqual([args.join(" "), 1]);
  return { code: r.status, body: JSON.parse(lines[0]) };
}

const text = (args: string[], cwd = wsDir): string => {
  const r = e.run(args, { cwd });
  expect([args.join(" "), r.status, r.stderr]).toEqual([args.join(" "), 0, ""]);
  return stripAnsi(r.stdout);
};

const loop = (slug = ticket.slug) => inLedger(() => readLoop(slug));

describe("cuddy loop", () => {
  test("view: the workspace's ticket's loop, as text and as one JSON line; --ticket another's", () => {
    expect(text(["loop", "view"])).toBe(
      [
        `${ticket.slug}'s loop (change). Nothing under way; next is \`read\`. (revision 1)`,
        "",
        "- ○ `read` Read · pending",
        "- ○ `plan` Plan · pending",
        "- ○ `build` Build · pending",
        "- ○ `verify` Verify · pending",
        "- ○ `ship` Ship · pending",
        "",
      ].join("\n"),
    );
    const viewed = json(["loop", "view", "--ticket", research.slug]);
    expect(viewed.code).toBe(0);
    expect(viewed.body).toMatchObject({ ok: true, ticket: research.slug, loop: { profile: "findings", revision: 1, activeStepId: null } });
    expect(viewed.body.loop.nodes.map((n: { id: string }) => n.id)).toEqual(["read", "investigate", "report"]);
  });

  test("start, done --next-step-id, skip, add-step: each a write, said in a line with where the loop now stands", () => {
    expect(text(["loop", "start", "read", "--agent", "--note", "the spec"])).toBe("✓ Started `read`.\n  Under way: `read`. (revision 1)\n");
    expect(text(["loop", "start", "read"])).toBe("✓ `read` is already under way.\n  Under way: `read`. (revision 1)\n");
    expect(text(["loop", "start", "build"])).toBe("✓ Started `build` (paused `read` as pending, not done).\n  Under way: `build`. (revision 1)\n");
    expect(text(["loop", "done", "read", "--next-step-id", "plan", "--agent"])).toBe(
      "✓ Completed `read`. Started `plan` (paused `build` as pending, not done).\n  Under way: `plan`. (revision 1)\n",
    );
    const skipped = json(["loop", "skip", "verify", "docs only"]);
    expect(skipped.body).toMatchObject({ ok: true, ticket: ticket.slug, step: "verify", said: "Skipped `verify`." });
    expect(skipped.body.loop.nodes.find((n: { id: string }) => n.id === "verify")).toMatchObject({ state: "skipped", skippedBy: "human", skipReason: "docs only" });
    expect(text(["loop", "add-step", "migrate", "--label", "Migrate", "--after", "build", "--before", "verify,ship", "--reason", "schema change", "--agent"])).toBe(
      "✓ Added step `migrate` after `build`, ahead of `verify`, `ship`.\n  Under way: `plan`. (revision 2)\n",
    );
    const after = loop();
    expect(after.nodes.find((n) => n.id === "migrate")).toMatchObject({ source: "agent", kind: "work", after: ["build"] });
    expect(after.nodes.find((n) => n.id === "ship")!.after).toEqual(["verify", "migrate"]);
  });

  test("amend and evidence: his, with --ops as JSON, --expected-revision checked; evidence on a step", () => {
    const amended = json(["loop", "amend", "--ops", '[{"op":"rename_step","id":"plan","label":"Design"}]', "--reason", "clearer", "--expected-revision", "1"]);
    expect(amended.body).toMatchObject({ ok: true, said: "Amended the loop (1 change): revision 2 now." });
    expect(loop().nodes[1]!.label).toBe("Design");
    const stale = json(["loop", "amend", "--ops", '[{"op":"rename_step","id":"plan","label":"Plan"}]', "--reason", "back", "--expected-revision", "1"]);
    expect(stale.code).toBe(1);
    expect(stale.body.error).toMatchObject({ code: "LOOP_REFUSED", message: expect.stringContaining("The loop is at revision 2, not 1") });
    const evidence = json(["loop", "evidence", "verify", "--kind", "tests", "--status", "failed", "--summary", "2 fail", "--artifact", "/tmp/run.log"]);
    expect(evidence.body.loop.nodes.find((n: { id: string }) => n.id === "verify").evidence).toMatchObject({
      kind: "tests",
      state: "failed",
      summary: "2 fail",
      artifact: "/tmp/run.log",
      source: "human",
    });
  });

  test("refusals, each one JSON line and nothing written: no step, no ticket here, bad ops, a step done and started at once", () => {
    expect(json(["loop", "start", "deploy"]).body.error).toMatchObject({ code: "LOOP_NO_STEP", message: expect.stringContaining("Its steps: `read`, `plan`") });
    expect(json(["loop", "view"], e.home).body.error.code).toBe("NO_TICKET_HERE");
    expect(json(["loop", "amend", "--ops", "nope", "--reason", "x"]).body.error).toMatchObject({ code: "USAGE", message: expect.stringContaining("--ops is a JSON list of ops") });
    expect(json(["loop", "amend", "--ops", '[{"op":"explode"}]', "--reason", "x"]).body.error.message).toContain("Op 1: An op is add_step");
    expect(json(["loop", "done", "read", "--next-step-id", "read"]).body.error.code).toBe("USAGE");
    expect(json(["loop", "add-step", "Bad Id", "--label", "x", "--after", "read", "--reason", "x"]).body.error.code).toBe("LOOP_REFUSED");
    expect(loop().revision).toBe(1);
    expect(loop().activeStepId).toBeNull();
  });

  test("help lists every subcommand", () => {
    const out = stripAnsi(e.run(["loop", "--help"], { cwd: wsDir }).stdout);
    for (const sub of ["view", "start", "done", "skip", "add-step", "amend", "evidence"]) expect(out).toContain(`  ${sub}`);
  });
});

describe("a task's loop step", () => {
  test("task add goes on the step under way; --loop-step-id names one; --no-step none; both at once is refused", () => {
    json(["loop", "start", "build", "--agent"]);
    expect(json(["task", "add", "Write the parser", "--agent"]).body.task).toMatchObject({ loopStepId: "build" });
    expect(json(["task", "add", "Check the spec", "--loop-step-id", "Read"]).body.task).toMatchObject({ loopStepId: "read" });
    expect(json(["task", "add", "Unrelated", "--no-step"]).body.task).toMatchObject({ loopStepId: null });
    expect(json(["task", "add", "Both", "--no-step", "--loop-step-id", "read"]).body.error).toMatchObject({ code: "USAGE", message: "--no-step and --loop-step-id say different things: give one." });
    expect(json(["task", "add", "Nowhere", "--loop-step-id", "deploy"]).body.error.code).toBe("LOOP_NO_STEP");
    expect(loop().nodes.find((n) => n.id === "build")!.taskCounts).toMatchObject({ total: 1, open: 1 });
  });

  test("task start puts one on no step on the step under way, leaves one on a step, and --no-step takes it off", () => {
    const [loose, placed] = inLedger(() => [
      createTask({ ticketSlug: ticket.slug, title: "loose", source: "agent" }),
      createTask({ ticketSlug: ticket.slug, title: "placed", source: "agent", loopStepId: "read" }),
    ]);
    expect(json(["task", "start", loose!.id]).body.task).toMatchObject({ status: "doing", loopStepId: null });
    json(["loop", "start", "plan"]);
    expect(json(["task", "start", loose!.id]).body.task).toMatchObject({ loopStepId: "plan" });
    expect(json(["task", "start", placed!.id]).body.task).toMatchObject({ loopStepId: "read" });
    expect(json(["task", "start", placed!.id, "--no-step"]).body.task).toMatchObject({ loopStepId: null });
    expect(inLedger(() => getTask(placed!.id)!.loopStepId)).toBeNull();
  });

  test("task list --loop-step-id lists one step's; a list on steps shows a step column; view names the step", () => {
    inLedger(() => {
      createTask({ ticketSlug: ticket.slug, title: "on read", source: "agent", loopStepId: "read" });
      createTask({ ticketSlug: ticket.slug, title: "on build", source: "agent", loopStepId: "build" });
    });
    const listed = json(["task", "list", "--loop-step-id", "read"]);
    expect(listed.body).toMatchObject({ loop_step_id: "read" });
    expect(listed.body.tasks.map((t: { title: string }) => t.title)).toEqual(["on read"]);
    const out = text(["task", "list"]);
    expect(out).toContain("step");
    expect(out).toMatch(/read\s+on read/);
  });
});

describe("every harness reaches the loop tools", () => {
  test("pi's extension, made from the MCP server's own tool list, registers all five loop_* tools, each running cuddy __tool-call", async () => {
    const source = await piExtensionSource({ root: wsDir });
    for (const name of ["loop_view", "loop_start", "loop_done", "loop_skip", "loop_add_step"]) expect([name, source.includes(`"name": "${name}"`)]).toEqual([name, true]);
    expect(source).toContain("__tool-call");
  });

  test("cuddy __tool-call (pi's way in) runs loop_start as the agent on the workspace's ticket", () => {
    const r = e.run(["__tool-call", wsDir, "loop_start", JSON.stringify({ step_id: "read" })], { cwd: wsDir });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toMatchObject({ isError: false, result: { ok: true, text: "Started `read`. Under way: `read`. (revision 1)" } });
    expect(loop().activeStepId).toBe("read");
  });
});

describe("a ticket's deliverable", () => {
  test("ticket new --deliverable findings starts the findings loop; ticket edit changes it, refusing what isn't one", () => {
    const made = json(["ticket", "new", "Audit the importer", "--project", "app", "--deliverable", "findings"]);
    expect(made.body.ticket).toMatchObject({ deliverable: "findings" });
    expect(loop(made.body.ticket.slug).profile).toBe("findings");
    expect(json(["ticket", "new", "x", "--project", "app", "--deliverable", "essay"]).body.error.code).toBe("USAGE");
    const edited = json(["ticket", "edit", ticket.slug, "--field", "deliverable", "--value", "findings"]);
    expect(edited.body).toMatchObject({ changed: true, ticket: { deliverable: "findings" } });
    expect(json(["ticket", "edit", ticket.slug, "--field", "deliverable", "--value", "essay"]).body.error).toMatchObject({ code: "USAGE", message: 'deliverable is change or findings ("" for none), not "essay".' });
    expect(json(["ticket", "edit", ticket.slug, "--field", "deliverable", "--value", ""]).body.ticket.deliverable).toBeNull();
    expect(inLedger(() => getTicketBySlug(ticket.slug)!.deliverable)).toBeNull();
    expect(stripAnsi(e.run(["ticket", "view", research.slug], { cwd: wsDir }).stdout)).toContain("delivers: findings, not a change");
  });
});
