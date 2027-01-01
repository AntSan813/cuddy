/**
 * Insights: what cuddy.db says about how the work went over the
 * last 7, 30 or 90 days, for the Extension's Insights view, and one
 * ticket's work on one time axis for its full-tab Ticket view.
 *
 * Two tiers of source, both content-free:
 * - Tier 0, always on: runs, the `run.blocked` stops the watcher saw, the
 *   `task.status` and `annotation.triaged` events (core/tasks.ts,
 *   core/annotations.ts) and loop_events, replayed (core/loop.ts).
 * - Tier 1, only when he turns it on: tool_calls (core/telemetry.ts).
 *
 * Every number is counted from rows, never estimated, and a lead is a
 * fixed rule whose threshold the data crossed (LEAD_RULES): with little
 * data there are none. Reads only: the SQL is at the edges (read*), and
 * each figure is a pure function of the rows read.
 */
import type { Database } from "bun:sqlite";
import { CuddyError } from "../ui";
import {
  INSIGHTS_RANGE_DAYS,
  parseHarnessFeaturesPatch,
  type ChromeInsightsAttentionRow,
  type ChromeInsightsLead,
  type ChromeInsightsLoopStage,
  type ChromeInsightsSnapshot,
  type ChromeInsightsToolRow,
  type ChromeTicketTimelineItem,
  type ChromeTicketTimelineKind,
  type InsightsRangeDays,
} from "./chrome-protocol";
import { getDb } from "./db";
import type { HarnessId } from "./harness-id";
import { actorOf, dataOf, type Actor } from "./ledger/events";
import { descendants, eventOf, foldLoopEvents, profileOf, type LoopEventRow, type LoopStepObserver, type LoopState } from "./loop";
import { FINISHED_TASK_STATUSES } from "./tasks";
import { isTelemetryEnabled, telemetrySettings } from "./telemetry";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * The longest a stop with nothing closing it counts for: no `run.unblocked`
 * or `run.ended` after it. A live run's watcher writes one within a minute
 * of the stop ending, so one missing a day later is a watcher that wasn't
 * running, not a day of waiting.
 */
export const OPEN_BLOCK_CAP_MS = DAY_MS;

/** Harnesses whose terminal says when they are blocked (hc's status): only their stops are seen, so only theirs are counted. */
export const STATUS_HARNESSES: readonly HarnessId[] = ["claude", "agy"];
/** Harnesses whose transcripts cuddy reads (core/transcripts/readers). */
export const TRANSCRIPT_HARNESSES: readonly HarnessId[] = ["claude", "codex"];

/** The thresholds a lead needs crossed. Below any of them, the data says too little and no lead is made. */
export const LEAD_RULES = {
  toolMinCalls: 5,
  toolRefusalRate: 0.25,
  loopSkips: 3,
  tasksReopened: 3,
  blockedMinSpans: 2,
  blockedAvgMs: 10 * MINUTE_MS,
  runsWithoutAdoption: 3,
} as const;

export const MAX_LEADS = 5;

/** The rows a figure is counted from: at or after `since`, at or before `now`, of `project` (null: every project). */
interface Window {
  since: number;
  now: number;
  project: string | null;
}

const params = (w: Window) => ({ $since: w.since, $now: w.now, $project: w.project });

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : Math.round(values.reduce((a, b) => a + b, 0) / values.length));

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** The value seen most often, ties to the first in sort order; null for none. */
function mostCommon(values: readonly (string | null)[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b))[0]?.[0] ?? null;
}

// ── Stops for him: run.blocked to what ends it ──────────────────────────────

/** A run's `run.blocked`, `run.unblocked` and `run.ended` events, as blockedSpansOf reads them. */
export interface BlockEventRow {
  run_id: number;
  kind: string;
  at: number;
  project: string | null;
  blocked_kind: string | null;
  /** The run's own end, for a stop no event closes. */
  run_ended_at: number | null;
}

/** One stop for him: from a `run.blocked` to the next event of its run that ends it. */
export interface BlockedSpan {
  runId: number;
  project: string | null;
  /** The blocked kind hc gave (permission, question, auth); `unknown` when it gave none. */
  kind: string;
  start: number;
  end: number;
  /** Nothing has ended it yet: no closing event, and its run is live. */
  open: boolean;
}

/**
 * Pair each `run.blocked` with what ended it, per run, in the order the
 * events happened (`rows` sorted by run, time, id): the run's next
 * `run.unblocked` or `run.ended`, or its next `run.blocked`, a new prompt
 * that ends this one's wait and starts its own. A stop nothing closed ends
 * at its run's end, else now, and counts for at most OPEN_BLOCK_CAP_MS.
 */
