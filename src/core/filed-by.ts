/**
 * Who filed a ticket (tickets.filed_by, migration 0017), as the column
 * spells it: "you" for his, "agent:<run id>" for the run of an agent that
 * filed it, "orchestrator:<project>" for a project's orchestrator, or
 * "agent" when no run is known. Pure, with no imports, so the pure readers
 * (needs, the Chart, lineage) can use it.
 */

const ORCHESTRATOR_PREFIX = "orchestrator:";

/** filed_by for a ticket he made: the column's default. */
export const FILED_BY_YOU = "you";

/** filed_by for a ticket an agent filed. */
export const filedByAgent = (runId: number | null): string => (runId === null ? "agent" : `agent:${runId}`);

/** filed_by for a ticket a project's orchestrator filed. */
export const filedByOrchestrator = (project: string): string => `${ORCHESTRATOR_PREFIX}${project}`;

/** Whether filed_by names a project's orchestrator. */
export const isFiledByOrchestrator = (filedBy: string): boolean =>
  filedBy.startsWith(ORCHESTRATOR_PREFIX) && filedBy.length > ORCHESTRATOR_PREFIX.length;

/** The project an orchestrator filed_by names, or null. */
export function filingOrchestratorProject(filedBy: string): string | null {
  return isFiledByOrchestrator(filedBy) ? filedBy.slice(ORCHESTRATOR_PREFIX.length) : null;
}

/** Whether filed_by names an agent (a run, an unnamed agent, or a project's orchestrator). */
export const isFiledByAgent = (filedBy: string): boolean =>
  filedBy === "agent" || filedBy.startsWith("agent:") || isFiledByOrchestrator(filedBy);

/** The run a filed_by names, or null: his, an orchestrator's, or an agent with no run known. */
export function filingRun(filedBy: string): number | null {
  const m = /^agent:(\d+)$/.exec(filedBy);
  return m ? Number(m[1]) : null;
}
