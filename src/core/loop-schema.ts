/**
 * A ticket's dev loop, as values: a step's definition, where a step stands,
 * the loop as a person or an agent reads it, a change to the graph, and
 * evidence attached to a step. No step is a gate, and none repeats in rounds.
 *
 * A leaf on purpose: types and pure checks only. The loop store
 * (loop.ts), the verbs, and the Chrome protocol (chrome-protocol.ts, which
 * the extension imports) all hold their values to these, and the extension
 * must not load the ledger with them.
 */

/** `work` is a step of the work; `handoff` ends the loop (a change's Ship, a findings ticket's Report). */
export type LoopNodeKind = "work" | "handoff";
export const LOOP_NODE_KINDS: readonly LoopNodeKind[] = ["work", "handoff"];
/** Who put a step in the graph: the default loop, the agent or him. */
export type LoopNodeSource = "default" | "agent" | "human";
/** Who made a change to the loop, as a task's `source` says it. */
export type LoopActor = "agent" | "human";
/**
 * `not-needed`: still pending when the loop was handed off, so the work
 * finished without it.
 */
export type LoopNodeState = "pending" | "active" | "done" | "skipped" | "not-needed";
export const LOOP_EVIDENCE_KINDS = ["tests", "review", "ci", "pr", "manual"] as const;
export type LoopEvidenceKind = (typeof LOOP_EVIDENCE_KINDS)[number];
/** `active`: work recorded with no verdict yet (a draft, a run still going). */
export const LOOP_EVIDENCE_STATES = ["missing", "passed", "failed", "active"] as const;
export type LoopEvidenceState = (typeof LOOP_EVIDENCE_STATES)[number];

/** The loops cuddy starts a ticket with: a change's, or a findings ticket's (tickets.deliverable). */
export type LoopProfile = "change" | "findings";
export const LOOP_PROFILES: readonly LoopProfile[] = ["change", "findings"];

/** What says a step's work holds up: a test run, a review, CI, the pull request, or a person's word. */
export interface LoopNodeEvidence {
  kind: LoopEvidenceKind;
  state: LoopEvidenceState;
  summary?: string;
  /** A path or URL holding the evidence itself. */
  artifact?: string;
  /** Epoch ms. */
  updatedAt?: number;
  /**
   * `machine`: read from cuddy.db's own records (a ticket's pull requests),
   * claimed by no one. When the machine has evidence for a step, nothing
   * attached replaces it.
   */
  source: "machine" | "agent" | "human";
}

/** Evidence as it is attached: who attached it and when are the event's own. */
export interface LoopEvidenceInput {
  kind: LoopEvidenceKind;
  state: LoopEvidenceState;
  summary?: string;
  artifact?: string;
}

export interface LoopNodeDef {
  /** A short slug, `[a-z0-9_-]`, at most 48 characters. */
  id: string;
  label: string;
  kind: LoopNodeKind;
  /** The steps that come before it. Empty for the first. */
  after: string[];
  /** The evidence that says its work holds up, when it has a kind of its own. */
  evidenceKind?: LoopEvidenceKind;
  source: LoopNodeSource;
}

/** A step's linked tasks: those of its ticket whose `loopStepId` names it. */
export interface LoopTaskCounts {
  total: number;
  /** Not done: todo, doing or review. */
  open: number;
  /** doing. */
  inProgress: number;
  /** Blocked, whatever their status. */
  blocked: number;
  done: number;
}

export interface LoopNodeSnapshot extends LoopNodeDef {
  state: LoopNodeState;
  /** Epoch ms of the latest start. */
  enteredAt?: number;
  completedAt?: number;
  note?: string;
  skipReason?: string;
  skippedBy?: LoopActor;
  evidence?: LoopNodeEvidence;
  taskCounts: LoopTaskCounts;
}

/** A ticket's loop as it stands: what `cuddy loop view --json` prints and the Side Panel draws. */
export interface LoopSnapshot {
  version: 1;
  ticketSlug: string;
  /** Bumped by every change to the graph itself (an amend), never by progress through it. */
  revision: number;
  profile: LoopProfile;
  activeStepId: string | null;
  /** In topological order. */
  nodes: LoopNodeSnapshot[];
  /** What a person should know: failing evidence on a step done, or behind the step under way. */
  warnings: string[];
  /** Events that could not be used, with why. */
  problems: string[];
}

/** One change to the graph itself; an amend carries several, applied together or not at all. */
export type LoopAmendOp =
  | {
      op: "add_step";
      step: { id: string; label: string; kind: LoopNodeKind; after: string[]; evidenceKind?: LoopEvidenceKind };
      /** Existing steps it goes ahead of: each stops waiting on `step.after` and waits on it instead. */
      before?: string[];
    }
  | { op: "remove_step"; id: string }
  | { op: "set_deps"; id: string; after: string[] }
  | { op: "rename_step"; id: string; label: string };

// ── Checks ──────────────────────────────────────────────────────────────────

/** A value read, or why it could not be. */
export type Read<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): Read<T> => ({ ok: true, value });
const no = <T>(error: string): Read<T> => ({ ok: false, error });

const RESERVED_STEP_IDS = new Set(["__proto__", "constructor", "prototype", "tostring", "valueof", "hasownproperty"]);
const STEP_ID = /^[a-z0-9_-]{1,48}$/;
export const LOOP_LABEL_MAX = 60;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

/**
 * A step's id: what a step is named by, and what a task records as the step
 * it belongs to. A slug, never an object's own key (`__proto__`), so it can
 * key a record safely.
 */