export function blockedSpansOf(rows: readonly BlockEventRow[], now: number): BlockedSpan[] {
  return [...groupBy(rows, (r) => String(r.run_id)).values()].flatMap((runRows) => {
    const spans: BlockedSpan[] = [];
    let open: Omit<BlockedSpan, "end" | "open"> | null = null;
    for (const r of runRows) {
      if (open) spans.push({ ...open, end: Math.max(open.start, r.at), open: false });
      open = r.kind === "run.blocked" ? { runId: r.run_id, project: r.project, kind: r.blocked_kind ?? "unknown", start: r.at } : null;
    }
    if (open) {
      const runEnd = runRows[0]!.run_ended_at;
      spans.push({ ...open, end: Math.max(open.start, Math.min(runEnd ?? now, now, open.start + OPEN_BLOCK_CAP_MS)), open: runEnd === null });
    }
    return spans;
  });
}

const BLOCK_EVENT_SQL = `SELECT e.run_id, e.kind, e.at, e.project, json_extract(e.data, '$.blockedKind') AS blocked_kind, r.ended_at AS run_ended_at
  FROM events e LEFT JOIN runs r ON r.id = e.run_id
 WHERE e.kind IN ('run.blocked', 'run.unblocked', 'run.ended') AND e.run_id IN (%RUNS%)
 ORDER BY e.run_id, e.at, e.id`;

/** The stops that began in the window, each paired with what ended it (possibly after the window), excluding muted runs. */
function readBlockedSpans(db: Database, w: Window, muted: MutedScope): BlockedSpan[] {
  const runs = `SELECT run_id FROM events WHERE kind = 'run.blocked' AND run_id IS NOT NULL AND at BETWEEN $since AND $now AND ($project IS NULL OR project = $project)`;
  const rows = (db.query(BLOCK_EVENT_SQL.replace("%RUNS%", runs)).all(params(w)) as BlockEventRow[]).filter(
    (r) => !muted.runIds.has(r.run_id),
  );
  return blockedSpansOf(rows, w.now).filter((s) => s.start >= w.since && s.start <= w.now);
}

/** Spans grouped by `keyOf`, each group's count, total and mean, the largest total first. */
function attentionBy(spans: readonly BlockedSpan[], keyOf: (s: BlockedSpan) => string): (ChromeInsightsAttentionRow & { key: string })[] {
  return [...groupBy(spans, keyOf)]
    .map(([key, group]) => {
      const totalMs = group.reduce((sum, s) => sum + (s.end - s.start), 0);
      return { key, count: group.length, totalMs, avgMs: Math.round(totalMs / group.length) };
    })
    .sort((a, b) => b.totalMs - a.totalMs || a.key.localeCompare(b.key));
}

// ── Tool calls (Tier 1) ─────────────────────────────────────────────────────

export interface ToolCallRow {
  tool: string;
  surface: string;
  ok: number;
  code: string | null;
  field: string | null;
  duration_ms: number;
}

/** Each tool on each surface: its calls and refusals, the refusal code and field seen most, and its mean duration; the most refused first. */
export function toolFrictionRows(rows: readonly ToolCallRow[]): ChromeInsightsToolRow[] {
  return [...groupBy(rows, (r) => `${r.surface}\u0000${r.tool}`).values()]
    .map((calls): ChromeInsightsToolRow => {
      const refused = calls.filter((c) => c.ok === 0);
      return {
        tool: calls[0]!.tool,
        surface: calls[0]!.surface,
        calls: calls.length,
        refusals: refused.length,
        topCode: mostCommon(refused.map((c) => c.code)),
        topField: mostCommon(refused.map((c) => c.field)),
        avgDurationMs: mean(calls.map((c) => c.duration_ms)) ?? 0,
      };
    })
    .sort((a, b) => b.refusals - a.refusals || b.calls - a.calls || a.tool.localeCompare(b.tool) || a.surface.localeCompare(b.surface));
}

// ── Tasks ───────────────────────────────────────────────────────────────────

const FINISHED: ReadonlySet<string> = FINISHED_TASK_STATUSES;

/** What one `task.status` move was: a finish (into review or done), a reopen (out of them), or neither. */
export function taskMoveOf(from: unknown, to: unknown): "completed" | "reopened" | null {
  if (typeof from !== "string" || typeof to !== "string") return null;
  if (!FINISHED.has(from) && FINISHED.has(to)) return "completed";
  if (FINISHED.has(from) && !FINISHED.has(to)) return "reopened";
  return null;
}

