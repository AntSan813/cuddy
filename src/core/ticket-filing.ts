/**
 * What an agent may do to tickets: file a new one into his
 * inbox, and add a note to its own ticket's technical details. Nothing
 * else. It never sets a status, never edits another ticket, and its filing
 * is marked as its own (migration 0017), so Tidy can say how many agents
 * filed and the Chart who filed each.
 *
 * Which agent is asking is read from where it asks, never from what it
 * says, through one seam (agentHere) every surface uses, the command line,
 * the agent tools and the Chrome client alike: the run its launch id names
 * (CUDDY_LAUNCH_ID, which every session cuddy starts carries); else the
 * live run the caller already acts as; else the live run in the terminal
 * it runs in (a chat he adopted, which has no launch id); else the live run
 * of the workspace it is in. A run files at most MAX_FILINGS_PER_RUN tickets.
 */
import { readFileSync, statSync } from "fs";
import { uptime } from "os";
import { resolve } from "path";
import { LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR } from "./agents/harness/shared";
import { hcTerminalOf } from "./agents/terminal-hc";
import { getDb } from "./db";
import { filedByAgent, filedByOrchestrator, filingOrchestratorProject } from "./filed-by";
import { appendEvent, countEventsOfRun, type Actor } from "./ledger/events";
import { getRun, latestEndedRunInTerminal, liveRunInTerminal, liveRunOfWorkspace, runByLaunchId, type Run, type TerminalBackend } from "./ledger/runs";
import { listProjects, projectHolding } from "./registry";
import { createTicket, DRAFT_PROJECT, getTicketById, updateTicket, type Ticket } from "./tickets";
import { defaultRunner, cuddyWindowOfPane, type TmuxRunner } from "./tmux";
import { getWorkspaceByUid, workspaceHolding, type Workspace } from "./workspaces";
import { CuddyError } from "../ui";

/** The most tickets one run files into his inbox: past it, what it finds goes in a note on its own ticket. */
export const MAX_FILINGS_PER_RUN = 10;

/** The agent a call comes from, as far as where it runs says. */
export interface AgentHere {
  /** The launch id its session carries, and the run that names, live or ended (null: cuddy has none by it). */
  launch: { id: string; run: Run | null } | null;
  /** The live run asking: the one its launch id names; with no launch id, its workspace's. */
  run: Run | null;
  workspace: Workspace | null;
  /** The ticket it works on: its run's, else, with no launch id, its workspace's. */
  ticket: Ticket | null;
  /**
   * The project it works in: its ticket's, else its workspace's, else its
   * run's, else its orchestrator's registered project, else the one whose main
   * checkout holds its folder.
   */
  project: string | null;
  /** The registered project named by CUDDY_ORCHESTRATOR_PROJECT when the caller is a project orchestrator. */
  orchestratorProject?: string | null;
  /** Set when CUDDY_ORCHESTRATOR_PROJECT names an unregistered (e.g. renamed or archived) project. */
  unregisteredOrchestratorProject?: string | null;
}

/** The terminal a caller's process runs in, as its environment names it: always on this machine, whose files and panes it sees. */
export interface CallerTerminal {
  backend: TerminalBackend;
  ref: { machine: null; id: string };
  /**
   * Epoch ms when the current terminal server instance started (from the live
   * socket or server process, without spawning subprocesses); null when unavailable.
   */
  instanceStartedAt?: number | null;
  /**
   * Legacy cuddy-managed tmux window id (`devbox-claude-slug`), resolved lazily
   * via `tmux display-message` only when direct `$TMUX_PANE` lookup finds no run.
   */
  legacyWindow?: () => string | null;
}

/** Where a caller runs, as its process's environment says: its session's launch id, orchestrator project, and the terminal it is in. */
export interface CallerEnv {
  launchId: string | null;
  terminal: CallerTerminal | null;
  orchestratorProject?: string | null;
}

const TMUX_PANE_ID = /^%\d+$/;

function hcInstanceStartedAt(socketPath: string | undefined): number | null {
  if (!socketPath) return null;
  try {
    return Math.floor(statSync(socketPath).mtimeMs);
  } catch {
    return null;
  }
}

