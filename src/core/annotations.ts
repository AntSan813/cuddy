/**
 * Annotations (migration 0023): a pin he drops on any page, held for the
 * agent he sent it to to triage rather than filed as a task on drop: under the page's ticket when it has one,
 * on no ticket otherwise, for the agent to put where it belongs. The agent,
 * or he from the Side Panel or the Ticket page, triages each pending one
 * exactly once:
 *
 * - attach it to a task of its ticket (attachAnnotationToTask), or to one
 *   added for it (createTaskForAnnotation);
 * - or dismiss it, saying why (dismissAnnotation).
 *
 * Attaching is one transaction: the annotation names its task, his comment
 * and screenshots become his message on the task, and the task becomes his
 * (`source` human) with the annotation's pin when it had none. So a task
 * that carries his annotation is listed with his pins and tasks, and the
 * agent finishing it puts it in review (tasks.ts completeTask), never done.
 *
 * A pending annotation may wait to be delivered: `queued` holds the prompt
 * its explicit Send could not deliver (its session waited on a prompt, or
 * the send failed), for his Send now. Leaving pending drops that wait:
 * a triaged annotation has nothing left for its agent to do.
 *
 * Every function takes `{ db, now }`, as core/tasks.ts's do.
 */
import type { Database } from "bun:sqlite";
import { join } from "path";
import { CuddyError } from "../ui";
import { attachmentsJson, parseAnchor, parseAttachments } from "./annotation-fields";
import { captureDirOf, feedbackRootDir } from "./chrome-feedback-paths";
import type { AnnotationThreadAnchor, AnnotationThreadAttachment, AnnotationThreadKind } from "./chrome-protocol";
import { getDb } from "./db";
import { stripMarkdownInline } from "./markdown";
import { appendEvent, type Actor } from "./ledger/events";
import {
  freshId,
  getTask,
  insertTask,
  insertTaskMessage,
  isTicketTelemetryEnabled,
  recordTaskStatus,
  requireTaskRow,
  taskTitle,
  ticketRefOf,
  type Task,
  type TaskRow,
  type TaskStoreOptions,
} from "./tasks";

// ── Types ───────────────────────────────────────────────────────────────────

export const ANNOTATION_TRIAGE_STATES = ["pending", "attached", "dismissed"] as const;
export type AnnotationTriageState = (typeof ANNOTATION_TRIAGE_STATES)[number];
export const ANNOTATION_KINDS: readonly AnnotationThreadKind[] = ["element", "region", "note"];
export type AnnotationDeliveryState = "sent" | "queued";
/** Who triaged an annotation. */
export type TriageActor = "agent" | "human";

export interface Annotation {
  id: string;
  ticketSlug: string | null;
  /** The task it was attached to; null until then. */
  taskId: string | null;
  triageState: AnnotationTriageState;
  /** Why it was dismissed; null otherwise. */
  dismissReason: string | null;
  /** Who attached or dismissed it; null while pending. */
  triagedBy: TriageActor | null;
  kind: AnnotationThreadKind;
  /** The agent session it was sent to. */
  sessionId: string | null;
  pageUrl: string | null;
  pageKey: string | null;
  pageTitle: string;
  selector: string | null;
  targetText: string | null;
  /** Where its pin sits on the page; null for one with no page. */
  anchor: AnnotationThreadAnchor | null;
  /** What he wrote on it. */
  comment: string;
  /** Its screenshots, crop first, then viewport. */
  attachments: AnnotationThreadAttachment[];
  /** The brief its prompt names. */
  briefPath: string | null;
  /** "queued" while its prompt waits for his Send now. */
  deliveryState: AnnotationDeliveryState;
  queuedPrompt: string | null;
  createdAt: number;
  updatedAt: number;
}

interface AnnotationRow {
  id: string;
  ticket_slug: string | null;
  task_id: string | null;
  triage_state: AnnotationTriageState;
  dismiss_reason: string | null;
  triaged_by: TriageActor | null;
  kind: AnnotationThreadKind;
  session_id: string | null;
  page_url: string | null;
  page_key: string | null;
  page_title: string;
  selector: string | null;
  target_text: string | null;
  anchor_json: string | null;
  comment: string;
  attachments_json: string | null;
  brief_path: string | null;
  delivery_state: AnnotationDeliveryState;
  queued_prompt: string | null;
  created_at: number;
  updated_at: number;
}