// ── The loop, replayed ──────────────────────────────────────────────────────

/** A loop_events row with its ticket's deliverable, which picks the loop a ticket with no `init` starts from. */
export type LoopReplayRow = LoopEventRow & { deliverable: string | null };

/** Whether the loop's hand-off stands done: the work handed over. */
const handedOff = (s: LoopState): boolean => s.nodes.some((n) => n.kind === "handoff" && s.runs[n.id]?.state === "done");

/** Whether entering `id` goes back: a step after it in the graph had been worked on (entered, or done) already. */
const goesBack = (before: LoopState, id: string): boolean =>
  [...descendants(before.nodes, id)].some((d) => before.runs[d]?.state === "done" || before.runs[d]?.enteredAt !== undefined);

/** A ticket's loop events folded as core/loop.ts folds them, `observe` hearing each change; rows that don't read as events are passed by, as the fold passes them. */
function replayTicket(rows: readonly LoopReplayRow[], observe: LoopStepObserver): void {
  const events = rows.flatMap((r) => {
    const read = eventOf(r);
    return read.ok ? [read.value] : [];
  });
  foldLoopEvents(events, profileOf(rows[0]?.deliverable), [], observe);
}

/** A span of time a ticket's hand-off stood done: from its completion to the change that reopened the work, or still (null). */
export interface Interval {
  start: number;
  end: number | null;
}

/**
 * Replay every ticket's loop (rows sorted by ticket, then id) and count,
 * per step, what happened in [since, now]: passes begun (entries), passes
 * gone back to (backwardReturns), completions and skips, and how long each
 * pass lasted, from the event that entered the step to the one that made
 * it no longer the step under way (completed, skipped, left for another, or
 * amended away), counted in the range it ended. Measured between events,
 * never from a snapshot's enteredAt. Also each ticket's hand-off intervals.
 */
export function replayLoopRework(rows: readonly LoopReplayRow[], since: number, now: number): { stages: ChromeInsightsLoopStage[]; handoffs: Map<string, Interval[]> } {
  const inRange = (at: number) => at >= since && at <= now;
  const tallies = new Map<string, { entries: number; completions: number; skips: number; backwardReturns: number; durations: number[] }>();
  const tally = (id: string) => {
    if (!tallies.has(id)) tallies.set(id, { entries: 0, completions: 0, skips: 0, backwardReturns: 0, durations: [] });
    return tallies.get(id)!;
  };
  const handoffs = new Map<string, Interval[]>();
  for (const [slug, ticketRows] of groupBy(rows, (r) => r.ticket_slug)) {
    const enteredAt = new Map<string, number>();
    const intervals: Interval[] = [];
    replayTicket(ticketRows, (before, event, after) => {
      const at = event.at;
      if (before.active !== null && before.active !== after.active) {
        const start = enteredAt.get(before.active);
        if (start !== undefined && inRange(at)) tally(before.active).durations.push(at - start);
        enteredAt.delete(before.active);
      }
      if (event.type === "enter" && before.active !== event.id && after.active === event.id) {
        enteredAt.set(event.id, at);
        if (inRange(at)) {
          const t = tally(event.id);
          t.entries++;
          if (goesBack(before, event.id)) t.backwardReturns++;
        }
      }
      if (event.type === "complete" && before.runs[event.id]?.state !== "done" && after.runs[event.id]?.state === "done" && inRange(at)) tally(event.id).completions++;
      if (event.type === "skip" && inRange(at)) tally(event.id).skips++;
      if (!handedOff(before) && handedOff(after)) intervals.push({ start: at, end: null });
      if (handedOff(before) && !handedOff(after)) intervals[intervals.length - 1]!.end = at;
    });
    handoffs.set(slug, intervals);
  }
  const stages = [...tallies].map(([stepId, t]) => ({
    stepId,
    entries: t.entries,
    completions: t.completions,
    skips: t.skips,
    backwardReturns: t.backwardReturns,
    avgDurationMs: mean(t.durations),
  }));
  return { stages, handoffs };
}

/** Annotations dropped on a ticket while its hand-off stood done: work he found after it was handed over. */
export function postHandoffCount(annotations: readonly { ticket_slug: string; created_at: number }[], handoffs: ReadonlyMap<string, readonly Interval[]>): number {
  return annotations.filter((a) => (handoffs.get(a.ticket_slug) ?? []).some((i) => a.created_at >= i.start && (i.end === null || a.created_at < i.end))).length;
}

