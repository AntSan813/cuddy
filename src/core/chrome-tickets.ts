/**
 * The Side Panel's Sea tab reads tickets on demand (tickets.list, ticket.get)
 * rather than through the recurring snapshots, so full descriptions never ride
 * every push. Pure: tickets and their reads in, the wire's shapes out; the
 * bridge (chrome-bridge.ts) does the reading.
 */
import {
  TICKET_PAGE_DEFAULT,
  TICKET_PAGE_MAX,
  type ChromeAnnotationSummary,
  type ChromeTaskSummary,
  type ChromeTicketCounts,
  type ChromeTicketDetail,
  type ChromeTicketList,
  type ChromeTicketQuery,
  type ChromeTicketRow,
} from "./chrome-protocol";
import { resolveTicketLineage, ticketLineageFields, type RunTicketLookup, type TicketLineage } from "./lineage";
import type { LoopSnapshot } from "./loop-schema";
import { isOpen, shippedSince } from "./needs";
import type { TicketPage } from "./ticket-page";
import { isValidStatus, rankKey, type Ticket, type TicketStatus } from "./tickets";
import { startOfDay } from "./when";
import { CuddyError } from "../ui";

/** What each status asks of him, most first: the list's order. */
const URGENCY: Readonly<Record<TicketStatus, number>> = { blocked: 0, in_progress: 1, in_review: 2, refined: 3, inbox: 4, done: 5, archived: 6 };

export type ListedTicket = Pick<Ticket, "id" | "slug" | "title" | "status" | "project" | "rank" | "updated_at"> &
  Partial<Pick<Ticket, "filed_by" | "filed_reason">>;

export interface TicketListLineageContext {
  lookupRun: RunTicketLookup;
  /** Projects with a live reachable orchestrator, or `null` when unknown / `hc` unreachable. */
  liveOrchestratorProjects: ReadonlySet<string> | null;
}

export interface SelectedTicketPage {
  page: ListedTicket[];
  total: number;
  nextCursor: string | null;
  counts: ChromeTicketCounts;
}

/** Blocked, in progress, in review, ready, to do: his Chart order within each; done and archived newest first. */
function byUrgency(a: ListedTicket, b: ListedTicket): number {
  const byStatus = URGENCY[a.status] - URGENCY[b.status];
  if (byStatus !== 0) return byStatus;
  if (a.status === "done" || a.status === "archived") return b.updated_at - a.updated_at || b.id - a.id;
  return rankKey(a) - rankKey(b) || a.id - b.id;
}

/** The filter pills' counts over a project's tickets (archived ones aside), whatever the list is filtered by. */
export function ticketCounts(tickets: readonly ListedTicket[], now: number): ChromeTicketCounts {
  const today = shippedSince(startOfDay(now));
  const count = (pick: (t: ListedTicket) => boolean) => tickets.filter(pick).length;
  return {
    open: count((t) => isOpen(t.status)),
    blocked: count((t) => t.status === "blocked"),
    doing: count((t) => t.status === "in_progress"),
    review: count((t) => t.status === "in_review"),
    queued: count((t) => t.status === "inbox" || t.status === "refined"),
    doneToday: count(today),
  };
}

/** A query's statuses and page size as the hub takes them; a CuddyError for one it can't. */
export function checkTicketQuery(q: ChromeTicketQuery): { statuses: TicketStatus[]; offset: number; limit: number } {
  const statuses = q.statuses ?? [];
  const bad = statuses.find((s) => !isValidStatus(s));
  if (bad !== undefined) throw new CuddyError(`Unknown ticket status "${bad}".`, "INVALID_TICKET_QUERY", { field: "statuses" });
  const offset = q.cursor === undefined ? 0 : /^\d+$/.test(q.cursor) ? Number(q.cursor) : NaN;
  if (!Number.isSafeInteger(offset)) throw new CuddyError(`Not a ticket list cursor: "${q.cursor}".`, "INVALID_TICKET_QUERY", { field: "cursor" });
  const limit = q.limit === undefined ? TICKET_PAGE_DEFAULT : Math.min(TICKET_PAGE_MAX, Math.max(1, Math.floor(q.limit)));
  if (!Number.isFinite(limit)) throw new CuddyError("A ticket list's limit is a number.", "INVALID_TICKET_QUERY", { field: "limit" });
  return { statuses, offset, limit };
}