function toAnnotation(row: AnnotationRow): Annotation {
  return {
    id: row.id,
    ticketSlug: row.ticket_slug,
    taskId: row.task_id,
    triageState: row.triage_state,
    dismissReason: row.dismiss_reason,
    triagedBy: row.triaged_by,
    kind: row.kind,
    sessionId: row.session_id,
    pageUrl: row.page_url,
    pageKey: row.page_key,
    pageTitle: row.page_title,
    selector: row.selector,
    targetText: row.target_text,
    anchor: row.anchor_json === null ? null : parseAnchor(row.anchor_json),
    comment: row.comment,
    attachments: parseAttachments(row.attachments_json),
    briefPath: row.brief_path,
    deliveryState: row.delivery_state,
    queuedPrompt: row.queued_prompt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function storeOf(opts: TaskStoreOptions): { db: Database; now: () => number } {
  return { db: opts.db ?? getDb(), now: opts.now ?? Date.now };
}

/** An id for a new annotation: `ann-` and 8 hex digits (12 in the rare case those are all taken). */
export function newAnnotationId(db: Database = getDb()): string {
  return freshId(db, "annotations", "ann", 4);
}

// ── Refusals ────────────────────────────────────────────────────────────────

/** The refusal for an id no annotation has. */
export const annotationNotFound = (rawId: string): CuddyError =>
  new CuddyError(`No annotation "${rawId.trim()}".`, "ANNOTATION_NOT_FOUND", {
    hint: "cuddy annotation list shows each pending annotation's id (--state all: every one).",
  });

/** Why `row` can't be triaged again, naming what happened to it. */
function alreadyTriaged(row: AnnotationRow): CuddyError {
  const what =
    row.triage_state === "attached"
      ? `attached${row.task_id ? ` to task ${row.task_id}` : ""}`
      : `${row.triage_state}${row.dismiss_reason ? ` ("${row.dismiss_reason}")` : ""}`;
  return new CuddyError(`Annotation ${row.id} is already ${what}: only a pending annotation can be attached or dismissed.`, "ANNOTATION_TRIAGED", {
    hint: row.task_id ? `Its comment is on task ${row.task_id}: cuddy task view ${row.task_id}.` : undefined,
  });
}

function requireRow(db: Database, rawId: string): AnnotationRow {
  const row = db.query("SELECT * FROM annotations WHERE id = ?").get(rawId.trim()) as AnnotationRow | null;
  if (!row) throw annotationNotFound(rawId);
  return row;
}

function requirePending(db: Database, rawId: string): AnnotationRow {
  const row = requireRow(db, rawId);
  if (row.triage_state !== "pending") throw alreadyTriaged(row);
  return row;
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** An annotation as a reader gets it: each screenshot with the file it is, to open from disk; its queued prompt left out. */
export type ListedAnnotation = Omit<Annotation, "attachments" | "queuedPrompt"> & { attachments: (AnnotationThreadAttachment & { path: string })[] };

export const listedAnnotation = ({ attachments, queuedPrompt: _prompt, ...a }: Annotation): ListedAnnotation => ({
  ...a,
  attachments: attachments.map((s) => ({ ...s, path: join(feedbackRootDir(), s.relPath) })),
});

export function getAnnotation(rawId: string, opts: TaskStoreOptions = {}): Annotation | null {
  const { db } = storeOf(opts);
  const row = db.query("SELECT * FROM annotations WHERE id = ?").get(rawId.trim()) as AnnotationRow | null;
  return row ? toAnnotation(row) : null;
}

export interface ListAnnotationsOptions {
  /** A ticket slug to match, `null` for unassigned annotations (`ticket_slug IS NULL`), or `undefined` for all. */
  ticketSlug?: string | null;
  /** Default pending; `all` for every state. */
  state?: AnnotationTriageState | "all";
  taskId?: string;
  limit?: number;
}

/** Annotations, oldest first: the order he dropped them, which is the order to triage them in. */
export function listAnnotations(filter: ListAnnotationsOptions = {}, opts: TaskStoreOptions = {}): Annotation[] {
  const { db } = storeOf(opts);
  const where: string[] = [];
  const params: string[] = [];
  const add = (clause: string, value: string) => {
    where.push(clause);
    params.push(value);
  };
  if (filter.ticketSlug === null) {
    where.push("ticket_slug IS NULL");
  } else {
    const ticketSlug = filter.ticketSlug?.trim();
    if (ticketSlug) add("ticket_slug = ?", ticketSlug);
  }
  const state = filter.state ?? "pending";
  if (state !== "all") add("triage_state = ?", state);
  if (filter.taskId) add("task_id = ?", filter.taskId.trim());
  const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.max(1, Math.floor(filter.limit)) : -1;
  const rows = db
    .query(`SELECT * FROM annotations${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
    .all(...params, limit) as AnnotationRow[];
  return rows.map(toAnnotation);
}

/**
 * The capture directories (their names under the capture root) the pruner
 * must keep for annotations: a pending one's screenshots, shown while it
 * waits, and a queued one's brief, which its prompt names.
 */
export function annotationCaptureDirs(opts: TaskStoreOptions = {}): Set<string> {
  const { db } = storeOf(opts);
  const rows = db
    .query("SELECT attachments_json, brief_path FROM annotations WHERE triage_state = 'pending' OR delivery_state = 'queued'")
    .all() as Pick<AnnotationRow, "attachments_json" | "brief_path">[];
  return new Set(
    rows.flatMap((r) => [
      ...parseAttachments(r.attachments_json).map((a) => a.relPath.split("/", 1)[0]!),
      ...(r.brief_path ? [captureDirOf(r.brief_path)].filter((d): d is string => d !== null) : []),
    ]),
  );
}

// ── Writing ─────────────────────────────────────────────────────────────────

export interface CreateAnnotationInput {
  /** One drawn beforehand with newAnnotationId, when its brief already names it; default a fresh one. */
  id?: string;
  ticketSlug?: string | null;
  /** Default element. */
  kind?: AnnotationThreadKind;
  sessionId?: string | null;
  pageUrl?: string | null;
  pageKey?: string | null;
  pageTitle?: string | null;
  selector?: string | null;
  targetText?: string | null;
  anchor?: AnnotationThreadAnchor | null;
  comment: string;
  attachments?: readonly AnnotationThreadAttachment[];
  briefPath?: string | null;
}

const blankToNull = (v: string | null | undefined): string | null => v?.trim() || null;

/** New pending annotations, every one or none, in one transaction. */
export function createAnnotations(inputs: readonly CreateAnnotationInput[], opts: TaskStoreOptions = {}): Annotation[] {
  const { db, now } = storeOf(opts);
  for (const input of inputs) {
    const kind = input.kind ?? "element";
    if (!ANNOTATION_KINDS.includes(kind)) {
      throw new CuddyError(`An annotation's kind is one of ${ANNOTATION_KINDS.join(", ")}, not "${String(kind)}".`, "INVALID_ANNOTATION", { field: "kind" });
    }
  }
  const at = now();
  const insert = db.query(
    `INSERT INTO annotations
       (id, ticket_slug, task_id, triage_state, kind, session_id, page_url, page_key, page_title, selector, target_text,
        anchor_json, comment, attachments_json, brief_path, delivery_state, created_at, updated_at)
     VALUES (?, ?, NULL, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?)`,
  );
  const ids = db.transaction(() =>
    inputs.map((input) => {
      const id = input.id ?? newAnnotationId(db);
      insert.run(
        id,
        blankToNull(input.ticketSlug),
        input.kind ?? "element",
        blankToNull(input.sessionId),
        blankToNull(input.pageUrl),
        blankToNull(input.pageKey),
        input.pageTitle?.trim() ?? "",
        blankToNull(input.selector),
        blankToNull(input.targetText),
        input.anchor ? JSON.stringify(input.anchor) : null,
        input.comment.trim(),
        attachmentsJson(input.attachments),
        blankToNull(input.briefPath),
        at,
        at,
      );
      return id;
    }),
  ).immediate();
  return ids.map((id) => getAnnotation(id, { db })!);
}

/** One new pending annotation. */
export function createAnnotation(input: CreateAnnotationInput, opts: TaskStoreOptions = {}): Annotation {
  return createAnnotations([input], opts)[0]!;
}

/** What attaching an annotation leaves: the annotation, and the task it is now part of. */
export interface AnnotationAttached {
  annotation: Annotation;
  task: Task;
}

/** The pin columns a task takes from an annotation it carries, when it has none of its own. */
const PIN_COLUMNS = ["kind", "page_url", "page_key", "page_title", "selector", "target_text", "anchor_json"] as const;

/** How a triage changed an annotation, as its `annotation.triaged` event says. */
export type AnnotationTriage = "attach" | "create_task" | "dismiss";

const actorOfTriage = (by: TriageActor): Actor => (by === "agent" ? "agent" : "you");

/**
 * Record annotation `ann`'s triage on `db`, inside the transaction that
 * makes it: which annotation, how, by whom, onto which task. Never his
 * comment or the reason it was dismissed: insights read it.
 */
function recordTriage(db: Database, ann: AnnotationRow, action: AnnotationTriage, by: TriageActor, taskId: string | null, ticketSlug: string | null, at: number): void {
  const ref = ticketRefOf(db, ticketSlug);
  if (!isTicketTelemetryEnabled(db, ref.ticket_id)) return;
  appendEvent(
    { kind: "annotation.triaged", actor: actorOfTriage(by), at, ...ref, data: { annotationId: ann.id, action, triagedBy: by, taskId } },
    db,
  );
}

/**
 * Attach pending `ann` to `task`, on `db` inside its caller's transaction:
 * the annotation names the task; his comment and screenshots become his
 * message on it; and the task becomes his, takes the annotation's pin when
 * it has none, and is open again if it was finished, since what he says on
 * it is work still to do. Its triage (`action`), and the task's reopening
 * when it was finished, are written as events in the same transaction.
 */
function attachRow(db: Database, ann: AnnotationRow, task: TaskRow, by: TriageActor, at: number, action: AnnotationTriage): void {
  if (ann.ticket_slug && task.ticket_slug && ann.ticket_slug !== task.ticket_slug) {
    throw new CuddyError(`Annotation ${ann.id} is ticket ${ann.ticket_slug}'s, and task ${task.id} is ticket ${task.ticket_slug}'s.`, "ANNOTATION_TICKET_MISMATCH", {
      hint: `Attach it to a task of ${ann.ticket_slug}, or add one for it: cuddy task add "<title>" --annotation ${ann.id}.`,
    });
  }
  db.query(
    `UPDATE annotations SET task_id = ?, triage_state = 'attached', dismiss_reason = NULL, triaged_by = ?, delivery_state = 'sent', queued_prompt = NULL,
            updated_at = ?
      WHERE id = ?`,
  ).run(task.id, by, at, ann.id);
  insertTaskMessage(db, task.id, {
    author: "user",
    body: ann.comment.trim() || `Annotation ${ann.id}`,
    authorLabel: `via annotation ${ann.id}`,
    attachments: parseAttachments(ann.attachments_json),
    at,
  });
  const hasSpatialPin = task.kind === "element" || task.kind === "region";
  const takesPin = ann.page_url !== null && (ann.kind === "element" || ann.kind === "region") && !hasSpatialPin;
  const set: Record<string, string | number | null> = {
    updated_at: at,
    ...(task.source === "agent" ? { source: "human" } : {}),
    ...(task.ticket_slug === null && ann.ticket_slug !== null ? { ticket_slug: ann.ticket_slug } : {}),
    ...(task.status === "done" || task.status === "review" ? { status: "todo", resolved_at: null } : {}),
    ...(task.session_id === null && ann.session_id !== null ? { session_id: ann.session_id } : {}),
    ...(takesPin ? Object.fromEntries(PIN_COLUMNS.map((c) => [c, ann[c]])) : {}),
  };
  const columns = Object.keys(set);
  db.query(`UPDATE tasks SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...columns.map((c) => set[c] ?? null), task.id);
  const after = { ...task, ...set } as TaskRow;
  // A finished task he annotates is open again: that is a move of its own, as any other is.
  recordTaskStatus(db, task, after, actorOfTriage(by), at);
  recordTriage(db, ann, action, by, task.id, after.ticket_slug, at);
}

/** Attach pending annotation `annotationId` to task `taskId` (see attachRow), in one transaction, as `by` does it. */
export function attachAnnotationToTask(annotationId: string, taskId: string, by: TriageActor = "human", opts: TaskStoreOptions = {}): AnnotationAttached {
  const { db, now } = storeOf(opts);
  const at = now();
  const ids = db.transaction(() => {
    const ann = requirePending(db, annotationId);
    const task = requireTaskRow(db, taskId);
    attachRow(db, ann, task, by, at, "attach");
    return { annotationId: ann.id, taskId: task.id };
  }).immediate();
  return { annotation: getAnnotation(ids.annotationId, { db })!, task: getTask(ids.taskId, { db })! };
}

export interface CreateTaskForAnnotationInput {
  /** Default: from his comment, else what he pinned. */
  title?: string | null;
  /** Default: the annotation's ticket. */
  ticketSlug?: string | null;
  /** Said on the new task after his comment, by whoever adds it, when not blank. */
  body?: string | null;
  /** Who adds it. Default human. */
  by?: TriageActor;
  /** The loop step it goes on; default none. Its caller checks the loop has it. */
  loopStepId?: string | null;
}

/**
 * A new task for pending annotation `annotationId`, with the annotation
 * attached, in one transaction: his (`source` human) whoever adds it, since
 * what it is for is what he asked.
 */
export function createTaskForAnnotation(annotationId: string, input: CreateTaskForAnnotationInput = {}, opts: TaskStoreOptions = {}): AnnotationAttached {
  const { db, now } = storeOf(opts);
  const at = now();
  const ids = db.transaction(() => {
    const ann = requirePending(db, annotationId);
    const title = input.title?.trim() || taskTitle([stripMarkdownInline(ann.comment), ann.target_text, ann.page_title], `Annotation ${ann.id}`);
    const taskId = insertTask(db, { ticketSlug: input.ticketSlug?.trim() || ann.ticket_slug, title, source: "human", loopStepId: input.loopStepId ?? null }, at);
    const by = input.by ?? "human";
    attachRow(db, ann, requireTaskRow(db, taskId), by, at, "create_task");
    const body = input.body?.trim();
    if (body) insertTaskMessage(db, taskId, { author: by === "agent" ? "agent" : "user", body, at });
    return { annotationId: ann.id, taskId };
  }).immediate();
  return { annotation: getAnnotation(ids.annotationId, { db })!, task: getTask(ids.taskId, { db })! };
}

/** Dismiss pending annotation `annotationId`, saying why, as `by` does it. */
export function dismissAnnotation(annotationId: string, reason: string, by: TriageActor = "human", opts: TaskStoreOptions = {}): Annotation {
  const why = reason.trim();
  if (!why) throw new CuddyError("Say why the annotation is dismissed.", "INVALID_ANNOTATION", { field: "reason" });
  const { db, now } = storeOf(opts);
  const at = now();
  const id = db.transaction(() => {
    const ann = requirePending(db, annotationId);
    db.query(
      `UPDATE annotations SET triage_state = 'dismissed', dismiss_reason = ?, triaged_by = ?, delivery_state = 'sent', queued_prompt = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(why, by, at, ann.id);
    recordTriage(db, ann, "dismiss", by, null, ann.ticket_slug, at);
    return ann.id;
  }).immediate();
  return getAnnotation(id, { db })!;
}

/**
 * Keep `prompt` on each of the annotations `ids` still pending, queued for
 * his Send now, in one transaction; those queued. One triaged while
 * its Send was trying (its agent read it some other way) has nothing left to
 * deliver and is passed by; an id no annotation has is refused, writing none.
 */
export function markAnnotationQueued(ids: readonly string[], prompt: string, opts: TaskStoreOptions = {}): Annotation[] {
  const { db, now } = storeOf(opts);
  const at = now();
  const update = db.query("UPDATE annotations SET delivery_state = 'queued', queued_prompt = ?, updated_at = ? WHERE id = ?");
  const marked = db.transaction(() =>
    ids.flatMap((rawId) => {
      const ann = requireRow(db, rawId);
      if (ann.triage_state !== "pending") return [];
      update.run(prompt, at, ann.id);
      return [ann.id];
    }),
  ).immediate();
  return marked.map((id) => getAnnotation(id, { db })!);
}

/** Every annotation queued with `prompt` (one Send's pins) is sent: no longer queued. Their ids. */
export function markAnnotationDelivered(prompt: string, opts: TaskStoreOptions = {}): string[] {
  const { db, now } = storeOf(opts);
  const at = now();
  return db.transaction(() => {
    const ids = (db.query("SELECT id FROM annotations WHERE delivery_state = 'queued' AND queued_prompt = ? ORDER BY created_at, rowid").all(prompt) as { id: string }[]).map((r) => r.id);
    db.query("UPDATE annotations SET delivery_state = 'sent', queued_prompt = NULL, updated_at = ? WHERE delivery_state = 'queued' AND queued_prompt = ?").run(at, prompt);
    return ids;
  }).immediate();
}

/** Delete it. False when there was no such annotation. */
export function deleteAnnotation(annotationId: string, opts: TaskStoreOptions = {}): boolean {
  const { db } = storeOf(opts);
  return db.query("DELETE FROM annotations WHERE id = ?").run(annotationId.trim()).changes > 0;
}
