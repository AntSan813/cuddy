/**
 * A ticket's dev loop (cuddy.db `loop_events`, migration 0022): its steps
 * as a small revisable graph, read → plan → build → verify → ship for a
 * change and read → investigate → report for a findings ticket, kept as the
 * events that made it and folded to the loop as it stands.
 *
 * A pure fold, graph checks and write rules over cuddy's one SQLite. Every
 * write reads the loop, checks each change against it and appends inside one immediate
 * transaction, so two writers can never both pass the same check; an amend
 * is also checked against the revision its caller read, when it names one.
 *
 * The loop shows where the work is and lets the agent keep its place.
 * Nothing waits on it: no step is a gate and no hook stops a turn on it.
 *
 * Tasks never define the graph. A task only records the step it belongs to
 * (tasks.loop_step_id), and the loop counts them per step when it is read.
 *
 * A step's evidence is what cuddy.db says without anyone claiming it (the
 * ticket's pull requests, for a `pr` step) and, only where that says
 * nothing, what someone attached (`evidence` events).
 *
 * Every function takes `{ db, now }`, as tasks.ts does.
 */
import type { Database } from "bun:sqlite";
import { CuddyError } from "../ui";
import { getDb } from "./db";
import {
  LOOP_PROFILES,
  readAmendOps,
  readEvidenceInput,
  readNodeDef,
  readStepId,
  type LoopActor,
  type LoopAmendOp,
  type LoopEvidenceInput,
  type LoopEvidenceKind,
  type LoopNodeDef,
  type LoopNodeEvidence,
  type LoopNodeSnapshot,
  type LoopNodeState,
  type LoopProfile,
  type LoopSnapshot,
  type LoopTaskCounts,
  type Read,
} from "./loop-schema";

export interface LoopStoreOptions {
  /** Default getDb(). */
  db?: Database;
  /** Default Date.now. */
  now?: () => number;
}

const storeOf = (opts: LoopStoreOptions): { db: Database; now: () => number } => ({ db: opts.db ?? getDb(), now: opts.now ?? Date.now });

// ── The default loops ───────────────────────────────────────────────────────

/** The loop a ticket starts with, by what it delivers. */
export function defaultLoopDef(profile: LoopProfile): LoopNodeDef[] {
  const work = (id: string, label: string, after: string[]): LoopNodeDef => ({ id, label, kind: "work", after, source: "default" });
  if (profile === "findings") {
    return [
      work("read", "Read", []),
      work("investigate", "Investigate", ["read"]),
      { id: "report", label: "Report", kind: "handoff", after: ["investigate"], evidenceKind: "manual", source: "default" },
    ];
  }
  return [
    work("read", "Read", []),
    work("plan", "Plan", ["read"]),
    work("build", "Build", ["plan"]),
    { ...work("verify", "Verify", ["build"]), evidenceKind: "tests" },
    { id: "ship", label: "Ship", kind: "handoff", after: ["verify"], evidenceKind: "pr", source: "default" },
  ];
}

/** The loop a ticket delivering `deliverable` (tickets.deliverable) starts with: NULL and `change` are a change's. */
export const profileOf = (deliverable: string | null | undefined): LoopProfile => (deliverable === "findings" ? "findings" : "change");

const squash = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, "_");

/**
 * The step id a person or an agent means: `Verify`, ` verify ` and `VERIFY`
 * are all `verify`, `hand off` is `hand_off`. Matched against `known`, the
 * loop's own ids; anything else comes back trimmed and lower-cased, for the
 * caller to refuse as no step.
 */
export function normalizeLoopStepId(raw: string, known: readonly string[]): string {
  const trimmed = raw.trim();
  if (known.includes(trimmed)) return trimmed;
  const key = squash(trimmed);
  return known.find((id) => squash(id) === key) ?? trimmed.toLowerCase();
}

// ── Validating a graph ──────────────────────────────────────────────────────

/**
 * The steps in an order where each comes after everything it waits on:
 * Kahn's algorithm, ties broken by definition order so the same graph always
 * reads the same way. Short of `nodes` when there is a cycle: the steps in
 * or behind it are never freed.
 */
export function topoOrder<T extends Pick<LoopNodeDef, "id" | "after">>(nodes: readonly T[]): T[] {
  const ids = new Set(nodes.map((node) => node.id));
  const waiting = new Map(nodes.map((node) => [node.id, new Set(node.after.filter((id) => ids.has(id)))]));
  const order: T[] = [];
  const placed = new Set<string>();
  for (;;) {
    const next = nodes.find((node) => !placed.has(node.id) && waiting.get(node.id)?.size === 0);
    if (!next) return order;
    order.push(next);
    placed.add(next.id);
    for (const pending of waiting.values()) pending.delete(next.id);
  }
}

