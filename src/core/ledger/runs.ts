import { getDb } from "../db";
import { HARNESSES, type HarnessId } from "../harness-id";
import { CuddyError } from "../../ui";
import { ACTORS, type Actor } from "./events";

/**
 * Runs: one row per agent session cuddy started
 * or adopted, saying what it serves and where it runs. Never how it is
 * doing: that is the terminal's to say, asked live.
 *
 * A live run (no ended_at) holds its ticket and its workspace. The database
 * enforces it, with a partial unique index each, so two cuddys starting an
 * agent at once can't both win; createRun turns the loser's constraint
 * error into RUN_CLAIMED, naming the run that holds it.
 */

export const TERMINAL_BACKENDS = ["hc", "tmux"] as const;
export type TerminalBackend = (typeof TERMINAL_BACKENDS)[number];

export const TRUSTS = ["ask", "auto"] as const;
export type Trust = (typeof TRUSTS)[number];

/** A start's trust unless it says: its permission prompts on (`cuddy start`, and every Start on a page). */
export const DEFAULT_TRUST: Trust = "ask";

/**
 * Why a run ended:
 *   stopped   cuddy stopped it
 *   exited    its program exited with code 0
 *   failed    its program exited with another code
 *   lost      its terminal disappeared without an exit (a machine restarted)
 *   migrated  a v1 agent that v1 hadn't ended, closed when 0014 copied it
 *   detached  he turned the cuddy harness off for this terminal (terminal stays alive)
 */
export const END_REASONS = ["stopped", "exited", "failed", "lost", "migrated", "detached"] as const;
export type EndReason = (typeof END_REASONS)[number];

/**
 * The `why` a run's `run.ended` carries when he forgot it (cuddy run
 * forget): ended lost on his word alone, so no Died card is raised for it.
 */
export const FORGOTTEN = "forgotten by hand (cuddy run forget): cuddy was never told what became of it";

/**
 * Where a run's terminal is takes two columns, and every writer follows the
 * same rule:
 *
 *   machine      the machine it runs on: NULL for home, else hc's name for it
 *   terminal_id  the backend's bare id for the terminal on that machine: hc's
 *                `t3`, never its address `thinkpad/t3`; tmux's window id
 *
 * So a TerminalRef `{machine, id}` is stored as `machine = ref.machine,
 * terminal_id = ref.id`, and read back with runRef. createRun takes an hc
 * address in terminal_id only when it names the run's own machine, and
 * stores it split. Reading, runRef still takes an address it finds (a row
 * written before the rule), and the machine the address names wins.
 */
export interface Run {
  id: number;
  ticket_id: number;
  workspace_uid: string | null;
  project: string;
  folder: string;
  harness: HarnessId;
  /** null = the home machine. */
  machine: string | null;
  terminal_backend: TerminalBackend;
  /** The backend's bare id on `machine` (hc's `t3`); see above. */
  terminal_id: string | null;
  launch_id: string | null;
  harness_session_id: string | null;
  trust: Trust;
  /** As stored: a rule or a schedule on old rows. Read it with actorOf. */
  started_by: string;
  started_at: number;
  ended_at: number | null;
  end_reason: EndReason | null;
  /** Sparse JSON diff of per-session harness feature overrides against defaults; NULL = defaults. */
  features_json: string | null;
}

/**
 * A run to record. A start gives the launch_id it handed the session; an
 * adoption gives the terminal it found and no launch_id.
 */
export interface NewRun {
  ticket_id: number;
  workspace_uid?: string | null;
  project: string;
  folder: string;
  harness: HarnessId;
  machine?: string | null;
  terminal_backend: TerminalBackend;
  terminal_id?: string | null;
  launch_id?: string | null;
  harness_session_id?: string | null;
  trust: Trust;
  started_by: Actor;
  /** Epoch ms; now when omitted. */
  started_at?: number;
  /** Sparse JSON diff of harness feature overrides; null/omitted = defaults. */
  features_json?: string | null;
}

const oneOf = <T extends string>(what: string, value: string, valid: readonly T[]): T => {
  if (!(valid as readonly string[]).includes(value)) {
    throw new CuddyError(`Unknown ${what} "${value}". Valid: ${valid.join(", ")}`, "INVALID_RUN");
  }
  return value as T;
};

/** Where a run's terminal is, as a TerminalRef: `{machine, id}` from its two columns (the rule above Run). */
export function runRef(run: Pick<Run, "machine" | "terminal_id">): { machine: string | null; id: string } | null {
  const id = run.terminal_id;
  if (!id) return null;
  const slash = id.indexOf("/");
  return slash === -1 ? { machine: run.machine, id } : { machine: id.slice(0, slash), id: id.slice(slash + 1) };
}

