/**
 * The loop verbs: a ticket's dev loop (core/loop.ts) read and moved. The
 * command line (`cuddy loop …`) and the agent tools (src/mcp/tools.ts
 * loop_view, loop_start, loop_done, loop_skip and loop_add_step) are
 * projections of these rows; each handler reads its arguments and calls
 * core/loop.ts, which owns every write.
 *
 * Who acts is the agent when an agent tool calls (ctx.actor) or the command
 * says --agent, and him otherwise. Which ticket: the one named, else the
 * one the caller works on, as the task verbs find it.
 *
 * `loop.amend` (the graph changed wholesale) and `loop.evidence` (proof
 * attached to a step) are his and a script's: no agent tool projects them.
 * No loop verb sends anything to a session.
 */
import { CuddyError } from "../ui";
import { changeLoop, findLoopStep, readLoop, type LoopChange, type LoopWritten } from "./loop";
import { LOOP_EVIDENCE_KINDS, LOOP_EVIDENCE_STATES, readAmendOps, type LoopActor, type LoopEvidenceKind, type LoopEvidenceState } from "./loop-schema";
import { asAgent, opt, ticketHere } from "./task-verbs";
import type { Args, ArgSpec, Verb, VerbContext, VerbResult } from "./verbs";

/** The ticket whose loop a call is about: --ticket's, else the caller's. */
function loopTicket(args: Args, ctx: VerbContext): string {
  const named = opt(args.ticket);
  if (named) return named;
  const here = ticketHere(ctx, "name the ticket whose loop it is");
  if (here) return here;
  throw new CuddyError("There is no ticket here, so no loop.", "NO_TICKET_HERE", {
    why: "A loop is one ticket's; this folder is in no ticket's workspace.",
    hint: "Name it: --ticket <slug> (loop_view takes ticket).",
  });
}

const actorOf = (args: Args, ctx: VerbContext): LoopActor => (asAgent(args, ctx) ? "agent" : "human");

const storeOf = (ctx: VerbContext) => ({ now: ctx.now });

const list = (ids: readonly string[]) => ids.map((id) => `\`${id}\``).join(", ");

/** ` (paused \`plan\` as pending, not done)`: what starting a step did to the one under way. */
const pausedNote = (paused: string | null) => (paused ? ` (paused \`${paused}\` as pending, not done)` : "");

/** A write's answer: what it did, in a sentence, and the loop as it now stands. */
const answered = (ticket: string, said: string, w: LoopWritten, more: VerbResult = {}): VerbResult => ({ ticket, said, ...more, paused: w.paused, loop: w.loop });

// ── Handlers ────────────────────────────────────────────────────────────────

async function loopView(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  return { ticket, loop: readLoop(ticket) };
}

async function loopStart(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const id = findLoopStep(ticket, args.step_id as string);
  const already = readLoop(ticket).activeStepId === id;
  const note = opt(args.note);
  const w = changeLoop(ticket, actorOf(args, ctx), { type: "enter", id, ...(note ? { note } : {}) }, storeOf(ctx));
  return answered(ticket, already ? `\`${id}\` is already under way.` : `Started \`${id}\`${pausedNote(w.paused)}.`, w, { step: id });
}

async function loopDone(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const id = findLoopStep(ticket, args.step_id as string);
  const next = typeof args.next_step_id === "string" ? findLoopStep(ticket, args.next_step_id) : null;
  if (next === id) {
    throw new CuddyError(`The step done and the next one are both \`${id}\`: a step can't finish and start in one call.`, "USAGE", {
      field: "next_step_id",
      hint: `To go back to it, start it: cuddy loop start ${id} (loop_start).`,
    });
  }
  const wasDone = readLoop(ticket).nodes.find((node) => node.id === id)?.state === "done";
  const note = opt(args.note);
  const changes: LoopChange[] = [{ type: "complete", id, ...(note ? { note } : {}) }, ...(next ? [{ type: "enter" as const, id: next }] : [])];
  const w = changeLoop(ticket, actorOf(args, ctx), changes, storeOf(ctx));
  const said = (wasDone ? `\`${id}\` was already done.` : `Completed \`${id}\`.`) + (next ? ` Started \`${next}\`${pausedNote(w.paused)}.` : "");
  return answered(ticket, said, w, { step: id, next });
}

async function loopSkip(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const id = findLoopStep(ticket, args.step_id as string);
  const w = changeLoop(ticket, actorOf(args, ctx), { type: "skip", id, reason: args.reason as string }, storeOf(ctx));
  return answered(ticket, `Skipped \`${id}\`.`, w, { step: id });
}

async function loopAddStep(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const after = (args.after as string[]).map((raw) => findLoopStep(ticket, raw));
  if (after.length === 0) throw new CuddyError("Say which steps it comes after: --after <step_id>[,<step_id>…].", "USAGE", { field: "after" });
  const before = ((args.before as string[] | undefined) ?? []).map((raw) => findLoopStep(ticket, raw));
  const id = (args.id as string).trim();
  const change: LoopChange = {
    type: "amend",
    ops: [{ op: "add_step", step: { id, label: args.label as string, kind: "work", after }, ...(before.length > 0 ? { before } : {}) }],
    reason: args.reason as string,
  };
  const w = changeLoop(ticket, actorOf(args, ctx), change, storeOf(ctx));
  const said = `Added step \`${id}\` after ${list(after)}${before.length > 0 ? `, ahead of ${list(before)}.` : ", as a parallel branch."}`;
  return answered(ticket, said, w, { step: id, after, before });
}