/**
 * Why `nodes` is not a loop, or nothing: no step at all, a step defined
 * twice, one waiting on a step that does not exist or on itself, and any
 * cycle.
 */
export function validateLoopDag(nodes: readonly LoopNodeDef[]): string[] {
  const problems: string[] = [];
  if (nodes.length === 0) problems.push("A loop needs at least one step.");
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) problems.push(`Step \`${node.id}\` is defined twice.`);
    ids.add(node.id);
  }
  for (const node of nodes) {
    for (const before of node.after) {
      if (before === node.id) problems.push(`Step \`${node.id}\` cannot come after itself.`);
      else if (!ids.has(before)) problems.push(`Step \`${node.id}\` comes after \`${before}\`, which is not a step.`);
    }
  }
  if (problems.length > 0) return problems;
  const order = new Set(topoOrder(nodes).map((node) => node.id));
  const stuck = nodes.filter((node) => !order.has(node.id)).map((node) => `\`${node.id}\``);
  if (stuck.length > 0) problems.push(`Steps ${stuck.join(", ")} are in or behind a cycle.`);
  return problems;
}

// ── Events ──────────────────────────────────────────────────────────────────

/** A change asked for, before it has a time or an author. */
export type LoopChange =
  | { type: "enter"; id: string; note?: string }
  | { type: "complete"; id: string; note?: string }
  | { type: "skip"; id: string; reason: string }
  | { type: "require"; id: string }
  | { type: "amend"; expectedRevision?: number; ops: LoopAmendOp[]; reason: string }
  | { type: "evidence"; id: string; evidence: LoopEvidenceInput };

/** The loop a ticket's first change records first, so a later change of its deliverable never redraws a loop under way. */
type LoopInit = { type: "init"; profile: LoopProfile; nodes: LoopNodeDef[] };

export type LoopEvent = { at: number; by: LoopActor } & (LoopInit | LoopChange);