// ── Leads ───────────────────────────────────────────────────────────────────

/** Milliseconds as a person reads a wait: minutes under an hour, else hours. */
export function formatDuration(ms: number): string {
  return ms < HOUR_MS ? `${Math.round(ms / MINUTE_MS)} min` : `${(ms / HOUR_MS).toFixed(1)} h`;
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`;
const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;

export interface LeadInputs {
  tools: readonly ChromeInsightsToolRow[];
  stages: readonly ChromeInsightsLoopStage[];
  tasksReopened: number;
  spans: readonly BlockedSpan[];
  /** Finished runs in the range that added or moved no task and changed no loop step, of how many finished. */
  unadopted: { runs: number; of: number };
}

/**
 * The leads the data supports, each one of LEAD_RULES' fixed rules whose
 * threshold it crossed, warnings first, at most MAX_LEADS. None when the
 * data is too thin for any rule: a lead is never made up to fill the list.
 */
export function leadsOf(i: LeadInputs): ChromeInsightsLead[] {
  const R = LEAD_RULES;
  const toolLeads = i.tools
    .filter((t) => t.calls >= R.toolMinCalls && t.refusals / t.calls >= R.toolRefusalRate)
    .map((t): ChromeInsightsLead => {
      const rate = t.refusals / t.calls;
      const why = t.topCode ? `, most often ${t.topCode}${t.topField ? ` on ${t.topField}` : ""}` : "";
      return {
        id: `tool-refusals:${t.surface}:${t.tool}`,
        severity: "warn",
        title: `${t.tool} was refused in ${percent(rate)} of its calls`,
        detail: `${t.refusals} of ${t.calls} ${t.surface === "mcp" ? "agent tool" : "command-line"} calls were refused${why}.`,
        targetHint: t.tool,
        metric: rate,
      };
    })
    .sort((a, b) => b.metric - a.metric || a.id.localeCompare(b.id));
  const reopened: ChromeInsightsLead[] =
    i.tasksReopened >= R.tasksReopened
      ? [
          {
            id: "tasks-reopened",
            severity: "warn",
            title: `Finished tasks were reopened ${times(i.tasksReopened)}`,
            detail: `Tasks went from review or done back to open ${times(i.tasksReopened)} in this range.`,
            targetHint: null,
            metric: i.tasksReopened,
          },
        ]
      : [];
  const totalBlocked = i.spans.reduce((sum, s) => sum + (s.end - s.start), 0);
  const avgBlocked = i.spans.length === 0 ? 0 : Math.round(totalBlocked / i.spans.length);
  const blocked: ChromeInsightsLead[] =
    i.spans.length >= R.blockedMinSpans && avgBlocked >= R.blockedAvgMs
      ? [
          {
            id: "blocked-wait",
            severity: "warn",
            title: `Agents waited ${formatDuration(avgBlocked)} on average for you`,
            detail: `${i.spans.length} stops for you, ${formatDuration(totalBlocked)} in all.`,
            targetHint: null,
            metric: avgBlocked,
          },
        ]
      : [];
  const skips = i.stages
    .filter((s) => s.skips >= R.loopSkips)
    .map(
      (s): ChromeInsightsLead => ({
        id: `loop-skips:${s.stepId}`,
        severity: "info",
        title: `The ${s.stepId} step was skipped ${times(s.skips)}`,
        detail: `Across tickets in this range, ${s.stepId} was skipped ${times(s.skips)}.`,
        targetHint: s.stepId,
        metric: s.skips,
      }),
    )
    .sort((a, b) => b.metric - a.metric || a.id.localeCompare(b.id));
  const unadopted: ChromeInsightsLead[] =
    i.unadopted.runs >= R.runsWithoutAdoption
      ? [
          {
            id: "runs-without-adoption",
            severity: "info",
            title: `${i.unadopted.runs} finished runs used neither tasks nor the loop`,
            detail: `Of ${i.unadopted.of} runs that finished in this range, ${i.unadopted.runs} added or moved no task and changed no loop step.`,
            targetHint: null,
            metric: i.unadopted.runs,
          },
        ]
      : [];
  return [...toolLeads, ...reopened, ...blocked, ...skips, ...unadopted].slice(0, MAX_LEADS);
}

// ── The snapshot ────────────────────────────────────────────────────────────

export interface InsightsOptions {
  /** Default 30. */
  rangeDays?: InsightsRangeDays;
  /** One project's, or every project's (null, the default). */
  project?: string | null;
  /** Default Date.now(). */
  now?: number;
  /** Default getDb(). */
  db?: Database;
}

interface MutedRunWindow {
  runId: number;
  ticketId: number;
  ticketSlug: string | null;
  startedAt: number;
  endedAt: number | null;
}

interface WindowEventRow {
  kind: string;
  at: number;
  actor: string | null;
  actor_ref: string | null;
  ticket_id: number | null;
  run_id: number | null;
  data: string;
}

interface MutedScope {
  runIds: Set<number>;
  inTicketIdWindow(ticketId: number | null, at: number): boolean;
  inTicketSlugWindow(ticketSlug: string | null, at: number): boolean;
  isMutedSessionId(sessionId: string | null): boolean;
  isMutedEvent(e: Pick<WindowEventRow, "at" | "actor" | "actor_ref" | "ticket_id" | "run_id">): boolean;
}

function parseRunIdFromActorRef(actor: string | null, actorRef: string | null): number | null {
  if (!actorRef) return null;
  const prefixed = /^run:(\d+)$/.exec(actorRef);
  if (prefixed) return Number(prefixed[1]);
  // Bare numeric actor_ref is a run id only for agent events (for human events it can be a device id).
  if (actor === "agent" && /^\d+$/.test(actorRef)) return Number(actorRef);
  return null;
}

function inMutedWindows(windows: readonly MutedRunWindow[] | undefined, at: number): boolean {
  if (!windows || windows.length === 0) return false;
  return windows.some((r) => r.startedAt <= at && (r.endedAt === null || at <= r.endedAt));
}

/**
 * Runs overlapping or preceding `w.now` whose per-session `telemetry` feature
 * is explicitly `false`, parsed in TypeScript via `parseHarnessFeaturesPatch`
 * (immune to SQL 3-valued logic and malformed JSON).
 */
function readMutedScope(db: Database, w: Window): MutedScope {
  const rows = db
    .query(
      `SELECT r.id, r.ticket_id, t.slug AS ticket_slug, r.started_at, r.ended_at, r.features_json
         FROM runs r LEFT JOIN tickets t ON t.id = r.ticket_id
        WHERE r.features_json IS NOT NULL AND r.started_at <= $now`,
    )
    .all({ $now: w.now }) as {
    id: number;
    ticket_id: number;
    ticket_slug: string | null;
    started_at: number;
    ended_at: number | null;
    features_json: string | null;
  }[];

  const runIds = new Set<number>();
  const byTicketId = new Map<number, MutedRunWindow[]>();
  const byTicketSlug = new Map<string, MutedRunWindow[]>();
  for (const r of rows) {
    if (parseHarnessFeaturesPatch(r.features_json).telemetry !== false) continue;
    runIds.add(r.id);
    const win: MutedRunWindow = {
      runId: r.id,
      ticketId: r.ticket_id,
      ticketSlug: r.ticket_slug,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    };
    const idList = byTicketId.get(r.ticket_id);
    if (idList) idList.push(win);
    else byTicketId.set(r.ticket_id, [win]);
    if (r.ticket_slug) {
      const slugList = byTicketSlug.get(r.ticket_slug);
      if (slugList) slugList.push(win);
      else byTicketSlug.set(r.ticket_slug, [win]);
    }
  }

  const inTicketIdWindow = (ticketId: number | null, at: number): boolean =>
    ticketId !== null && inMutedWindows(byTicketId.get(ticketId), at);
  const inTicketSlugWindow = (ticketSlug: string | null, at: number): boolean =>
    ticketSlug !== null && inMutedWindows(byTicketSlug.get(ticketSlug), at);
  const isMutedSessionId = (sessionId: string | null): boolean => {
    const m = sessionId ? /^run:(\d+)$/.exec(sessionId) : null;
    return m !== null && runIds.has(Number(m[1]));
  };
  const isMutedEvent = (e: Pick<WindowEventRow, "at" | "actor" | "actor_ref" | "ticket_id" | "run_id">): boolean => {
    if (e.run_id !== null && runIds.has(e.run_id)) return true;
    const refRunId = parseRunIdFromActorRef(e.actor, e.actor_ref);
    if (refRunId !== null && runIds.has(refRunId)) return true;
    if (e.run_id === null && inTicketIdWindow(e.ticket_id, e.at)) return true;
    return false;
  };

  return { runIds, inTicketIdWindow, inTicketSlugWindow, isMutedSessionId, isMutedEvent };
}

/** How each run in the window took to tasks and the loop: by the agent, while it ran. */
interface AdoptionRow {
  id: number;
  features_json: string | null;
  ended: number;
  with_tasks: number;
  with_loop: number;
}

function readAdoption(db: Database, w: Window, muted: MutedScope): AdoptionRow[] {
  // While a run ran: from its start to its end, or now for a live one.
  // Task adoption uses immutable events (task.created, task.status, or annotation.triaged attach/create_task — never dismiss)
  // plus legacy tasks.source='agent' for rows created before Tier 0 events existed.
  const during = "BETWEEN r.started_at AND COALESCE(r.ended_at, $now)";
  const rows = db
    .query(
      `SELECT r.id,
              r.features_json,
              r.ended_at IS NOT NULL AS ended,
              (EXISTS (SELECT 1 FROM tasks k WHERE k.ticket_slug = t.slug AND k.source = 'agent' AND k.created_at ${during})
               OR EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = r.ticket_id AND e.actor = 'agent'
                            AND (e.kind IN ('task.created', 'task.status')
                                 OR (e.kind = 'annotation.triaged' AND json_extract(e.data, '$.action') IN ('attach', 'create_task')))
                            AND e.at ${during})) AS with_tasks,
              EXISTS (SELECT 1 FROM loop_events l WHERE l.ticket_slug = t.slug AND l.by = 'agent' AND l.at ${during}) AS with_loop
         FROM runs r JOIN tickets t ON t.id = r.ticket_id
        WHERE r.started_at BETWEEN $since AND $now
          AND ($project IS NULL OR r.project = $project)`,
    )
    .all(params(w)) as AdoptionRow[];
  return rows.filter((r) => !muted.runIds.has(r.id) && parseHarnessFeaturesPatch(r.features_json).telemetry !== false);
}

/** The insights over the last `rangeDays` days (default 30), of one project or all. Reads cuddy.db only. */
export function computeInsights(opts: InsightsOptions = {}): ChromeInsightsSnapshot {
  const rangeDays = opts.rangeDays ?? 30;
  if (!(INSIGHTS_RANGE_DAYS as readonly number[]).includes(rangeDays)) {
    throw new CuddyError(`Insights cover ${INSIGHTS_RANGE_DAYS.join(", ")} days, not ${String(rangeDays)}.`, "INSIGHTS_INVALID", { field: "rangeDays" });
  }
  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const project = opts.project?.trim() || null;
  const w: Window = { since: now - rangeDays * DAY_MS, now, project };
  const inWindow = "at BETWEEN $since AND $now AND ($project IS NULL OR project = $project)";
  const muted = readMutedScope(db, w);

  const spans = readBlockedSpans(db, w, muted);
  const totalBlockedMs = spans.reduce((sum, s) => sum + (s.end - s.start), 0);

  const windowEvents = (
    db.query(`SELECT kind, at, actor, actor_ref, ticket_id, run_id, data FROM events WHERE ${inWindow}`).all(params(w)) as WindowEventRow[]
  ).filter((e) => !muted.isMutedEvent(e));

  const moves = windowEvents
    .filter((e) => e.kind === "task.status")
    .map((e) => {
      const d = dataOf(e);
      return taskMoveOf(d.from, d.to);
    });
  const tasksCompleted = moves.filter((m) => m === "completed").length;
  const tasksReopened = moves.filter((m) => m === "reopened").length;
  const annotationsTriaged = windowEvents.filter((e) => e.kind === "annotation.triaged").length;

  const toolRows = (
    db
      .query(`SELECT at, run_id, ticket_id, tool, surface, ok, code, field, duration_ms FROM tool_calls WHERE ${inWindow}`)
      .all(params(w)) as (ToolCallRow & { at: number; run_id: number | null; ticket_id: number | null })[]
  ).filter((r) => !(r.run_id !== null && muted.runIds.has(r.run_id)) && !(r.run_id === null && muted.inTicketIdWindow(r.ticket_id, r.at)));
  const tools = toolFrictionRows(toolRows);
  const refusals = toolRows.filter((r) => r.ok === 0).length;

  const adoption = readAdoption(db, w, muted);
  const finished = adoption.filter((r) => r.ended === 1);

  const ticketWindow = "BETWEEN $since AND $now AND ($project IS NULL OR t.project = $project)";
  const loopRows = (
    db
      .query(
        `SELECT l.id, l.ticket_slug, l.at, l.by, l.type, l.data, t.deliverable, t.id AS ticket_id
           FROM loop_events l LEFT JOIN tickets t ON t.slug = l.ticket_slug
          WHERE l.at <= $now AND ($project IS NULL OR t.project = $project)
            AND l.ticket_slug IN (SELECT ticket_slug FROM loop_events WHERE at BETWEEN $since AND $now
                                  UNION SELECT ticket_slug FROM annotations WHERE ticket_slug IS NOT NULL AND created_at BETWEEN $since AND $now)
          ORDER BY l.ticket_slug, l.id`,
      )
      .all(params(w)) as (LoopReplayRow & { ticket_id: number | null })[]
  ).filter((r) => !muted.inTicketSlugWindow(r.ticket_slug, r.at));
  const { stages, handoffs } = replayLoopRework(loopRows, w.since, w.now);
  const annotations = (
    db
      .query(
        `SELECT a.ticket_slug, a.session_id, a.created_at
           FROM annotations a LEFT JOIN tickets t ON t.slug = a.ticket_slug
          WHERE a.ticket_slug IS NOT NULL AND a.created_at ${ticketWindow}`,
      )
      .all(params(w)) as { ticket_slug: string; session_id: string | null; created_at: number }[]
  ).filter((a) => !muted.isMutedSessionId(a.session_id) && !muted.inTicketSlugWindow(a.ticket_slug, a.created_at));

  const touchedTicketIds = new Set<number>();
  for (const e of windowEvents) {
    if (e.ticket_id !== null) touchedTicketIds.add(e.ticket_id);
  }
  for (const l of loopRows) {
    if (l.ticket_id !== null && l.at >= w.since && l.at <= w.now) touchedTicketIds.add(l.ticket_id);
  }

  const settings = telemetrySettings();
  const stored = db.query("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM tool_calls").get() as { n: number; oldest: number | null };

  return {
    rangeDays,
    project,
    generatedAt: now,
    telemetry: { ...settings, totalToolCalls: stored.n, oldestCallAt: stored.oldest },
    coverage: { statusHarnesses: [...STATUS_HARNESSES], transcriptHarnesses: [...TRANSCRIPT_HARNESSES], toolCallsEnabled: isTelemetryEnabled(project) },
    summary: {
      ticketsTouched: touchedTicketIds.size,
      runsCount: adoption.length,
      blockedSpansCount: spans.length,
      totalBlockedMs,
      tasksCompleted,
      tasksReopened,
      annotationsTriaged,
      toolCallsCount: toolRows.length,
      toolRefusalRate: toolRows.length === 0 ? null : refusals / toolRows.length,
    },
    leads: leadsOf({
      tools,
      stages,
      tasksReopened,
      spans,
      unadopted: { runs: finished.filter((r) => r.with_tasks === 0 && r.with_loop === 0).length, of: finished.length },
    }),
    attention: {
      byKind: attentionBy(spans, (s) => s.kind).map(({ key, ...row }) => ({ kind: key, ...row })),
      byProject: attentionBy(spans, (s) => s.project ?? "(none)").map(({ key, ...row }) => ({ project: key, ...row })),
    },
    toolFriction: {
      rows: tools,
      adoption: {
        totalRuns: adoption.length,
        runsWithTasks: adoption.filter((r) => r.with_tasks === 1).length,
        runsWithLoop: adoption.filter((r) => r.with_loop === 1).length,
      },
    },
    loopRework: { stages, tasksReopened, postHandoffAnnotations: postHandoffCount(annotations, handoffs) },
  };
}

// ── One ticket's timeline ───────────────────────────────────────────────────

const KIND_ORDER: readonly ChromeTicketTimelineKind[] = ["run", "blocked", "loop", "task", "annotation"];

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A loop change as the timeline says it, or null for one that changed nothing worth a line (a note on the step under way). */
function loopLine(before: LoopState, event: Parameters<LoopStepObserver>[1], after: LoopState): string | null {
  switch (event.type) {
    case "enter":
      if (before.active === event.id) return null;
      return goesBack(before, event.id) ? `Went back to ${event.id}` : `Started ${event.id}`;
    case "complete":
      return before.runs[event.id]?.state === "done" ? null : `Finished ${event.id}`;
    case "skip":
      return `Skipped ${event.id}`;
    case "require":
      return `Restored ${event.id}`;
    case "amend":
      return `Changed the loop's steps (revision ${after.revision})`;
    case "evidence":
      return `Evidence on ${event.id}`;
  }
}