export function createRun(input: NewRun): Run {
  const machine = input.machine ?? null;
  const where = runRef({ machine, terminal_id: input.terminal_id ?? null });
  if (where && where.machine !== machine) {
    throw new CuddyError(
      `The terminal ${input.terminal_id} is on ${where.machine}, but the run says ${machine ?? "home"}.`,
      "INVALID_RUN",
      { hint: "Give the machine in machine and the terminal's bare id (t3) in terminal_id." },
    );
  }
  oneOf("harness", input.harness, HARNESSES);
  oneOf("terminal backend", input.terminal_backend, TERMINAL_BACKENDS);
  oneOf("trust", input.trust, TRUSTS);
  oneOf("actor", input.started_by, ACTORS);
  try {
    return getDb()
      .query(
        `INSERT INTO runs (ticket_id, workspace_uid, project, folder, harness, machine, terminal_backend,
           terminal_id, launch_id, harness_session_id, trust, started_by, started_at, features_json)
         VALUES ($ticket_id, $workspace_uid, $project, $folder, $harness, $machine, $terminal_backend,
           $terminal_id, $launch_id, $harness_session_id, $trust, $started_by, $started_at, $features_json)
         RETURNING *`,
      )
      .get({
        $ticket_id: input.ticket_id,
        $workspace_uid: input.workspace_uid ?? null,
        $project: input.project,
        $folder: input.folder,
        $harness: input.harness,
        $machine: machine,
        $terminal_backend: input.terminal_backend,
        $terminal_id: where?.id ?? null,
        $launch_id: input.launch_id ?? null,
        $harness_session_id: input.harness_session_id ?? null,
        $trust: input.trust,
        $started_by: input.started_by,
        $started_at: input.started_at ?? Date.now(),
        $features_json: input.features_json ?? null,
      }) as Run;
  } catch (err) {
    if ((err as { code?: unknown }).code !== "SQLITE_CONSTRAINT_UNIQUE") throw err;
    throw claimedError(input, err as Error);
  }
}

/**
 * How long a run cuddy is starting may have no terminal yet. A start claims
 * its run first and records the terminal once hc has started it, with a
 * workspace made between; until then a run without a terminal is being
 * started, not lost.
 */
export const LAUNCH_GRACE_MS = 60_000;

/** Whether a live run is still being started: claimed, its terminal not yet recorded, within the grace. */
export const isStarting = (run: Pick<Run, "ended_at" | "terminal_id" | "started_at">, now: number): boolean =>
  run.ended_at === null && run.terminal_id === null && now - run.started_at < LAUNCH_GRACE_MS;

/**
 * Put a live run in the workspace its start found or made for it, in the
 * folder its session runs in. The per-workspace index refuses a workspace
 * another live run holds, which reads as RUN_CLAIMED naming that run. Null
 * when the run has ended meanwhile (he stopped it while it was being
 * started).
 */
export function placeRun(id: number, at: { uid: string; folder: string }): Run | null {
  try {
    getDb().run("UPDATE runs SET workspace_uid = ?, folder = ? WHERE id = ? AND ended_at IS NULL", [at.uid, at.folder, id]);
  } catch (err) {
    if ((err as { code?: unknown }).code !== "SQLITE_CONSTRAINT_UNIQUE") throw err;
    throw claimedError({ ticket_id: null, workspace_uid: at.uid }, err as Error);
  }
  const placed = getRun(id);
  return placed && placed.ended_at === null ? placed : null;
}

/**
 * Record the terminal a start's program runs in: its bare id, on the
 * machine the run already names (the rule above Run). Only while the run is
 * live and has none yet, so a run stopped while it was being started keeps
 * no terminal, and its starter knows to kill what it made. True when it
 * recorded.
 */
export function recordRunTerminal(id: number, ref: { machine: string | null; id: string }): boolean {
  const r = getDb()
    .query("UPDATE runs SET terminal_id = $id WHERE id = $run AND ended_at IS NULL AND terminal_id IS NULL AND machine IS $machine")
    .run({ $id: ref.id, $run: id, $machine: ref.machine });
  return r.changes > 0;
}

/** The error for a run the unique indexes refused, naming the live run in its way: the ticket's, else the workspace's. */
function claimedError(input: { ticket_id: number | null; workspace_uid?: string | null }, cause: Error): CuddyError {
  const holder =
    (input.ticket_id === null ? null : liveRunOfTicket(input.ticket_id)) ??
    (input.workspace_uid ? liveRunOfWorkspace(input.workspace_uid) : null);
  if (!holder) {
    // Not a live-run clash: the launch id was used before.
    return new CuddyError(`Could not record the run: ${cause.message}`, "RUN_CONFLICT");
  }
  const what = holder.ticket_id === input.ticket_id ? "This ticket" : "This workspace";
  return new CuddyError(
    `${what} already has a live run: #${holder.id}, ${holder.harness} on ${holder.machine ?? "this machine"}, ` +
      `started ${new Date(holder.started_at).toISOString()}.`,
    "RUN_CLAIMED",
    { hint: "Stop that run first, or open its chat." },
  );
}

/**
 * Update a live run's sparse harness feature overrides (`features_json`).
 * Refuses missing runs (`RUN_NOT_FOUND`) and ended runs (`RUN_ENDED`).
 */