/** A `loop_events` row as SQLite returns it. */
export interface LoopEventRow {
  id: number;
  ticket_slug: string;
  at: number;
  by: string;
  type: string;
  data: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const no = <T>(error: string): Read<T> => ({ ok: false, error });
const yes = <T>(value: T): Read<T> => ({ ok: true, value });
const line = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** An event's columns but its id: what is written, and what is read back. */
function columnsOf(event: LoopEvent): Omit<LoopEventRow, "id" | "ticket_slug"> {
  const { at, by, type, ...data } = event;
  return { at, by, type, data: JSON.stringify(data) };
}

/**
 * A row as the event it records, or why it cannot be one. Unknown fields
 * are dropped rather than refused, so a newer cuddy's field never turns a
 * loop into problems. The one check a write makes too, before it appends,
 * and the one insights' replay reads each row with (core/insights.ts).
 */
export function eventOf(row: Omit<LoopEventRow, "id" | "ticket_slug">): Read<LoopEvent> {
  if (row.by !== "agent" && row.by !== "human") return no(`who made it is agent or human, not ${JSON.stringify(row.by)}`);
  let data: unknown;
  try {
    data = JSON.parse(row.data);
  } catch {
    return no("its data isn't JSON");
  }
  if (!isObject(data)) return no("its data isn't an object");
  const stamp = { at: row.at, by: row.by as LoopActor };
  const stepOf = () => readStepId(data.id);
  const note = line(data.note);
  switch (row.type) {
    case "init": {
      if (!LOOP_PROFILES.includes(data.profile as LoopProfile)) return no(`its profile is ${LOOP_PROFILES.join(" or ")}`);
      if (!Array.isArray(data.nodes)) return no("it lists no steps");
      const nodes: LoopNodeDef[] = [];
      for (const raw of data.nodes) {
        const node = readNodeDef(raw);
        if (!node.ok) return node;
        nodes.push(node.value);
      }
      return yes({ ...stamp, type: "init", profile: data.profile as LoopProfile, nodes });
    }
    case "enter":
    case "complete": {
      const id = stepOf();
      return id.ok ? yes({ ...stamp, type: row.type, id: id.value, ...(note ? { note } : {}) }) : id;
    }
    case "skip": {
      const id = stepOf();
      if (!id.ok) return id;
      const reason = line(data.reason);
      return reason ? yes({ ...stamp, type: "skip", id: id.value, reason }) : no("a skip says why");
    }
    case "require": {
      const id = stepOf();
      return id.ok ? yes({ ...stamp, type: "require", id: id.value }) : id;
    }
    case "amend": {
      const expected = data.expectedRevision;
      if (expected !== undefined && !(Number.isSafeInteger(expected) && (expected as number) > 0)) return no("its expected revision is a whole number from 1");
      const ops = readAmendOps(data.ops);
      if (!ops.ok) return ops;
      const reason = line(data.reason);
      if (!reason) return no("an amend says why");
      return yes({ ...stamp, type: "amend", ...(expected !== undefined ? { expectedRevision: expected as number } : {}), ops: ops.value, reason });
    }
    case "evidence": {
      const id = stepOf();
      if (!id.ok) return id;
      const evidence = readEvidenceInput(data.evidence);
      return evidence.ok ? yes({ ...stamp, type: "evidence", id: id.value, evidence: evidence.value }) : evidence;
    }
    default:
      return no(`no event is of type ${JSON.stringify(row.type)}`);
  }
}

/** A ticket's events, oldest first, with whatever could not be read beside them, and how many rows there are. */
function readEvents(db: Database, ticketSlug: string): { events: LoopEvent[]; problems: string[]; rows: number } {
  const rows = db.query("SELECT * FROM loop_events WHERE ticket_slug = ? ORDER BY id ASC").all(ticketSlug) as LoopEventRow[];
  const events: LoopEvent[] = [];
  const problems: string[] = [];
  for (const row of rows) {
    const read = eventOf(row);
    if (read.ok) events.push(read.value);
    else problems.push(`Loop event ${row.id} (${row.type}) can't be read: ${read.error}.`);
  }
  return { events, problems, rows: rows.length };
}

// ── Folding ─────────────────────────────────────────────────────────────────

/** Where one step stands. `active` is the one step under way. */
interface StepRun {
  state: "pending" | "active" | "done" | "skipped";
  enteredAt?: number;
  completedAt?: number;
  note?: string;
  skipReason?: string;
  skippedBy?: LoopActor;
  /** What someone attached; the machine's own is read beside it, never stored. */
  evidence?: LoopNodeEvidence;
}

/** The loop as its events leave it, before tasks and machine evidence are read beside it. */
export interface LoopState {
  profile: LoopProfile;
  /** 1 for the loop a ticket starts with; each amend adds one. */
  revision: number;
  nodes: LoopNodeDef[];
  runs: Readonly<Record<string, StepRun>>;
  active: string | null;
  problems: string[];
}

function startState(profile: LoopProfile, nodes: LoopNodeDef[]): LoopState {
  return { profile, revision: 1, nodes, runs: Object.fromEntries(nodes.map((node) => [node.id, { state: "pending" }])), active: null, problems: [] };
}

const stepList = (state: Pick<LoopState, "nodes">) => state.nodes.map((node) => `\`${node.id}\``).join(", ");

const unknownStep = (id: string, state: LoopState) => `No step \`${id}\` in this loop. Its steps: ${stepList(state)}.`;

/** `run` without what a skip leaves on it. */
function unskipped(run: StepRun): StepRun {
  const { skipReason: _reason, skippedBy: _by, ...rest } = run;
  return rest;
}

const OP_VERB: Record<Exclude<LoopAmendOp["op"], "add_step">, string> = { remove_step: "remove", set_deps: "rewire", rename_step: "rename" };

/** The graph after `ops`, or why it cannot be. Every op applies, or none does. */
function amendNodes(nodes: readonly LoopNodeDef[], ops: readonly LoopAmendOp[], by: LoopActor): { nodes: LoopNodeDef[] } | { error: string } {
  const unique = (ids: readonly string[]) => [...new Set(ids)];
  let next = nodes.map((node) => ({ ...node, after: [...node.after] }));
  for (const op of ops) {
    if (op.op === "add_step") {
      const { step } = op;
      if (next.some((node) => node.id === step.id)) return { error: `Step \`${step.id}\` already exists.` };
      // The hand-off is what ends the loop: one of the agent's own would let it end the loop anywhere.
      if (step.kind === "handoff" && by === "agent") return { error: `An agent cannot add a hand-off step (\`${step.id}\`): add a work step.` };
      const after = unique(step.after);
      const before = new Set(op.before ?? []);
      const missing = [...before].find((id) => !next.some((node) => node.id === id));
      if (missing) return { error: `No step \`${missing}\` to put \`${step.id}\` before.` };
      // Spliced in ahead of each `before` step: it stops waiting on what the new step waits on, and waits on the new step instead.
      const spliced = (node: LoopNodeDef): LoopNodeDef => ({ ...node, after: unique([...node.after.filter((id) => !after.includes(id)), step.id]) });
      next = [...next.map((node) => (before.has(node.id) ? spliced(node) : node)), { ...step, after, source: by }];
      continue;
    }
    const target = next.find((node) => node.id === op.id);
    if (!target) return { error: `No step \`${op.id}\` to ${OP_VERB[op.op]}.` };
    if (op.op === "remove_step") {
      // What came after it now waits on what it waited on, so the chain stays whole.
      next = next
        .filter((node) => node.id !== op.id)
        .map((node) => (node.after.includes(op.id) ? { ...node, after: unique([...node.after.filter((id) => id !== op.id), ...target.after]) } : node));
    } else if (op.op === "set_deps") {
      next = next.map((node) => (node.id === op.id ? { ...node, after: unique(op.after) } : node));
    } else {
      next = next.map((node) => (node.id === op.id ? { ...node, label: op.label } : node));
    }
  }
  const problems = validateLoopDag(next);
  return problems.length > 0 ? { error: `The amended loop is not valid: ${problems.join(" ")}` } : { nodes: next };
}

/**
 * What one event does to the loop: the loop after it (`unchanged` when it
 * asks for what already stands, which a write then leaves out), or why it
 * cannot apply.
 */
type Applied = { state: LoopState; unchanged?: true } | { error: string };

/** Apply one event to the loop. Pure: the check a write makes before it appends, and the one the fold makes when replaying. */
function applyLoopEvent(state: LoopState, event: LoopEvent): Applied {
  if (event.type === "init") return { error: "A loop is started once, by its first event." };
  if (event.type === "amend") {
    if (event.expectedRevision !== undefined && event.expectedRevision !== state.revision) {
      return {
        error:
          `The loop is at revision ${state.revision}, not ${event.expectedRevision}: someone changed it since you read it. ` +
          "Read it again (loop_view) and redo the change against what is there.",
      };
    }
    const amended = amendNodes(state.nodes, event.ops, event.by);
    if ("error" in amended) return amended;
    const kept = new Set(amended.nodes.map((node) => node.id));
    return {
      state: {
        ...state,
        revision: state.revision + 1,
        nodes: amended.nodes,
        runs: Object.fromEntries(amended.nodes.map((node) => [node.id, Object.hasOwn(state.runs, node.id) ? state.runs[node.id]! : { state: "pending" }])),
        active: state.active && kept.has(state.active) ? state.active : null,
      },
    };
  }

  const node = state.nodes.find((candidate) => candidate.id === event.id);
  if (!node) return { error: unknownStep(event.id, state) };
  const id = node.id;
  const run = state.runs[id]!;
  const runs: Record<string, StepRun> = { ...state.runs };

  /** The step asked again for where it already stands: nothing to do but take a new note. */
  const again = (note: string | undefined): Applied => {
    if (!note || note === run.note) return { state, unchanged: true };
    return { state: { ...state, runs: { ...runs, [id]: { ...run, note } } } };
  };

  switch (event.type) {
    case "enter": {
      // Entering the step under way is no new pass at it.
      if (state.active === id) return again(event.note);
      // Only `complete` finishes a step: the one under way is paused back to pending, never taken as done because the work moved on.
      if (state.active) runs[state.active] = { ...state.runs[state.active]!, state: "pending" };
      // Going back to earlier work after the hand-off reopens it: the loop treats the work as open again.
      if (node.kind !== "handoff") {
        for (const candidate of state.nodes) {
          if (candidate.kind === "handoff" && runs[candidate.id]?.state === "done") {
            const { completedAt: _done, ...rest } = runs[candidate.id]!;
            runs[candidate.id] = { ...rest, state: "pending" };
          }
        }
      }
      const { completedAt: _done, ...reopened } = unskipped(run);
      runs[id] = { ...reopened, state: "active", enteredAt: event.at, ...(event.note ? { note: event.note } : {}) };
      return { state: { ...state, runs, active: id } };
    }
    case "complete": {
      if (run.state === "done") return again(event.note);
      runs[id] = { ...unskipped(run), state: "done", completedAt: event.at, ...(event.note ? { note: event.note } : {}) };
      return { state: { ...state, runs, active: state.active === id ? null : state.active } };
    }
    case "skip": {
      if (run.state === "skipped") return { error: `\`${id}\` is already skipped: ${run.skipReason}` };
      runs[id] = { ...run, state: "skipped", skipReason: event.reason, skippedBy: event.by };
      return { state: { ...state, runs, active: state.active === id ? null : state.active } };
    }
    case "require": {
      if (run.state !== "skipped") return { error: `\`${id}\` is ${run.state}, not skipped.` };
      runs[id] = { ...unskipped(run), state: "pending" };
      return { state: { ...state, runs } };
    }
    case "evidence": {
      runs[id] = { ...run, evidence: { ...event.evidence, updatedAt: event.at, source: event.by } };
      return { state: { ...state, runs } };
    }
  }
}

/** Told of each event the fold applies, with the loop before and after it: how a replay measures what each change did. */
export type LoopStepObserver = (before: LoopState, event: LoopEvent & LoopChange, after: LoopState) => void;

/**
 * The loop as its events leave it. With no `init` first (no events at
 * all), it is `profile`'s default loop. An event that cannot be applied is
 * reported and skipped, never thrown: the rest of the loop is still worth
 * having. `observe` hears every event applied, one asking for what already
 * stood included (its before and after are then alike).
 */
export function foldLoopEvents(events: readonly LoopEvent[], profile: LoopProfile, problems: readonly string[] = [], observe?: LoopStepObserver): LoopState {
  const found = [...problems];
  const [first] = events;
  let state = startState(profile, defaultLoopDef(profile));
  let rest = events;
  if (first?.type === "init") {
    rest = events.slice(1);
    const invalid = validateLoopDag(first.nodes);
    if (invalid.length === 0) state = startState(first.profile, first.nodes);
    else found.push(`Its first event (init) is not a loop: ${invalid.join(" ")} The default loop is shown.`);
  }
  const offset = events.length - rest.length;
  rest.forEach((event, index) => {
    const applied = applyLoopEvent(state, event);
    if ("error" in applied) {
      const about = "id" in event ? ` \`${event.id}\`` : "";
      found.push(`Its event ${index + offset + 1} (${event.type}${about}) was not applied: ${applied.error}`);
      return;
    }
    // applyLoopEvent applies no init (it refuses one), so this event is a change.
    observe?.(state, event as LoopEvent & LoopChange, applied.state);
    state = applied.state;
  });
  return { ...state, problems: found };
}

// ── Machine evidence ────────────────────────────────────────────────────────

/** Evidence cuddy.db holds without anyone claiming it, by the kind of step it speaks for. */
export type LoopMachineEvidence = Partial<Record<LoopEvidenceKind, LoopNodeEvidence>>;

/** A `pull_requests` row, as much of it as the loop reads. */
export interface LoopPullRequest {
  number: number;
  /** OPEN | MERGED | CLOSED. */
  state: string;
  is_draft: number;
  url: string;
  last_synced_at: number;
}

/**
 * What a ticket's pull requests (newest first) say of its hand-off: passed
 * while any is open or merged, failed when every one was closed unmerged,
 * nothing when it has none.
 */
export function pullRequestEvidence(prs: readonly LoopPullRequest[]): LoopNodeEvidence | undefined {
  if (prs.length === 0) return undefined;
  const live = prs.filter((pr) => pr.state === "OPEN" || pr.state === "MERGED");
  const stateOf = (pr: LoopPullRequest) => (pr.state === "OPEN" ? (pr.is_draft ? "open, draft" : "open") : pr.state === "MERGED" ? "merged" : "closed");
  return {
    kind: "pr",
    state: live.length > 0 ? "passed" : "failed",
    summary: prs.map((pr) => `PR #${pr.number} ${stateOf(pr)}`).join("; "),
    artifact: (live[0] ?? prs[0]!).url,
    updatedAt: Math.max(...prs.map((pr) => pr.last_synced_at)),
    source: "machine",
  };
}

// ── The snapshot ────────────────────────────────────────────────────────────

/** A task row, as much of it as the loop counts. */
export interface LoopTaskRow {
  loop_step_id: string | null;
  status: string;
  blocked_reason: string | null;
}

function countTasks(tasks: readonly LoopTaskRow[], id: string): LoopTaskCounts {
  const mine = tasks.filter((task) => task.loop_step_id === id);
  const done = mine.filter((task) => task.status === "done").length;
  return {
    total: mine.length,
    open: mine.length - done,
    inProgress: mine.filter((task) => task.status === "doing").length,
    blocked: mine.filter((task) => task.blocked_reason !== null).length,
    done,
  };
}

/** A step's evidence: what the machine read for it whenever it read anything (a claim never replaces it), else what was attached. */
function evidenceOf(node: LoopNodeDef, run: StepRun, machine: LoopMachineEvidence): LoopNodeEvidence | undefined {
  return (node.evidenceKind && machine[node.evidenceKind]) || run.evidence;
}

/** Every step that waits, directly or not, on `id`. */
export function descendants(nodes: readonly LoopNodeDef[], id: string): Set<string> {
  const found = new Set<string>();
  const frontier = [id];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const node of nodes) {
      if (node.after.includes(current) && !found.has(node.id)) {
        found.add(node.id);
        frontier.push(node.id);
      }
    }
  }
  return found;
}