/** A task or annotation event as the timeline says it, from its ids and states alone; null for one it can't read. */
function ledgerLine(kind: string, data: Record<string, unknown>): { kind: ChromeTicketTimelineKind; ref: string; label: string } | null {
  if (kind === "task.status") {
    const taskId = str(data.taskId);
    return taskId ? { kind: "task", ref: taskId, label: `Task ${taskId}: ${String(data.from)} → ${String(data.to)}` } : null;
  }
  const annotationId = str(data.annotationId);
  if (!annotationId) return null;
  const taskId = str(data.taskId);
  const label =
    data.action === "dismiss"
      ? `Annotation ${annotationId} dismissed`
      : data.action === "create_task"
        ? `Annotation ${annotationId} became task ${taskId ?? "?"}`
        : `Annotation ${annotationId} attached to ${taskId ?? "a task"}`;
  return { kind: "annotation", ref: annotationId, label };
}

const loopActor = (by: string): Actor => (by === "agent" ? "agent" : "you");

/**
 * One ticket's work on one time axis, oldest first: its runs and the stops
 * for him in them (spans), its loop's changes as the fold applied them, and
 * its task and annotation events. Each is said from ids and states, never a
 * title, note or comment. TICKET_NOT_FOUND for a slug no ticket has.
 */