function tmuxInstanceStartedAt(tmuxEnv: string): number | null {
  const [socketPath, rawPid] = tmuxEnv.split(",");
  if (!socketPath) return null;
  let socketMs: number;
  try {
    socketMs = Math.floor(statSync(socketPath).mtimeMs);
  } catch {
    return null;
  }
  if (rawPid && /^\d+$/.test(rawPid) && process.platform === "linux") {
    try {
      const comm = readFileSync(`/proc/${rawPid}/comm`, "utf8").trim();
      // Guard against synthetic test env values like "/tmp/tmux-1000/default,1,0" matching an unrelated host socket.
      if (!comm.startsWith("tmux")) return null;
      const procMs = Math.floor(statSync(`/proc/${rawPid}`).mtimeMs);
      return Math.max(socketMs, procMs);
    } catch {
      return null;
    }
  }
  return socketMs;
}

/**
 * Read where a caller runs from its environment: its launch id, and its
 * terminal: Herdr's id beside Herdr's socket (an id without its socket is
 * stale or another's), else its tmux pane id (`$TMUX_PANE` beside `$TMUX`),
 * matched directly in O(1) without spawning tmux. For legacy cuddy-created
 * tmux windows stored under their window name, `legacyWindow` queries tmux
 * lazily only if direct pane lookup misses. A launch id is the whole answer
 * when there is one (agentHere never looks past it).
 */
export function callerEnvOf(env: Readonly<Record<string, string | undefined>>, tmux: TmuxRunner = defaultRunner): CallerEnv {
  const launchId = env[LAUNCH_ID_VAR] || null;
  const orchestratorProject = env[ORCHESTRATOR_PROJECT_VAR]?.trim() || null;
  const hc = hcTerminalOf(env);
  if (hc) {
    const instanceStartedAt = hcInstanceStartedAt(env.HC_TERMINAL_SOCKET?.trim());
    return {
      launchId,
      terminal: {
        backend: "hc",
        ref: { machine: null, id: hc },
        ...(instanceStartedAt !== null ? { instanceStartedAt } : {}),
      },
      orchestratorProject,
    };
  }
  const pane = env.TMUX_PANE?.trim();
  if (!launchId && pane && env.TMUX && TMUX_PANE_ID.test(pane)) {
    let cached: string | null | undefined;
    const legacyWindow = (): string | null => {
      if (cached === undefined) cached = cuddyWindowOfPane(pane, tmux);
      return cached;
    };
    const instanceStartedAt = tmuxInstanceStartedAt(env.TMUX);
    return {
      launchId,
      terminal: {
        backend: "tmux",
        ref: { machine: null, id: pane },
        ...(instanceStartedAt !== null ? { instanceStartedAt } : {}),
        legacyWindow,
      },
      orchestratorProject,
    };
  }
  return { launchId, terminal: null, orchestratorProject };
}

const liveOnly = (run: Run | null): Run | null => (run && run.ended_at === null ? run : null);

function newestEndedRun(runs: readonly (Run | null)[]): Run | null {
  let best: Run | null = null;
  for (const r of runs) {
    if (!r || r.ended_at === null) continue;
    if (!best || r.ended_at > best.ended_at! || (r.ended_at === best.ended_at && r.id > best.id)) {
      best = r;
    }
  }
  return best;
}

function sameDetachedScope(ended: Run, folder: string): boolean {
  if (ended.folder && resolve(ended.folder) === resolve(folder)) return true;
  const callerWs = workspaceHolding(folder);
  if (!callerWs) return false;
  if (ended.workspace_uid !== null && ended.workspace_uid === callerWs.uid) return true;
  return ended.folder !== "" && workspaceHolding(ended.folder)?.uid === callerWs.uid;
}

/**
 * Whether an ended run in this terminal is an active detach of the *current*
 * terminal instance rather than a stale detached run from a prior server or
 * host boot whose terminal ID (`t1`, `%0`) has since been reused.
 */
function isCurrentDetachedRun(
  ended: Run | null,
  terminal: CallerTerminal,
  folder: string | null,
  bootTimeMs: number,
): boolean {
  if (!ended || ended.end_reason !== "detached") return false;
  if (ended.ended_at !== null) {
    if (ended.ended_at < bootTimeMs) return false;
    if (terminal.instanceStartedAt != null && ended.ended_at < terminal.instanceStartedAt) return false;
  }
  if (folder !== null && !sameDetachedScope(ended, folder)) return false;
  return true;
}