export function readStepId(v: unknown, what = "A step id"): Read<string> {
  if (typeof v !== "string" || !STEP_ID.test(v)) return no(`${what} is 1 to 48 lower-case letters, digits, _ or -, not ${JSON.stringify(v)}.`);
  if (RESERVED_STEP_IDS.has(v.toLowerCase())) return no(`${what} can't be "${v}".`);
  return ok(v);
}

/** A step's label: one line of text, trimmed, at most LOOP_LABEL_MAX characters. */
export function readStepLabel(v: unknown): Read<string> {
  const label = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!label) return no("A step needs a label.");
  if (label.length > LOOP_LABEL_MAX) return no(`A step's label is at most ${LOOP_LABEL_MAX} characters.`);
  return ok(label);
}

function readStepIds(v: unknown, what: string): Read<string[]> {
  if (!Array.isArray(v)) return no(`${what} is a list of step ids.`);
  const ids: string[] = [];
  for (const raw of v) {
    const id = readStepId(raw, `Each of ${what}`);
    if (!id.ok) return id;
    ids.push(id.value);
  }
  return ok(ids);
}

/** A step's definition, as an `init` event or a loop's own default holds it. */
export function readNodeDef(v: unknown): Read<LoopNodeDef> {
  if (!isObject(v)) return no("A step is an object.");
  const id = readStepId(v.id);
  if (!id.ok) return id;
  const label = readStepLabel(v.label);
  if (!label.ok) return label;
  if (!oneOf(LOOP_NODE_KINDS, v.kind)) return no(`Step \`${id.value}\`'s kind is work or handoff.`);
  const after = readStepIds(v.after, `\`${id.value}\`'s after`);
  if (!after.ok) return after;
  if (v.evidenceKind !== undefined && !oneOf(LOOP_EVIDENCE_KINDS, v.evidenceKind)) return no(`Step \`${id.value}\`'s evidence kind is one of ${LOOP_EVIDENCE_KINDS.join(", ")}.`);
  if (!oneOf(["default", "agent", "human"] as const, v.source)) return no(`Step \`${id.value}\`'s source is default, agent or human.`);
  return ok({ id: id.value, label: label.value, kind: v.kind, after: after.value, ...(v.evidenceKind ? { evidenceKind: v.evidenceKind } : {}), source: v.source });
}

/** One change to the graph: never a `source`, which only the write decides. */
export function readAmendOp(v: unknown): Read<LoopAmendOp> {
  if (!isObject(v)) return no("Each op is an object with an `op`.");
  switch (v.op) {
    case "add_step": {
      if (!isObject(v.step)) return no("add_step takes a `step`: its id, label, kind and after.");
      const id = readStepId(v.step.id);
      if (!id.ok) return id;
      const label = readStepLabel(v.step.label);
      if (!label.ok) return label;
      const kind = v.step.kind ?? "work";
      if (!oneOf(LOOP_NODE_KINDS, kind)) return no(`Step \`${id.value}\`'s kind is work or handoff.`);
      const after = readStepIds(v.step.after, `\`${id.value}\`'s after`);
      if (!after.ok) return after;
      const evidenceKind = v.step.evidenceKind;
      if (evidenceKind !== undefined && !oneOf(LOOP_EVIDENCE_KINDS, evidenceKind)) return no(`Step \`${id.value}\`'s evidence kind is one of ${LOOP_EVIDENCE_KINDS.join(", ")}.`);
      const before = v.before === undefined ? ok([] as string[]) : readStepIds(v.before, "before");
      if (!before.ok) return before;
      return ok({
        op: "add_step",
        step: { id: id.value, label: label.value, kind, after: after.value, ...(evidenceKind ? { evidenceKind } : {}) },
        ...(before.value.length > 0 ? { before: before.value } : {}),
      });
    }
    case "remove_step": {
      const id = readStepId(v.id);
      return id.ok ? ok({ op: "remove_step", id: id.value }) : id;
    }
    case "set_deps": {
      const id = readStepId(v.id);
      if (!id.ok) return id;
      const after = readStepIds(v.after, `\`${id.value}\`'s after`);
      return after.ok ? ok({ op: "set_deps", id: id.value, after: after.value }) : after;
    }
    case "rename_step": {
      const id = readStepId(v.id);
      if (!id.ok) return id;
      const label = readStepLabel(v.label);
      return label.ok ? ok({ op: "rename_step", id: id.value, label: label.value }) : label;
    }
    default:
      return no(`An op is add_step, remove_step, set_deps or rename_step, not ${JSON.stringify(v.op)}.`);
  }
}

/** Every op of an amend, or why one isn't. At least one. */
export function readAmendOps(v: unknown): Read<LoopAmendOp[]> {
  if (!Array.isArray(v) || v.length === 0) return no("An amend takes a list of one op or more.");
  const ops: LoopAmendOp[] = [];
  for (const [i, raw] of v.entries()) {
    const op = readAmendOp(raw);
    if (!op.ok) return no(`Op ${i + 1}: ${op.error}`);
    ops.push(op.value);
  }
  return ok(ops);
}

/** Evidence as someone attaches it. */
export function readEvidenceInput(v: unknown): Read<LoopEvidenceInput> {
  if (!isObject(v)) return no("Evidence is an object: its kind and state.");
  if (!oneOf(LOOP_EVIDENCE_KINDS, v.kind)) return no(`Evidence's kind is one of ${LOOP_EVIDENCE_KINDS.join(", ")}.`);
  if (!oneOf(LOOP_EVIDENCE_STATES, v.state)) return no(`Evidence's state is one of ${LOOP_EVIDENCE_STATES.join(", ")}.`);
  const text = (k: "summary" | "artifact") => (typeof v[k] === "string" && (v[k] as string).trim() ? { [k]: (v[k] as string).trim() } : {});
  return ok({ kind: v.kind, state: v.state, ...text("summary"), ...text("artifact") });
}