export function computeTicketTimeline(slug: string, opts: { db?: Database; now?: number } = {}): ChromeTicketTimelineItem[] {
  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const ticket = db.query("SELECT id, slug, deliverable FROM tickets WHERE slug = ?").get(slug.trim()) as { id: number; slug: string; deliverable: string | null } | null;
  if (!ticket) {
    throw new CuddyError(`No ticket with slug "${slug.trim()}".`, "TICKET_NOT_FOUND", {
      hint: "Run 'cuddy ticket list' to see available slugs (use --all to span all projects).",
    });
  }

  const runs = db.query("SELECT id, harness, started_by, started_at, ended_at, end_reason FROM runs WHERE ticket_id = ?").all(ticket.id) as {
    id: number;
    harness: string;
    started_by: string;
    started_at: number;
    ended_at: number | null;
    end_reason: string | null;
  }[];
  const runItems = runs.map(
    (r): ChromeTicketTimelineItem => ({
      kind: "run",
      at: r.started_at,
      endAt: r.ended_at,
      actor: actorOf(r.started_by),
      runId: r.id,
      ref: r.harness,
      label: `${r.harness} run, ${r.ended_at === null ? "live" : (r.end_reason ?? "ended")}`,
    }),
  );

  const blockRows = db.query(BLOCK_EVENT_SQL.replace("%RUNS%", "SELECT id FROM runs WHERE ticket_id = $ticket")).all({ $ticket: ticket.id }) as BlockEventRow[];
  const blockItems = blockedSpansOf(blockRows, now).map(
    (s): ChromeTicketTimelineItem => ({
      kind: "blocked",
      at: s.start,
      endAt: s.open ? null : s.end,
      actor: "agent",
      runId: s.runId,
      ref: s.kind,
      label: s.kind === "unknown" ? "Stopped for you" : `Stopped for you (${s.kind})`,
    }),
  );

  const loopItems: ChromeTicketTimelineItem[] = [];
  const loopRows = (db.query("SELECT id, ticket_slug, at, by, type, data FROM loop_events WHERE ticket_slug = ? ORDER BY id").all(ticket.slug) as LoopEventRow[]).map(
    (r): LoopReplayRow => ({ ...r, deliverable: ticket.deliverable }),
  );
  replayTicket(loopRows, (before, event, after) => {
    const label = loopLine(before, event, after);
    if (label) loopItems.push({ kind: "loop", at: event.at, endAt: null, actor: loopActor(event.by), runId: null, ref: "id" in event ? event.id : null, label });
  });

  const ledgerItems = (
    db.query("SELECT at, kind, actor, run_id, data FROM events WHERE ticket_id = ? AND kind IN ('task.status', 'annotation.triaged') ORDER BY at, id").all(ticket.id) as {
      at: number;
      kind: string;
      actor: string | null;
      run_id: number | null;
      data: string;
    }[]
  ).flatMap((e): ChromeTicketTimelineItem[] => {
    const line = ledgerLine(e.kind, dataOf(e));
    return line ? [{ ...line, at: e.at, endAt: null, actor: actorOf(e.actor), runId: e.run_id }] : [];
  });

  return [...runItems, ...blockItems, ...loopItems, ...ledgerItems].sort(
    (a, b) => a.at - b.at || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
  );
}