/** How a warning names a step: its id in backticks, which the panel reads it by. */
const stepName = (node: Pick<LoopNodeDef, "id" | "label">) => `${node.label} (\`${node.id}\`)`;

const PROFILE_WORDS: Record<LoopProfile, string> = { change: "a change", findings: "findings" };

/**
 * What a person should know: a ticket that now delivers other than its
 * loop was started for (a loop under way is never redrawn under its
 * agent), a step done though its evidence failed, and failing evidence
 * behind the step under way.
 */
function loopWarnings(nodes: readonly LoopNodeSnapshot[], active: string | null, profile: LoopProfile, delivers: LoopProfile): string[] {
  const warnings: string[] = [];
  if (profile !== delivers) {
    warnings.push(
      `This ticket now delivers ${PROFILE_WORDS[delivers]}, but its loop was started for ${PROFILE_WORDS[profile]}: amend it (cuddy loop amend) if its steps should change.`,
    );
  }
  const under = nodes.find((node) => node.id === active);
  for (const node of nodes) {
    const evidence = node.evidence;
    if (evidence?.state !== "failed") continue;
    const said = `${evidence.kind} evidence failed${evidence.summary ? ` (${evidence.summary})` : ""}`;
    if (node.state === "done") warnings.push(`${stepName(node)} is marked done, but its ${said}.`);
    else if (under && under.id !== node.id && descendants(nodes, node.id).has(under.id)) warnings.push(`${stepName(node)}'s ${said} while ${stepName(under)} is under way.`);
  }
  return warnings;
}

