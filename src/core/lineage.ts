/**
 * Pure ticket and session lineage resolution.
 *
 * Resolves `tickets.filed_by` (`"you"`, `"agent"`, `"agent:<runId>"`,
 * `"orchestrator:<project>"`) into structured display and liveness fields
 * shared by `chrome-bridge.ts`, `chrome-row-summaries.ts`,
 * `chrome-session-summary.ts`, `chrome-tickets.ts`, and `sea-snapshot.ts`,
 * with zero duplicated logic and zero I/O.
 */
import type { ChromeSessionLineage, ChromeTicketLineage } from "./chrome-protocol";
import { filingOrchestratorProject, filingRun, isFiledByAgent } from "./filed-by";

export interface RunTicketInfo {
  ticketSlug: string;
  ticketTitle: string;
}

export type RunTicketLookup = (runId: number) => RunTicketInfo | null;

export interface TicketLineage {
  filedByKind: "you" | "agent" | "orchestrator";
  filedByLabel: string | null;
  filedByProject: string | null;
  filedByTicketSlug: string | null;
  filedByOrchestratorLive: boolean | null;
  orchestratorGone: boolean;
}

/**
 * Resolve a ticket's `filed_by` into kind, display label, parent slug/project,
 * and orchestrator liveness. When `liveOrchestratorProjects` is `null` (unknown
 * or `hc` unreachable), orchestrator-filed tickets report
 * `filedByOrchestratorLive: null` and `orchestratorGone: false` so an
 * unreachable daemon never triggers false-positive gone banners.
 */
export function resolveTicketLineage(
  filedBy: string,
  lookupRunTicket: RunTicketLookup,
  liveOrchestratorProjects: ReadonlySet<string> | null,
): TicketLineage {
  const orchProject = filingOrchestratorProject(filedBy);
  if (orchProject !== null) {
    if (liveOrchestratorProjects === null) {
      return {
        filedByKind: "orchestrator",
        filedByLabel: `${orchProject} Orchestrator`,
        filedByProject: orchProject,
        filedByTicketSlug: null,
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      };
    }
    const live = liveOrchestratorProjects.has(orchProject);
    return {
      filedByKind: "orchestrator",
      filedByLabel: `${orchProject} Orchestrator`,
      filedByProject: orchProject,
      filedByTicketSlug: null,
      filedByOrchestratorLive: live,
      orchestratorGone: !live,
    };
  }
  if (isFiledByAgent(filedBy)) {
    const runId = filingRun(filedBy);
    if (runId !== null) {
      const parent = lookupRunTicket(runId);
      return {
        filedByKind: "agent",
        filedByLabel: parent ? parent.ticketSlug : `run ${runId}`,
        filedByProject: null,
        filedByTicketSlug: parent ? parent.ticketSlug : null,
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      };
    }
    return {
      filedByKind: "agent",
      filedByLabel: "agent",
      filedByProject: null,
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    };
  }
  return {
    filedByKind: "you",
    filedByLabel: null,
    filedByProject: null,
    filedByTicketSlug: null,
    filedByOrchestratorLive: null,
    orchestratorGone: false,
  };
}

/**
 * Ticket wire fields derived from `resolveTicketLineage`.
 * Omitted for human-filed tickets unless `includeYou` is set, keeping
 * summary/row payloads compact and backwards-compatible.
 */
export function ticketLineageFields(
  lineage: TicketLineage,
  filedReason: string | null,
  opts: { includeYou?: boolean } = {},
): ChromeTicketLineage & { filedBy?: "you" | "agent" } {
  if (lineage.filedByKind === "you") {
    if (!opts.includeYou) return {};
    return {
      filedBy: "you",
      filedByKind: "you",
      filedByLabel: null,
      filedByProject: null,
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
      filedReason: filedReason ?? null,
    };
  }
  return {
    filedBy: "agent",
    filedByKind: lineage.filedByKind,
    filedByLabel: lineage.filedByLabel,
    filedByProject: lineage.filedByProject,
    filedByTicketSlug: lineage.filedByTicketSlug,
    filedByOrchestratorLive: lineage.filedByOrchestratorLive,
    orchestratorGone: lineage.orchestratorGone,
    filedReason: filedReason ?? null,
  };
}

/** Session wire fields derived from `resolveTicketLineage`: empty for human-filed tickets. */
export function sessionLineageFields(lineage: TicketLineage | null): ChromeSessionLineage {
  if (!lineage || lineage.filedByKind === "you") return {};
  return {
    lineageKind: lineage.filedByKind,
    lineageLabel: lineage.filedByLabel,
    lineageProject: lineage.filedByProject,
    lineageTicketSlug: lineage.filedByTicketSlug,
    orchestratorGone: lineage.orchestratorGone,
  };
}

/** Set of project names that currently have a live, reachable orchestrator session. */
export function liveOrchestratorProjectsOf(
  sessions: readonly { role?: "orchestrator" | "host-auth" | null; project?: string | null; reachable?: boolean }[],
): Set<string> {
  const projects = new Set<string>();
  for (const s of sessions) {
    if (s.role === "orchestrator" && s.project && s.reachable !== false) {
      projects.add(s.project);
    }
  }
  return projects;
}