/** `--ops` as the command line gives it (JSON text), or as JSON gives it (the list itself). */
function opsOf(raw: unknown) {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new CuddyError('--ops is a JSON list of ops, e.g. \'[{"op":"rename_step","id":"plan","label":"Design"}]\'.', "USAGE", { field: "ops" });
    }
  }
  const ops = readAmendOps(value);
  if (!ops.ok) throw new CuddyError(`--ops: ${ops.error}`, "USAGE", { field: "ops" });
  return ops.value;
}

async function loopAmend(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const ops = opsOf(args.ops);
  const expected = args.expected_revision as number | undefined;
  if (expected !== undefined && expected < 1) throw new CuddyError("--expected-revision is the revision you read: 1 or more.", "USAGE", { field: "expected_revision" });
  const change: LoopChange = { type: "amend", ...(expected !== undefined ? { expectedRevision: expected } : {}), ops, reason: args.reason as string };
  const w = changeLoop(ticket, "human", change, storeOf(ctx));
  return answered(ticket, `Amended the loop (${ops.length} change${ops.length === 1 ? "" : "s"}): revision ${w.loop.revision} now.`, w, { ops: ops.length });
}

async function loopEvidence(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = loopTicket(args, ctx);
  const id = findLoopStep(ticket, args.step_id as string);
  const kind = args.kind as LoopEvidenceKind;
  const artifact = opt(args.artifact);
  const change: LoopChange = {
    type: "evidence",
    id,
    evidence: { kind, state: args.status as LoopEvidenceState, summary: args.summary as string, ...(artifact ? { artifact } : {}) },
  };
  const w = changeLoop(ticket, "human", change, storeOf(ctx));
  const shown = w.loop.nodes.find((node) => node.id === id)?.evidence;
  // cuddy's own record of a step outranks a claim: say so, rather than let it look ignored.
  const outranked = shown?.source === "machine" ? ` cuddy's own ${shown.kind} evidence for it still shows: ${shown.summary ?? shown.state}.` : "";
  return answered(ticket, `Attached ${kind} evidence to \`${id}\`.${outranked}`, w, { step: id });
}

// ── The table's rows ────────────────────────────────────────────────────────

const ticketFlag: ArgSpec = { name: "ticket", kind: "string", label: "--ticket <slug>" };
const agentFlag: ArgSpec = { name: "agent", kind: "boolean" };
const stepArg: ArgSpec = { name: "step_id", kind: "string", positional: true, required: true, label: "<step_id>" };
const noteFlag: ArgSpec = { name: "note", kind: "string", label: '--note "<text>"' };
const reasonFlag: ArgSpec = { name: "reason", kind: "string", required: true, label: '--reason "<why>"' };

const row = (name: string, summary: string, args: readonly ArgSpec[], handler: Verb["handler"]): Verb => ({
  name: `loop.${name}`,
  summary,
  args,
  cli: ["loop", name],
  http: null,
  handler,
});

export const LOOP_VERBS: readonly Verb[] = [
  row(
    "view",
    "A ticket's dev loop: its steps in order, the one under way, each step's state, evidence and linked tasks, and warnings. This workspace's ticket unless --ticket names one",
    [ticketFlag],
    loopView,
  ),
  row(
    "start",
    "Start a step: it is under way, and tasks added now go on it. The step under way before is paused back to pending, never done. --agent says the agent did it",
    [stepArg, noteFlag, ticketFlag, agentFlag],
    loopStart,
  ),
  row(
    "done",
    "Mark a step done; --next-step-id starts the next in the same write. A step already done stays done",
    [stepArg, { name: "next_step_id", flag: "next-step-id", kind: "string", label: "--next-step-id <step_id>" }, noteFlag, ticketFlag, agentFlag],
    loopDone,
  ),
  row(
    "skip",
    "Skip a step this work does not need, saying why",
    [stepArg, { name: "reason", kind: "string", positional: true, required: true, label: '"<reason>"' }, ticketFlag, agentFlag],
    loopSkip,
  ),
  row(
    "add-step",
    "Add a work step after the --after steps; with --before, spliced in ahead of those, else a parallel branch. The loop must stay acyclic",
    [
      { name: "id", kind: "string", positional: true, required: true, label: "<id>" },
      { name: "label", kind: "string", required: true, label: '--label "<text>"' },
      { name: "after", kind: "strings", required: true, label: "--after <step_id,…>" },
      { name: "before", kind: "strings", label: "--before <step_id,…>" },
      reasonFlag,
      ticketFlag,
      agentFlag,
    ],
    loopAddStep,
  ),
  row(
    "amend",
    "Revise the loop's graph, every op or none: add_step, remove_step, set_deps, rename_step, as a JSON list. With --expected-revision, refused if the loop changed since you read it. Yours and a script's: no agent tool does it",
    [
      { name: "ops", kind: "json", required: true, label: "--ops <json>" },
      reasonFlag,
      { name: "expected_revision", flag: "expected-revision", kind: "number", label: "--expected-revision <n>" },
      ticketFlag,
    ],
    loopAmend,
  ),
  row(
    "evidence",
    "Attach what proves a step's work holds up. cuddy's own record (a ticket's pull requests, for Ship) outranks it. Yours and a script's: no agent tool does it",
    [
      stepArg,
      { name: "kind", kind: "string", required: true, oneOf: LOOP_EVIDENCE_KINDS, label: `--kind <${LOOP_EVIDENCE_KINDS.join("|")}>` },
      { name: "status", kind: "string", required: true, oneOf: LOOP_EVIDENCE_STATES, label: `--status <${LOOP_EVIDENCE_STATES.join("|")}>` },
      { name: "summary", kind: "string", required: true, label: '--summary "<text>"' },
      { name: "artifact", kind: "string", label: "--artifact <path|url>" },
      ticketFlag,
    ],
    loopEvidence,
  ),
];