/**
 * Who is asking, in this order: the run `launchId` names; else the live run
 * `runId` (the run a caller already acts as); else the live run in the
 * caller's `terminal`; else the live run of the workspace that holds
 * `folder`. A launch id is the session's own: one naming an ended run is a
 * session that outlived its run (a stop that missed it), and one naming
 * none isn't cuddy's. Either is no run's, and has no ticket of its own:
 * never the run in its terminal or workspace now, which is the one that
 * replaced it, and never its ticket. Similarly, a terminal whose most recent
 * ended run in this instance was explicitly `detached` (or a `launchId` whose
 * run was `detached`) stays detached even inside a workspace folder, never
 * silently falling back to `workspaceHolding(folder)`. Each call reads the
 * ledger afresh, so a chat adopted or detached after its tools started is
 * reflected at its next call.
 */
export function agentHere(o: {
  launchId: string | null;
  folder: string | null;
  runId?: number | null;
  terminal?: CallerTerminal | null;
  orchestratorProject?: string | null;
  /** Optional host boot epoch ms seam for tests; defaults to `Date.now() - os.uptime() * 1000`. */
  bootTimeMs?: number;
}): AgentHere {
  const launch = o.launchId ? { id: o.launchId, run: runByLaunchId(o.launchId) } : null;
  const detachedLaunch = launch?.run?.end_reason === "detached";
  const explicitRun = launch ? liveOnly(launch.run) : liveOnly(o.runId != null ? getRun(o.runId) : null);
  let terminalRun: Run | null = null;
  let detachedTerminal = false;
  if (!launch && !explicitRun && o.terminal) {
    // Check ALL live runs first (direct terminal ref, then legacy cuddy tmux window) before considering detached history.
    const direct = liveRunInTerminal(o.terminal.backend, o.terminal.ref);
    let legacyRef: { machine: null; id: string } | null = null;
    if (direct) {
      terminalRun = direct;
    } else if (o.terminal.backend === "tmux" && o.terminal.legacyWindow) {
      const win = o.terminal.legacyWindow();
      if (win) {
        legacyRef = { machine: null, id: win };
        terminalRun = liveRunInTerminal("tmux", legacyRef);
      }
    }
    if (!terminalRun) {
      const latestEnded = newestEndedRun([
        latestEndedRunInTerminal(o.terminal.backend, o.terminal.ref),
        legacyRef ? latestEndedRunInTerminal("tmux", legacyRef) : null,
      ]);
      const bootTimeMs = o.bootTimeMs ?? Date.now() - Math.floor(uptime() * 1000);
      detachedTerminal = isCurrentDetachedRun(latestEnded, o.terminal, o.folder, bootTimeMs);
    }
  }
  const knownRun = explicitRun ?? terminalRun;
  const rawOrchestratorProject = o.orchestratorProject?.trim() || null;
  if (!launch && !knownRun && rawOrchestratorProject !== null) {
    // Explicit orchestrator identity never impersonates a workspace run and fails closed if unregistered.
    if (!Object.hasOwn(listProjects(), rawOrchestratorProject)) {
      return {
        launch: null,
        run: null,
        workspace: null,
        ticket: null,
        project: null,
        unregisteredOrchestratorProject: rawOrchestratorProject,
      };
    }
    return {
      launch: null,
      run: null,
      workspace: null,
      ticket: null,
      project: rawOrchestratorProject,
      orchestratorProject: rawOrchestratorProject,
    };
  }
  const workspace =
    (knownRun?.workspace_uid ? getWorkspaceByUid(knownRun.workspace_uid) : null) ??
    (detachedTerminal || detachedLaunch ? null : o.folder ? workspaceHolding(o.folder) : null);
  const run = launch ? knownRun : (knownRun ?? (workspace ? liveRunOfWorkspace(workspace.uid) : null));
  const ticketId = launch && !run ? null : (run?.ticket_id ?? workspace?.ticket_id ?? null);
  const ticket = ticketId === null ? null : getTicketById(ticketId);
  const project = ticket?.project ?? workspace?.project ?? run?.project ?? (o.folder ? projectHolding(o.folder) : null);
  return { launch, run, workspace, ticket, project };
}

/** Who calls a verb, as its context says (VerbContext's own fields): the run it acts as, when an agent's, beside its launch id, orchestrator project, terminal, and folder. */
export interface VerbCaller {
  actor: Actor;
  actorRef: string | null;
  launchId?: string | null;
  terminal?: CallerTerminal | null;
  orchestratorProject?: string | null;
  cwd: string | null;
}