/**
 * The loop as a person or an agent reads it: every step where it stands,
 * its evidence, its tasks. `delivers` is the loop its ticket's deliverable
 * starts with now (default: the one it was started with).
 */
export function snapshotLoop(
  ticketSlug: string,
  state: LoopState,
  tasks: readonly LoopTaskRow[],
  machine: LoopMachineEvidence = {},
  delivers: LoopProfile = state.profile,
): LoopSnapshot {
  const handedOff = state.nodes.some((node) => node.kind === "handoff" && state.runs[node.id]?.state === "done");
  const nodes = topoOrder(state.nodes).map((node): LoopNodeSnapshot => {
    const run = state.runs[node.id]!;
    const evidence = evidenceOf(node, run, machine);
    // A hand-off settles the steps left pending: the work finished without them.
    const shown: LoopNodeState = handedOff && run.state === "pending" ? "not-needed" : run.state;
    return {
      ...node,
      state: shown,
      ...(run.enteredAt !== undefined ? { enteredAt: run.enteredAt } : {}),
      ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
      ...(run.note ? { note: run.note } : {}),
      ...(run.skipReason ? { skipReason: run.skipReason } : {}),
      ...(run.skippedBy ? { skippedBy: run.skippedBy } : {}),
      ...(evidence ? { evidence } : {}),
      taskCounts: countTasks(tasks, node.id),
    };
  });
  return {
    version: 1,
    ticketSlug,
    revision: state.revision,
    profile: state.profile,
    activeStepId: state.active,
    nodes,
    warnings: loopWarnings(nodes, state.active, state.profile, delivers),
    problems: state.problems,
  };
}