export function updateRunFeatures(id: number, featuresJson: string | null): Run {
  const updated = getDb()
    .query("UPDATE runs SET features_json = ? WHERE id = ? AND ended_at IS NULL RETURNING *")
    .get(featuresJson, id) as Run | null;
  if (updated) return updated;
  const existing = getRun(id);
  if (!existing) throw new CuddyError(`No run #${id}.`, "RUN_NOT_FOUND");
  throw new CuddyError(`Run #${id} has already ended (${existing.end_reason ?? "ended"}) and cannot be configured.`, "RUN_ENDED");
}

/**
 * End a run, at `at` (default now), for `reason`. A run ends once: ending an
 * ended run changes nothing and returns it as it ended.
 */
export function endRun(id: number, reason: EndReason, at = Date.now()): Run {
  oneOf("end reason", reason, END_REASONS);
  const db = getDb();
  db.run("UPDATE runs SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL", [at, reason, id]);
  const run = getRun(id);
  if (!run) throw new CuddyError(`No run #${id}.`, "RUN_NOT_FOUND");
  return run;
}

export function getRun(id: number): Run | null {
  return (getDb().query("SELECT * FROM runs WHERE id = ?").get(id) as Run | null) ?? null;
}

export function liveRunOfTicket(ticketId: number): Run | null {
  return (getDb().query("SELECT * FROM runs WHERE ticket_id = ? AND ended_at IS NULL").get(ticketId) as Run | null) ?? null;
}

export function liveRunOfWorkspace(workspaceUid: string): Run | null {
  return (
    (getDb().query("SELECT * FROM runs WHERE workspace_uid = ? AND ended_at IS NULL").get(workspaceUid) as Run | null) ??
    null
  );
}

/** The live run whose terminal is `ref` on `backend`, by the run's own two columns (the rule above Run); the newest, should two claim it. */
export function liveRunInTerminal(backend: TerminalBackend, ref: { machine: string | null; id: string }): Run | null {
  return (
    (getDb()
      .query("SELECT * FROM runs WHERE ended_at IS NULL AND terminal_backend = $backend AND machine IS $machine AND terminal_id = $id ORDER BY started_at DESC, id DESC LIMIT 1")
      .get({ $backend: backend, $machine: ref.machine, $id: ref.id }) as Run | null) ?? null
  );
}

/** The most recent ended run whose terminal was `ref` on `backend`, newest first. */
export function latestEndedRunInTerminal(backend: TerminalBackend, ref: { machine: string | null; id: string }): Run | null {
  return (
    (getDb()
      .query("SELECT * FROM runs WHERE ended_at IS NOT NULL AND terminal_backend = $backend AND machine IS $machine AND terminal_id = $id ORDER BY ended_at DESC, id DESC LIMIT 1")
      .get({ $backend: backend, $machine: ref.machine, $id: ref.id }) as Run | null) ?? null
  );
}

/** Every live run, oldest first. */
export function liveRuns(): Run[] {
  return getDb().query("SELECT * FROM runs WHERE ended_at IS NULL ORDER BY started_at, id").all() as Run[];
}

/** Every run that is live, or ended at or after `at` (epoch ms), oldest first. */
export function runsLiveOrEndedSince(at: number): Run[] {
  return getDb()
    .query("SELECT * FROM runs WHERE ended_at IS NULL OR ended_at >= ? ORDER BY started_at, id")
    .all(at) as Run[];
}

/** A ticket's runs, newest first. */
export function runsOfTicket(ticketId: number): Run[] {
  return getDb().query("SELECT * FROM runs WHERE ticket_id = ? ORDER BY started_at DESC, id DESC").all(ticketId) as Run[];
}

/** The run a session's hooks name by the launch id cuddy gave it. */
export function runByLaunchId(launchId: string): Run | null {
  return (getDb().query("SELECT * FROM runs WHERE launch_id = ?").get(launchId) as Run | null) ?? null;
}

/**
 * Record the harness's own id for the conversation a live run's session
 * holds, as its SessionStart hook reports it. The first report wins: a
 * later one with another id is a session started inside it (an agent
 * running `claude`, which inherits the launch id), unless `switched` says
 * the run's own process moved to another conversation of its own
 * (/resume, /clear), which the hook checks against the run's terminal
 * (agents/hooks.ts sessionStarted). Only the run's own harness is heard.
 * One statement, so two hooks at once can't both take an empty slot. True
 * when it recorded.
 */
export function recordHarnessSession(
  launchId: string,
  harness: HarnessId,
  sessionId: string,
  o: { switched: boolean },
): boolean {
  const r = getDb()
    .query(
      `UPDATE runs SET harness_session_id = $session
       WHERE launch_id = $launch AND harness = $harness AND ended_at IS NULL
         AND (harness_session_id IS NULL OR ($switched AND harness_session_id != $session))`,
    )
    .run({ $session: sessionId, $launch: launchId, $harness: harness, $switched: o.switched ? 1 : 0 });
  return r.changes > 0;
}