/** The run an agent's call acts as: its actorRef, the run's id; none for his. */
export const actingRunOf = (c: Pick<VerbCaller, "actor" | "actorRef">): number | null =>
  c.actor === "agent" && c.actorRef && /^\d+$/.test(c.actorRef) ? Number(c.actorRef) : null;

/** agentHere for a verb's caller: what every verb that works on "this ticket" asks. */
export const callerHere = (c: VerbCaller): AgentHere =>
  agentHere({
    launchId: c.launchId ?? null,
    folder: c.cwd,
    runId: actingRunOf(c),
    terminal: c.terminal ?? null,
    orchestratorProject: c.orchestratorProject ?? (c.actor === "agent" && c.actorRef ? filingOrchestratorProject(c.actorRef) : null),
  });

/**
 * The refusal for a session whose launch id names no live run, when it
 * asks for what only its own run may do or know (a note on its ticket,
 * which ticket that is), saying what follows; null for any other.
 */
export function runlessSession(here: AgentHere, follows: string): CuddyError | null {
  if (!here.launch || here.run) return null;
  const ended = here.launch.run;
  return new CuddyError(
    `${ended ? `This session's run (run ${ended.id}) has ended` : `cuddy has no run for this session's launch id (${here.launch.id})`}, so it is no run's: ${follows}.`,
    "SESSION_RUN_ENDED",
    {
      why: "cuddy knows a session by its launch id (CUDDY_LAUNCH_ID), and never takes it for the run working in its workspace now.",
      hint: "ticket_file still files what you found, as an agent cuddy can't name.",
    },
  );
}

const refuseNoAgent = (what: string): never => {
  throw new CuddyError(`${what} is for an agent cuddy knows, and no agent's run is here.`, "NO_AGENT_HERE", {
    why: "cuddy finds the agent by its session's launch id (CUDDY_LAUNCH_ID), or by the live run of the workspace it is in.",
    hint: 'File a ticket of your own with cuddy ticket new "<title>".',
  });
};

const required = (what: string, value: string): string => {
  const v = value.trim();
  if (v === "") throw new CuddyError(`${what} can't be empty.`, "USAGE");
  return v;
};

export interface Filing {
  title: string;
  description: string;
  reason: string;
}

/**
 * File a ticket for the agent `here` into his inbox: in its project (as
 * AgentHere has it), marked as filed by its run. `asAgent` says the caller
 * is an agent even when no run is known (an agent tool); otherwise there
 * must be a run. A run past MAX_FILINGS_PER_RUN filings is refused; one
 * cuddy can't name has no count to keep.
 */
const unregisteredOrchestratorError = (name: string): CuddyError =>
  new CuddyError(
    `This orchestrator is configured for unregistered project "${name}", so there is no project to file the ticket in.`,
    "NO_WORKSPACE_HERE",
    {
      hint: `If the project was renamed, restart the orchestrator (\`cuddy orchestrator stop ${name}\` and \`cuddy orchestrator start <new-name>\`), or register it with \`cuddy projects add\`.`,
    },
  );