/**
 * The step the work is on or comes to next: the one under way, else the
 * first pending one whose steps before it are all done or skipped. Null
 * when nothing is left.
 */
export function nextLoopStep(loop: Pick<LoopSnapshot, "nodes" | "activeStepId">): LoopNodeSnapshot | null {
  const active = loop.nodes.find((node) => node.id === loop.activeStepId);
  if (active) return active;
  const settled = new Set(loop.nodes.filter((node) => node.state === "done" || node.state === "skipped").map((node) => node.id));
  return loop.nodes.find((node) => node.state === "pending" && node.after.every((id) => settled.has(id))) ?? null;
}

// ── Reading ─────────────────────────────────────────────────────────────────

interface LoopTicket {
  id: number;
  slug: string;
  deliverable: string | null;
}

function requireTicket(db: Database, slug: string): LoopTicket {
  const ticket = db.query("SELECT id, slug, deliverable FROM tickets WHERE slug = ?").get(slug.trim()) as LoopTicket | null;
  if (!ticket) {
    throw new CuddyError(`No ticket with slug "${slug.trim()}".`, "TICKET_NOT_FOUND", {
      hint: "Run 'cuddy ticket list' to see available slugs (use --all to span all projects).",
    });
  }
  return ticket;
}

const stateOf = (db: Database, ticket: LoopTicket): LoopState => {
  const { events, problems } = readEvents(db, ticket.slug);
  return foldLoopEvents(events, profileOf(ticket.deliverable), problems);
};

