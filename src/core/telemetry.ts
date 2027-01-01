import type { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { parseHarnessFeaturesPatch } from "./chrome-protocol";
import { dbPath, getDb } from "./db";
import { logWarn, toErrorPayload } from "./logger";
import type { AgentHere } from "./ticket-filing";
import { defaultTelemetry, loadUserConfig, projectList, saveTelemetrySettings, type TelemetrySettings } from "./user-config";
import { CuddyError } from "../ui";

/**
 * Record a ticket status transition. Pass `from = null` for the synthetic
 * creation row inserted on ticket creation.
 *
 * Caller is responsible for being inside a transaction if atomicity with the
 * canonical mutation matters — this helper does not open one of its own.
 */
export function recordStatusTransition(
  ticketId: number,
  from: string | null,
  to: string,
  at: number,
): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at)
     VALUES ($ticket_id, $from, $to, $at)`,
  ).run({ $ticket_id: ticketId, $from: from, $to: to, $at: at });
}

export type EventKind =
  | "project_added"
  | "project_archived"
  | "project_unarchived"
  | "project_removed"
  | "project_renamed"
  | "project_moved"
  | "workspace_created"
  | "workspace_cleaned";

/**
 * Record a generic lifecycle event. `project` is the project name (or null if
 * not project-scoped). `ref` is kind-specific — workspace dir for workspace
 * events; the name it had for project_renamed, and the repo it was at for
 * project_moved; null for other project events. Returns the event's id.
 */
export function recordEvent(
  kind: EventKind,
  project: string | null,
  ref: string | null,
  at: number,
): number {
  const db = getDb();
  const result = db.prepare(
    `INSERT INTO events (kind, at, project, ref)
     VALUES ($kind, $at, $project, $ref)`,
  ).run({ $kind: kind, $at: at, $project: project, $ref: ref });
  return Number(result.lastInsertRowid);
}

// ── Tier 1: tool calls, only when he turns them on ──────────────────────────
//
// Each verb call on the command line and each agent tool call over MCP,
// content-free (migration 0024): which tool, how it ended, how long it
// took, and the run, ticket and project it was for. Off unless config.yaml
// says `telemetry.enabled: true`; a project he excludes is never recorded.
// Recording never breaks the call it records: whatever goes wrong (a
// ledger that's behind, a locked file) is logged and the call goes on.

/** His telemetry settings as they stand: off, nothing excluded, unless config.yaml says otherwise. */
export function telemetrySettings(): TelemetrySettings {
  const t = loadUserConfig().telemetry ?? defaultTelemetry();
  return { enabled: t.enabled, excludedProjects: [...t.excludedProjects] };
}

/**
 * Change his telemetry settings: `enabled`, `excludedProjects` (the whole
 * list), or both; what the patch leaves out stays as it is. A value that
 * isn't one is refused (TELEMETRY_INVALID, naming its field) and nothing is
 * written. The settings as saved.
 */
export function updateTelemetrySettings(patch: { enabled?: unknown; excludedProjects?: unknown }): TelemetrySettings {
  const refuse = (field: string, message: string): never => {
    throw new CuddyError(message, "TELEMETRY_INVALID", { field });
  };
  if (patch.enabled === undefined && patch.excludedProjects === undefined) refuse("enabled", "Say what to change: enabled, excludedProjects, or both.");
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") refuse("enabled", "enabled is true or false.");
  const excluded = patch.excludedProjects;
  if (excluded !== undefined && !(Array.isArray(excluded) && excluded.every((p) => typeof p === "string" && p.trim() !== ""))) {
    refuse("excludedProjects", "excludedProjects is a list of project names, none blank.");
  }
  return saveTelemetrySettings((current) => ({
    enabled: (patch.enabled as boolean | undefined) ?? current.enabled,
    excludedProjects: excluded === undefined ? current.excludedProjects : projectList(excluded as string[]),
  }));
}

/**
 * A project he excluded stays excluded once renamed (core/project-edit.ts):
 * its old name in the list becomes its new one. Nothing is written when it
 * wasn't excluded.
 */
export function renameExcludedProject(from: string, to: string): void {
  if (!telemetrySettings().excludedProjects.includes(from)) return;
  saveTelemetrySettings((t) => ({ ...t, excludedProjects: t.excludedProjects.map((p) => (p === from ? to : p)) }));
}

/** Whether a call for `project` is recorded: only while telemetry is on, and never for a project he excluded. */
export function isTelemetryEnabled(project?: string | null): boolean {
  const t = telemetrySettings();
  return t.enabled && !(project != null && t.excludedProjects.includes(project));
}

/** Whether telemetry is enabled for `runId` (per-session `features_json.telemetry !== false`; fail-open true if missing). */
export function isRunTelemetryEnabled(runId: number): boolean {
  const row = getDb().query("SELECT features_json FROM runs WHERE id = ?").get(runId) as { features_json: string | null } | null;
  return parseHarnessFeaturesPatch(row?.features_json).telemetry !== false;
}

/** Whether telemetry is enabled for `ticketId` on `db`: false when its live run has `telemetry: false`, else true. */
export function isTicketTelemetryEnabled(db: Database, ticketId: number | null): boolean {
  if (ticketId === null) return true;
  const row = db
    .query("SELECT features_json FROM runs WHERE ticket_id = ? AND ended_at IS NULL LIMIT 1")
    .get(ticketId) as { features_json: string | null } | null;
  return parseHarnessFeaturesPatch(row?.features_json).telemetry !== false;
}

export const TOOL_CALL_SURFACES = ["cli", "mcp"] as const;
export type ToolCallSurface = (typeof TOOL_CALL_SURFACES)[number];

/** Where a call came from, when cuddy knows: the agent's live run, the ticket and the project it works on. */
export interface ToolCallContext {
  runId: number | null;
  ticketId: number | null;
  project: string | null;
}

/** One call as it is recorded: never what it was given or answered (call-outcome.ts keeps only identifiers in code and field). */
export interface ToolCallEntry extends Partial<ToolCallContext> {
  surface: ToolCallSurface;
  /** cuddy's own name for it: the verb, or the agent tool. */
  tool: string;
  ok: boolean;
  code: string | null;
  field: string | null;
  durationMs: number;
  /** Epoch ms; now when omitted. */
  at?: number;
}

/** What a tool call the server has no tool for is recorded as: the name asked for is the caller's own text, never kept. */
export const UNKNOWN_TOOL = "(unknown)";

/** A call's context, from where agentHere places its caller. */
export const toolCallContextOf = (here: Pick<AgentHere, "run" | "ticket" | "project">): ToolCallContext => ({
  runId: here.run?.id ?? null,
  ticketId: here.ticket?.id ?? null,
  project: here.project,
});

/**
 * Record one call, when telemetry is on and its project isn't excluded.
 * `context` fills in the run, ticket and project the entry doesn't name;
 * it is asked only once telemetry is on, so a call recorded by no one costs
 * nothing. Never makes a ledger (one that doesn't exist yet is left so) and
 * never throws: a failure is logged, and the call it records goes on.
 * Whether a row was written.
 */
export function recordToolCall(entry: ToolCallEntry, context?: () => Partial<ToolCallContext>): boolean {
  try {
    // Before anything reads the ledger: getDb() would make one where there is none.
    if (!telemetrySettings().enabled || !existsSync(dbPath())) return false;
    const where = { ...context?.(), ...definedOf(entry) };
    if (!isTelemetryEnabled(where.project ?? null)) return false;
    if (where.runId != null && !isRunTelemetryEnabled(where.runId)) return false;
    if (where.ticketId != null && !isTicketTelemetryEnabled(getDb(), where.ticketId)) return false;
    getDb()
      .query(
        `INSERT INTO tool_calls (at, run_id, ticket_id, project, surface, tool, ok, code, field, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.at ?? Date.now(),
        where.runId ?? null,
        where.ticketId ?? null,
        where.project ?? null,
        entry.surface,
        entry.tool,
        entry.ok ? 1 : 0,
        entry.code,
        entry.field,
        Math.max(0, Math.round(entry.durationMs)),
      );
    return true;
  } catch (err) {
    logWarn("core", "tool_call_not_recorded", { surface: entry.surface, tool: entry.tool, ...toErrorPayload(err) });
    return false;
  }
}

/** The context an entry names itself, leaving out what it doesn't say, so its context() fills that in. */
function definedOf(entry: Partial<ToolCallContext>): Partial<ToolCallContext> {
  return Object.fromEntries((["runId", "ticketId", "project"] as const).filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]));
}

/** Delete every recorded tool call, whatever its project or age: his Clear. How many there were. */
export function clearToolCalls(db: Database = getDb()): { deleted: number } {
  return { deleted: db.run("DELETE FROM tool_calls").changes };
}