export function fileTicket(here: AgentHere, filing: Filing, o: { asAgent: boolean; at?: number }): Ticket {
  const unregisteredOrch = here.run === null ? (here.unregisteredOrchestratorProject?.trim() || null) : null;
  if (unregisteredOrch !== null) throw unregisteredOrchestratorError(unregisteredOrch);
  const orchestratorProject = here.run === null ? (here.orchestratorProject?.trim() || null) : null;
  if (!here.run && orchestratorProject === null && !o.asAgent) refuseNoAgent("cuddy ticket file");
  if (orchestratorProject !== null && !Object.hasOwn(listProjects(), orchestratorProject)) {
    throw unregisteredOrchestratorError(orchestratorProject);
  }
  const project = orchestratorProject ?? here.project;
  if (!project || ((here.ticket?.draft || project === DRAFT_PROJECT) && !Object.hasOwn(listProjects(), project))) {
    throw new CuddyError(
      project
        ? `This draft chat is in "${project}", which is no registered project, so there is no project to file the ticket in.`
        : "This folder is in no cuddy workspace or project checkout, so there is no project to file the ticket in.",
      "NO_WORKSPACE_HERE",
      project ? { hint: "Promote the draft into a registered project first, or file from inside a registered project." } : undefined,
    );
  }
  const title = required("The title", filing.title);
  const reason = required("The reason", filing.reason);
  const runId = here.run?.id ?? null;
  const filedBy = orchestratorProject !== null ? filedByOrchestrator(orchestratorProject) : filedByAgent(runId);
  const actorRef = orchestratorProject !== null ? filedBy : runId === null ? null : String(runId);
  return getDb()
    .transaction((): Ticket => {
      // Counted under the write lock, so two filings at once can't both take the last one.
      if (runId !== null && countEventsOfRun(runId, "ticket.created") >= MAX_FILINGS_PER_RUN) {
        throw new CuddyError(`Run ${runId} has filed ${MAX_FILINGS_PER_RUN} tickets already, the most one run files.`, "FILING_CAP_REACHED", {
          why: "The inbox is the developer's to read: a run files what it can't leave unsaid, not everything it notices.",
          hint: 'Note the rest on your own ticket (ticket_note, or cuddy ticket note "<text>"), for the developer to file.',
        });
      }
      if (orchestratorProject !== null) {
        const openInbox = (
          getDb()
            .query("SELECT COUNT(*) AS n FROM tickets WHERE project = ? AND status = 'inbox' AND draft = 0 AND filed_by = ?")
            .get(project, filedBy) as { n: number }
        ).n;
        if (openInbox >= MAX_FILINGS_PER_RUN) {
          throw new CuddyError(
            `${orchestratorProject} Orchestrator already has ${MAX_FILINGS_PER_RUN} proposed tickets waiting in the inbox, the most allowed at once.`,
            "FILING_CAP_REACHED",
            {
              why: "The inbox is the developer's to read: an orchestrator proposes focused tickets rather than flooding the inbox.",
              hint: "Wait for the developer to start, refine, or archive existing proposals before proposing more.",
            },
          );
        }
      }
      const ticket = createTicket({
        project,
        title,
        description: filing.description.trim(),
        status: "inbox",
        filed_by: filedBy,
        filed_reason: reason,
      });
      appendEvent({
        kind: "ticket.created",
        actor: "agent",
        actor_ref: actorRef,
        project,
        ticket_id: ticket.id,
        workspace_uid: here.workspace?.uid ?? here.run?.workspace_uid ?? null,
        run_id: runId,
        data:
          orchestratorProject !== null
            ? { filed_from: null, filed_from_orchestrator: orchestratorProject, reason }
            : { filed_from: here.ticket?.slug ?? null, reason },
        at: o.at ?? ticket.created_at,
      });
      return ticket;
    })
    .immediate();
}

/** How a note heads its paragraph in the technical details: who wrote it, and when (UTC). */
export function noteHeading(runId: number | null, at: number): string {
  const when = new Date(at).toISOString().slice(0, 16).replace("T", " ");
  return `Note from ${runId === null ? "an agent" : `run ${runId}`}, ${when} UTC:`;
}

/** `text` appended to technical details, under a line that says who wrote it and when. */
export function withNote(details: string, text: string, runId: number | null, at: number): string {
  const note = `${noteHeading(runId, at)}\n${text}`;
  return details.trim() === "" ? note : `${details.trimEnd()}\n\n${note}`;
}

/**
 * Append a note to the technical details of the agent's own ticket. Only
 * those: its status, and every other field, stay as he left them.
 */
export function noteTicket(here: AgentHere, text: string, o: { asAgent: boolean; at?: number }): Ticket {
  const runless = runlessSession(here, "cuddy won't add its note to a ticket another run may have now");
  if (runless) throw runless;
  if (!here.run && !o.asAgent) refuseNoAgent("cuddy ticket note");
  const ticket = here.ticket;
  if (!ticket) {
    throw new CuddyError("This workspace has no ticket, so there is nothing to add a note to.", "NO_TICKET_HERE");
  }
  const note = required("The note", text);
  const at = o.at ?? Date.now();
  const runId = here.run?.id ?? null;
  return getDb()
    .transaction((): Ticket => {
      // Read inside the write, so a note added at the same moment isn't lost.
      const now = getTicketById(ticket.id)!;
      const updated = updateTicket(now.slug, { technical_details: withNote(now.technical_details, note, runId, at) });
      appendEvent({
        kind: "ticket.noted",
        actor: "agent",
        actor_ref: runId === null ? null : String(runId),
        project: now.project,
        ticket_id: now.id,
        workspace_uid: here.workspace?.uid ?? here.run?.workspace_uid ?? null,
        run_id: runId,
        data: { chars: note.length },
        at,
      });
      return updated;
    })
    .immediate();
}