function loopOf(db: Database, ticket: LoopTicket): LoopSnapshot {
  const tasks = db.query("SELECT loop_step_id, status, blocked_reason FROM tasks WHERE ticket_slug = ? AND loop_step_id IS NOT NULL").all(ticket.slug) as LoopTaskRow[];
  const prs = db.query("SELECT number, state, is_draft, url, last_synced_at FROM pull_requests WHERE ticket_id = ? ORDER BY number DESC").all(ticket.id) as LoopPullRequest[];
  const pr = pullRequestEvidence(prs);
  return snapshotLoop(ticket.slug, stateOf(db, ticket), tasks, pr ? { pr } : {}, profileOf(ticket.deliverable));
}

/** A ticket's loop as it stands. A ticket with no events has its deliverable's default loop, nothing started. */
export function readLoop(ticketSlug: string, opts: LoopStoreOptions = {}): LoopSnapshot {
  const { db } = storeOf(opts);
  return loopOf(db, requireTicket(db, ticketSlug));
}

/**
 * The loops of the tickets that have a live workspace or a live run, by
 * ticket slug: what the Side Panel draws a strip for. The run counts on its
 * own: a chat adopted outside every workspace (a draft's, most often) has
 * no workspace, and its loop is live all the same.
 */
export function readLiveLoops(opts: LoopStoreOptions = {}): Record<string, LoopSnapshot> {
  const { db } = storeOf(opts);
  const tickets = db
    .query(
      `SELECT t.id, t.slug, t.deliverable FROM tickets t
        WHERE t.slug IS NOT NULL
          AND (EXISTS (SELECT 1 FROM workspaces w WHERE w.ticket_id = t.id AND w.removed_at IS NULL)
               OR EXISTS (SELECT 1 FROM runs r WHERE r.ticket_id = t.id AND r.ended_at IS NULL))
        ORDER BY t.id`,
    )
    .all() as LoopTicket[];
  return Object.fromEntries(tickets.map((ticket) => [ticket.slug, loopOf(db, ticket)]));
}

/**
 * The step under way in a ticket's loop: what a task added now belongs to.
 * Null when none is, and for a ticket since deleted (a task keeps its slug).
 */
export function activeLoopStepId(ticketSlug: string, opts: LoopStoreOptions = {}): string | null {
  const { db } = storeOf(opts);
  const ticket = db.query("SELECT id, slug, deliverable FROM tickets WHERE slug = ?").get(ticketSlug.trim()) as LoopTicket | null;
  return ticket ? stateOf(db, ticket).active : null;
}

/** The step `raw` names in a ticket's loop, spelled as the loop spells it; refused, naming its steps, when it names none. */
export function findLoopStep(ticketSlug: string, raw: string, opts: LoopStoreOptions = {}): string {
  const { db } = storeOf(opts);
  const state = stateOf(db, requireTicket(db, ticketSlug));
  const ids = state.nodes.map((node) => node.id);
  const id = normalizeLoopStepId(raw, ids);
  if (ids.includes(id)) return id;
  throw new CuddyError(`No step "${raw.trim()}" in ${ticketSlug.trim()}'s loop. Its steps: ${stepList(state)}.`, "LOOP_NO_STEP", {
    hint: `cuddy loop view --ticket ${ticketSlug.trim()} lists them.`,
  });
}

// ── Writing ─────────────────────────────────────────────────────────────────

export interface LoopWritten {
  /** The loop as it now stands. */
  loop: LoopSnapshot;
  /** The step that was under way when another was started: back to pending, not done. */
  paused: string | null;
  /** How many changes were written: 0 when each asked for what already stood. */
  wrote: number;
}