/**
 * Validate, filter, sort, and slice one page of `q` over `all` before
 * resolving thread counts or lineage, so async callers can inspect only the
 * returned page before deciding whether live `hc` liveness must be queried.
 */
export function selectTicketPage(
  all: readonly ListedTicket[],
  q: ChromeTicketQuery,
  now: number,
): SelectedTicketPage {
  const { statuses, offset, limit } = checkTicketQuery(q);
  const ofProject = q.project ? all.filter((t) => t.project === q.project) : all;
  const today = shippedSince(startOfDay(now));
  const matching = ofProject
    .filter((t) => (statuses.length > 0 ? statuses.includes(t.status) : t.status !== "archived"))
    .filter((t) => q.period !== "today" || today(t))
    .sort(byUrgency);
  const page = matching.slice(offset, offset + limit);
  const end = offset + page.length;
  return {
    page,
    total: matching.length,
    nextCursor: end < matching.length ? String(end) : null,
    counts: ticketCounts(ofProject.filter((t) => t.status !== "archived"), now),
  };
}

/** Format an already-sliced `SelectedTicketPage` with thread counts and lineage fields. */
export function formatTicketPage(
  selected: SelectedTicketPage,
  threadsOn: (slug: string) => number,
  lineageCtx?: TicketListLineageContext,
): ChromeTicketList {
  const lookupRun = lineageCtx?.lookupRun ?? (() => null);
  const liveOrch = lineageCtx ? lineageCtx.liveOrchestratorProjects : null;
  return {
    tickets: selected.page.map((t): ChromeTicketRow => {
      const lineage = t.filed_by ? resolveTicketLineage(t.filed_by, lookupRun, liveOrch) : null;
      return {
        slug: t.slug,
        title: t.title,
        status: t.status,
        project: t.project,
        updatedAt: t.updated_at,
        threadCount: threadsOn(t.slug),
        ...(lineage ? ticketLineageFields(lineage, t.filed_reason ?? null) : {}),
      };
    }),
    total: selected.total,
    nextCursor: selected.nextCursor,
    counts: selected.counts,
  };
}

/**
 * One page of `q` over `all` (every ticket, any project), each row with its
 * active annotation threads (`threadsOn`, asked only of the page's rows).
 * "Done today" is the Deck's shipped-today predicate (needs.ts
 * shippedSince), never every done ticket.
 */
export function ticketListPage(
  all: readonly ListedTicket[],
  q: ChromeTicketQuery,
  now: number,
  threadsOn: (slug: string) => number,
  lineageCtx?: TicketListLineageContext,
): ChromeTicketList {
  return formatTicketPage(selectTicketPage(all, q, now), threadsOn, lineageCtx);
}

/** What ticket.get answers: a ticket's page (ticket-page.ts) as plain data, with its loop, tasks and pending pins. */
export function ticketDetailOf(
  page: Pick<TicketPage, "ticket" | "filed" | "waitsOn" | "holdsUp" | "workspace" | "peek">,
  extra: { loop: LoopSnapshot; tasks: ChromeTaskSummary[]; annotations: ChromeAnnotationSummary[]; lineage?: TicketLineage },
): ChromeTicketDetail {
  const t = page.ticket;
  const ws = page.workspace;
  const lineage = extra.lineage ?? resolveTicketLineage(t.filed_by, () => null, null);
  return {
    slug: t.slug,
    title: t.title,
    status: t.status,
    project: t.project,
    deliverable: t.deliverable ?? "change",
    isEpic: t.is_epic,
    description: t.description,
    requirements: t.requirements,
    technicalDetails: t.technical_details,
    story: t.story,
    blockedReason: t.blocked_reason,
    externalRef: t.external_ref,
    ...ticketLineageFields(lineage, t.filed_reason, { includeYou: true }),
    filedBy: page.filed.by,
    ...(t.draft ? { draft: true } : {}),
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    waitsOn: page.waitsOn.map(({ slug, title, status }) => ({ slug, title, status })),
    holdsUp: page.holdsUp.map(({ slug, title, status }) => ({ slug, title, status })),
    workspace: ws && { branch: ws.branch, slug: ws.slug, machine: ws.machine },
    sessionKey: page.peek.session?.key ?? null,
    loop: extra.loop,
    tasks: extra.tasks,
    annotations: extra.annotations,
  };
}
