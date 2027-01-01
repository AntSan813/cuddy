/**
 * cuddy.db's rows (tickets, tasks, annotations) as the Side Panel's pushes and
 * replies carry them. Pure: a row in, its wire summary out; who filed a
 * ticket resolves through the run lookup the caller hands in (lineage.ts).
 */
import type { Annotation } from "./annotations";
import type { ChromeAnnotationSummary, ChromeTaskSummary, ChromeTicketSummary } from "./chrome-protocol";
import { resolveTicketLineage, ticketLineageFields, type RunTicketLookup } from "./lineage";
import type { Task } from "./tasks";
import type { Ticket } from "./tickets";

/** A ticket as the Side Panel lists it, with who filed it. */
export function summarizeTicket(
  t: Ticket,
  lookupRun: RunTicketLookup = () => null,
  liveOrchestratorProjects: ReadonlySet<string> | null = null,
): ChromeTicketSummary {
  const lineage = resolveTicketLineage(t.filed_by, lookupRun, liveOrchestratorProjects);
  return {
    slug: t.slug,
    title: t.title,
    status: t.status,
    project: t.project,
    updatedAt: t.updated_at,
    // Said only of a draft: absent is "not a draft", as an older hub's summaries read.
    ...(t.draft ? { draft: true } : {}),
    ...ticketLineageFields(lineage, t.filed_reason),
  };
}

/** A task as the Side Panel lists it. */
export function summarizeTask(t: Task): ChromeTaskSummary {
  return {
    id: t.id,
    ticketSlug: t.ticketSlug,
    title: t.title,
    source: t.source,
    kind: t.kind,
    status: t.status,
    blockedReason: t.blockedReason,
    position: t.position,
    sessionId: t.sessionId,
    pageUrl: t.pageUrl,
    pageTitle: t.pageTitle,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    resolvedAt: t.resolvedAt,
    loopStepId: t.loopStepId,
    messages: t.messages.map(({ taskId, ...m }) => ({ ...m, threadId: taskId })),
  };
}

/** An annotation as the Side Panel lists it: what it pins and says, never the prompt it may keep queued. */
export function summarizeAnnotation(a: Annotation): ChromeAnnotationSummary {
  return {
    id: a.id,
    ticketSlug: a.ticketSlug,
    taskId: a.taskId,
    triageState: a.triageState,
    kind: a.kind,
    sessionId: a.sessionId,
    pageUrl: a.pageUrl,
    pageKey: a.pageKey,
    pageTitle: a.pageTitle,
    selector: a.selector,
    targetText: a.targetText,
    anchor: a.anchor,
    comment: a.comment,
    attachments: a.attachments,
    deliveryState: a.deliveryState,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}