const refused = (message: string) => new CuddyError(message, "LOOP_REFUSED", { hint: "cuddy loop view shows the loop as it stands (loop_view)." });

/**
 * Record one change, or several as one, as `by`'s: each checked against the
 * loop as the ones before it leave it, then appended together (with the
 * loop's `init` first when they are the ticket's first events), all inside
 * one immediate transaction. Any refusal writes nothing and is thrown; a
 * change that asks for what already stands is not written. Answers with
 * the loop as it now stands.
 */
export function changeLoop(ticketSlug: string, by: LoopActor, changes: LoopChange | readonly LoopChange[], opts: LoopStoreOptions = {}): LoopWritten {
  const { db, now } = storeOf(opts);
  const at = now();
  const insert = db.query("INSERT INTO loop_events (ticket_slug, at, by, type, data) VALUES (?, ?, ?, ?, ?)");
  const { ticket, paused, wrote } = db
    .transaction(() => {
      const ticket = requireTicket(db, ticketSlug);
      const { events, problems, rows } = readEvents(db, ticket.slug);
      const start = foldLoopEvents(events, profileOf(ticket.deliverable), problems);
      let state = start;
      let paused: string | null = null;
      const written: LoopEvent[] = [];
      for (const change of [changes].flat()) {
        // The read's own check: what is written always reads back.
        const checked = eventOf(columnsOf({ ...change, at, by }));
        if (!checked.ok) throw refused(`The ${change.type} can't be recorded: ${checked.error}.`);
        const applied = applyLoopEvent(state, checked.value);
        if ("error" in applied) throw refused(applied.error);
        if (applied.unchanged) continue;
        if (change.type === "enter" && state.active && state.active !== change.id) paused = state.active;
        state = applied.state;
        written.push(checked.value);
      }
      const init: LoopEvent[] = written.length > 0 && rows === 0 ? [{ at, by, type: "init", profile: start.profile, nodes: start.nodes }] : [];
      for (const event of [...init, ...written]) {
        const c = columnsOf(event);
        insert.run(ticket.slug, c.at, c.by, c.type, c.data);
      }
      return { ticket, paused, wrote: written.length };
    })
    .immediate();
  return { loop: loopOf(db, ticket), paused, wrote };
}

// ── Rendering ───────────────────────────────────────────────────────────────

const STATE_MARK: Record<LoopNodeState, string> = { pending: "○", active: "▶", done: "✓", skipped: "↷", "not-needed": "–" };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Where the loop stands, in a line: the step under way, else the next, else settled. */
export function loopStanding(loop: LoopSnapshot): string {
  const next = nextLoopStep(loop);
  const where = loop.activeStepId ? `Under way: \`${loop.activeStepId}\`.` : next ? `Nothing under way; next is \`${next.id}\`.` : "Every step is settled.";
  return `${where} (revision ${loop.revision})`;
}

/** One step's line: where it stands, its evidence and its tasks. */
function stepLine(node: LoopNodeSnapshot): string {
  const parts = [`${STATE_MARK[node.state]} \`${node.id}\` ${node.label}`, node.state];
  if (node.skipReason) parts.push(`skipped by ${node.skippedBy ?? "someone"}: ${node.skipReason}`);
  if (node.evidence) parts.push(`${node.evidence.kind} ${node.evidence.state}${node.evidence.summary ? ` (${node.evidence.summary})` : ""}`);
  const { total, open } = node.taskCounts;
  if (total > 0) parts.push(`${plural(total, "task")}, ${open} open`);
  if (node.after.length > 1) parts.push(`after ${node.after.map((id) => `\`${id}\``).join(" + ")}`);
  if (node.note) parts.push(`note: ${node.note}`);
  return `- ${parts.join(" · ")}`;
}

/** The loop as `loop_view` and `cuddy loop view` say it. Plain text: the command line colours nothing in it. */
export function renderLoop(loop: LoopSnapshot): string[] {
  return [
    `${loop.ticketSlug}'s loop (${loop.profile}). ${loopStanding(loop)}`,
    "",
    ...loop.nodes.map(stepLine),
    ...(loop.warnings.length > 0 ? ["", "Warnings:", ...loop.warnings.map((w) => `- ⚠ ${w}`)] : []),
    ...(loop.problems.length > 0 ? ["", "Problems:", ...loop.problems.map((p) => `- ${p}`)] : []),
  ];
}
