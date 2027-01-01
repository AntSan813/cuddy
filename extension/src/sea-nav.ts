/**
 * The Sea navigation: a small stack of full-width views — the
 * overview (sea-view.ts), a project's tickets, and one ticket whole — with a
 * Back bar above them. The Side Panel's Ticket pane mounts it, and so does
 * the full-tab workspace (app.ts), which keeps its hash in step through
 * `onRouteChange`. Projects and tickets open here, never on the hub's site.
 *
 * - A project's view: its ticket route, filter pills and ticket rows, read on
 *   demand through tickets.list. Back returns to the filter and scroll left.
 * - A ticket's view: its head, its bar (a draft's Promote, Give it a
 *   workspace: ticket-bar.ts), description (Markdown drawn as DOM, never
 *   innerHTML), its interactive Dev Loop DAG (loop-dag.ts, on both surfaces,
 *   started or not), his pins and tasks with Reply & Unblock, pending pins,
 *   and the agent's plan, from ticket.get and the panel's pushed state; in
 *   the full tab (`showTimeline`) also its Timeline, read from
 *   insights.ticket the first time he unfolds it.
 * - Browsing never rebinds the tab's session: only an explicit Attach does
 *   (deps.attach). A reply from a ticket's view goes to that task's own
 *   session (or its ticket's one live agent), never the attached tab's.
 * - A pushed snapshot redraws the view shown in place; the route stays.
 * - Hub links (/chart?project=…, /t/<slug>) clicked anywhere in the panel
 *   open here too (interceptHubLinks); other links open as before.
 *
 * The views are built as escaped strings (pure, testable without a DOM), as
 * sea-view.ts and loop-dag.ts are; the mount holds the stack, what was
 * read, his drafts and folds, and wires one set of delegated listeners.
 */
import {
  TICKET_PAGE_DEFAULT,
  TICKET_PAGE_MAX,
  type ChromeAnnotationSummary,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeTaskSummary,
  type ChromeTicketCounts,
  type ChromeTicketDetail,
  type ChromeTicketList,
  type ChromeTicketQuery,
  type ChromeTicketRow,
  type ChromeTicketSummary,
  type LoopSnapshot,
} from "../../src/core/chrome-protocol";
import { renderMarkdownDom } from "../../src/core/markdown";
import type { TicketStatus } from "../../src/core/tickets";
import { cls, html, raw, type Html } from "../../src/web/html";
import { createFocusKeeper } from "./focus-keeper";
import { ticketTimelineHtml, type TicketTimelineModel, type TimelineLoad } from "./insights-view";
import { isTicketStartable, lineageBadgesHtml } from "./lineage-badge";
import { mountLoopDag, type LoopDagModel } from "./loop-dag";
import type { LoopStripAction } from "./loop-strip";
import type { ExtensionStateSnapshot, PanelHubRequest, PanelHubResultFor } from "./messages";
import { LOST_WORKER, requestId } from "./panel-port";
import { annotationTargetLabel } from "./pending-triage";
import { dotted, plural, portfolioCounts, seaViewHtml, type SeaViewContext } from "./sea-view";
import { hubOriginOf, shortSessionLabel } from "./session-format";
import { openTabIndex } from "./tab-focus";
import { unblockReplyNotice } from "./tasks-view";
import { formatRelativeTime, taskStatusLabel } from "./thread-format";
import { createTicketBar, ticketBarHtml, type TicketBarModel } from "./ticket-bar";

// ── Routes ──────────────────────────────────────────────────────────────────

/** A project view's filter: its pills, and the stops of its ticket route. */
export type TicketFilter = "open" | "blocked" | "doing" | "review" | "queued" | "done-today";

export type SeaRoute = { view: "overview" } | { view: "project"; project: string; filter: TicketFilter } | { view: "ticket"; slug: string };

/** A panel tab a hub link was followed from: Back returns there. */
export type ReturnTab = "terminal" | "threads";

const OPEN_STATUSES: TicketStatus[] = ["inbox", "refined", "in_progress", "blocked", "in_review"];

/** Each filter: its pill's label, the count it shows, and what it asks tickets.list. */
export const TICKET_FILTERS: readonly { id: TicketFilter; label: string; count: keyof ChromeTicketCounts; query: Pick<ChromeTicketQuery, "statuses" | "period"> }[] = [
  { id: "open", label: "Open", count: "open", query: { statuses: OPEN_STATUSES } },
  { id: "blocked", label: "Blocked", count: "blocked", query: { statuses: ["blocked"] } },
  { id: "doing", label: "Doing", count: "doing", query: { statuses: ["in_progress"] } },
  { id: "review", label: "Review", count: "review", query: { statuses: ["in_review"] } },
  { id: "queued", label: "Queued", count: "queued", query: { statuses: ["inbox", "refined"] } },
  // The Deck's shipped-today predicate on the hub, never every done ticket.
  { id: "done-today", label: "Done today", count: "doneToday", query: { statuses: ["done"], period: "today" } },
];

const filterOf = (id: TicketFilter) => TICKET_FILTERS.find((f) => f.id === id)!;

export const isTicketFilter = (v: string | undefined | null): v is TicketFilter => TICKET_FILTERS.some((f) => f.id === v);

/** The ticket route's stops, left to right. */
export const ROUTE_STOPS: readonly TicketFilter[] = ["queued", "blocked", "doing", "review", "done-today"];

/** What tickets.list is asked for a project view's page. */
export const ticketQueryOf = (project: string, filter: TicketFilter, page: { cursor?: string; limit?: number } = {}): ChromeTicketQuery => ({
  project,
  ...filterOf(filter).query,
  ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
  ...(page.limit !== undefined ? { limit: page.limit } : {}),
});

/** The project view's filter for a Chart link's `status` (a comma list): its one stage, queued for to do and ready, else open. */
function filterOfChartStatus(status: string | null): TicketFilter {
  const asked = new Set((status ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if (asked.size === 0) return "open";
  if ([...asked].every((s) => s === "inbox" || s === "refined")) return "queued";
  if (asked.size > 1) return "open";
  const only = [...asked][0];
  return only === "blocked" ? "blocked" : only === "in_progress" ? "doing" : only === "in_review" ? "review" : only === "done" ? "done-today" : "open";
}

/**
 * The panel view a link on the connected hub names: `/chart?project=…`
 * (with its status filter) a project's, `/t/<slug>` a ticket's. Null for
 * anything else — another origin, another page, a malformed URL — which
 * opens as it always did. Pure.
 */
export function parseInternalHubLink(url: string, hubOrigin: string | null): SeaRoute | null {
  if (!hubOrigin) return null;
  try {
    const u = new URL(url);
    if (u.origin !== new URL(hubOrigin).origin) return null;
    const ticket = /^\/t\/([^/]+)\/?$/.exec(u.pathname);
    if (ticket) {
      const slug = decodeURIComponent(ticket[1]!).trim();
      return slug ? { view: "ticket", slug } : null;
    }
    const project = u.pathname.replace(/\/$/, "") === "/chart" ? u.searchParams.get("project")?.trim() : null;
    return project ? { view: "project", project, filter: filterOfChartStatus(u.searchParams.get("status")) } : null;
  } catch {
    return null;
  }
}

// ── The stack ───────────────────────────────────────────────────────────────

export interface StackEntry {
  route: SeaRoute;
  /** Where he had scrolled when he left it. */
  scrollTop: number;
  /** The control he left it by, to focus again on Back. */
  focus: string | null;
  /** Set when a hub link opened it from another tab: Back goes there. */
  returnTab: ReturnTab | null;
}

export const OVERVIEW: StackEntry = { route: { view: "overview" }, scrollTop: 0, focus: null, returnTab: null };

/** How deep the stack goes; older views drop off, the overview never. */
const MAX_DEPTH = 24;

export const sameRoute = (a: SeaRoute, b: SeaRoute): boolean => JSON.stringify(a) === JSON.stringify(b);

/** `route` opened on top, the view he leaves keeping his place in it. Pure. */
export function pushRoute(stack: readonly StackEntry[], route: SeaRoute, leaving: { scrollTop: number; focus: string | null }, returnTab: ReturnTab | null = null): StackEntry[] {
  const top = stack.at(-1)!;
  if (sameRoute(top.route, route) && returnTab === null) return [...stack];
  const next = [...stack.slice(0, -1), { ...top, scrollTop: leaving.scrollTop, focus: leaving.focus }, { route, scrollTop: 0, focus: null, returnTab }];
  return next.length > MAX_DEPTH ? [next[0]!, ...next.slice(next.length - MAX_DEPTH + 1)] : next;
}

/** Back one view; the overview stays. Pure. */
export const popRoute = (stack: readonly StackEntry[]): StackEntry[] => (stack.length > 1 ? stack.slice(0, -1) : [...stack]);

/** The view shown, its route changed in place (a filter picked), from its top. Pure. */
export const replaceTop = (stack: readonly StackEntry[], route: SeaRoute): StackEntry[] => [...stack.slice(0, -1), { ...stack.at(-1)!, route, scrollTop: 0 }];

/** What the Back bar says, or null on the overview. Pure. */
export function backLabel(stack: readonly StackEntry[]): string | null {
  if (stack.length < 2) return null;
  const top = stack.at(-1)!;
  if (top.returnTab) return top.returnTab === "threads" ? "Back to Tasks" : "Back to Terminal";
  const prev = stack.at(-2)!.route;
  return prev.view === "overview" ? "Back to Sea" : prev.view === "project" ? `Back to ${prev.project}` : `Back to ${prev.slug}`;
}

// ── Views ───────────────────────────────────────────────────────────────────

/** Something read from the hub: on its way, read, or why not. */
export type Load<T> = { state: "loading" } | { state: "error"; error: string } | ({ state: "ok" } & T);

/** One project view's list as read so far. `more` is the next page's state: idle, on its way, or why it failed. */
export type TicketListLoad = Load<{ rows: ChromeTicketRow[]; total: number; nextCursor: string | null; more: "idle" | "loading" | { error: string } }>;

/** A ticket status as a word on a badge. */
export const STATUS_WORD: Readonly<Record<TicketStatus, string>> = {
  inbox: "To do",
  refined: "Ready",
  in_progress: "Doing",
  blocked: "Blocked",
  in_review: "Review",
  done: "Done",
  archived: "Archived",
};

const statusBadge = (status: TicketStatus): Html => html`<span class="${cls("tstatus", `st-${status}`)}">${STATUS_WORD[status] ?? status}</span>`;

const notConnected = html`<p class="sv-stale">Offline: connect to cuddy serve to read it.</p>`;

const failure = (error: string, what: string): Html =>
  html`<div class="sv-error" role="alert"><p>Couldn't read ${what}: ${error}</p><button type="button" class="btn sm ghost" data-sv-retry>Try again</button></div>`;

export interface ProjectViewModel {
  project: string;
  filter: TicketFilter;
  /** The project's counts: the last list's, else its card's; null while unknown. */
  counts: ChromeTicketCounts | null;
  list: TicketListLoad | null;
  connected: boolean;
  /** Ticket slugs that currently have a live agent run (one-click Start is hidden on those). */
  liveSlugs?: ReadonlySet<string>;
  /** Ticket slugs whose `ticket.start` call is currently in flight. */
  startingSlugs?: ReadonlySet<string>;
  /** Whether this project is registered on the hub (defaults to true when omitted). */
  projectRegistered?: boolean;
}

/** One ticket row: slug, status, lineage, title, optional inbox reason, threads, and one-click Start when startable. */
function ticketRow(t: ChromeTicketRow, m: ProjectViewModel): Html {
  const lineage = lineageBadgesHtml({ kind: t.filedByKind, label: t.filedByLabel, orchestratorGone: t.orchestratorGone });
  const reason = t.status === "inbox" ? t.filedReason?.trim() ?? "" : "";
  const hasLive = m.liveSlugs?.has(t.slug) ?? false;
  const starting = m.startingSlugs?.has(t.slug) ?? false;
  const canStart = isTicketStartable(t, hasLive, m.projectRegistered);
  const startBtn =
    (canStart || starting) &&
    html`<button type="button" class="btn sm pd-start-btn" data-ticket-start="${t.slug}"${starting || !m.connected ? html` disabled` : null} title="Create workspace if needed and start an agent on ${t.slug}">${starting ? "Starting…" : "Start"}</button>`;
  return html`<li class="pd-item"><button type="button" class="pd-row" data-sv-ticket="${t.slug}" data-status="${t.status}" title="Open ${t.slug}"><span class="pd-row-top"><code class="pd-slug">${t.slug}</code>${statusBadge(t.status)}${lineage}<span class="${cls("pd-threads", t.threadCount === 0 && "is-zero")}">${plural(t.threadCount, "thread")}</span></span><span class="pd-row-title">${t.title}</span>${reason && html`<span class="pd-row-reason" data-ticket-reason title="${reason}">${reason}</span>`}</button>${startBtn && html`<div class="pd-item-act">${startBtn}</div>`}</li>`;
}

function routeCard(m: ProjectViewModel): Html {
  const counts = m.counts;
  return html`<section class="pd-route" aria-label="Ticket route"><div class="pd-route-h"><h3>Ticket route</h3><span class="sv-tier-meta">${counts ? plural(counts.open, "open ticket") : "…"}</span></div>
  <ol class="route-line" style="--stops:${ROUTE_STOPS.length}">${ROUTE_STOPS.map((id) => {
    const f = filterOf(id);
    const n = counts?.[f.count] ?? null;
    return html`<li class="${cls("rstop", `st-${id}`, n === 0 && "is-zero", m.filter === id && "is-current")}"><button type="button" class="rnode" data-sv-filter="${id}" aria-pressed="${String(m.filter === id)}" title="${f.label}${n !== null ? `: ${plural(n, "ticket")}` : ""}"><span class="rmark" aria-hidden="true"></span><span class="rl">${f.label}</span><b class="rn tnum">${n ?? "–"}</b></button></li>`;
  })}</ol></section>`;
}

function filterPills(m: ProjectViewModel): Html {
  return html`<div class="pd-filters" role="group" aria-label="Filter ${m.project}'s tickets">${TICKET_FILTERS.map((f) => {
    const n = m.counts?.[f.count] ?? null;
    return html`<button type="button" class="${cls("pd-pill", n === 0 && "is-zero")}" data-sv-filter="${f.id}" aria-pressed="${String(m.filter === f.id)}">${f.label}${n !== null && html` <span class="tnum">${n}</span>`}</button>`;
  })}</div>`;
}

function listBody(m: ProjectViewModel): Html {
  const list = m.list;
  if (!list) return m.connected ? html`<p class="sv-quiet">Loading tickets…</p>` : notConnected;
  if (list.state === "loading") return html`<p class="sv-quiet" aria-live="polite">Loading tickets…</p>`;
  if (list.state === "error") return failure(list.error, `${m.project}'s tickets`);
  const f = filterOf(m.filter);
  const what = m.filter === "done-today" ? plural(list.total, "ticket") + " done today" : m.filter === "open" ? plural(list.total, "open ticket") : `${list.total} ${f.label.toLowerCase()}`;
  const more = list.more;
  return html`<p class="pd-list-h"><span>${what}</span><span>${m.filter === "done-today" ? "Newest first" : "Most urgent first"}</span></p>${
    list.rows.length > 0 ? html`<ul class="pd-list">${list.rows.map((r) => ticketRow(r, m))}</ul>` : html`<p class="sv-quiet">${m.filter === "done-today" ? "Nothing shipped today yet." : `No ${m.filter === "open" ? "open" : f.label.toLowerCase()} tickets.`}</p>`
  }${
    list.nextCursor !== null &&
    (typeof more === "object"
      ? failure(more.error, "the next page")
      : html`<button type="button" class="btn sm ghost pd-more" data-sv-more${more === "loading" ? html` disabled` : null}>${more === "loading" ? "Loading…" : `Show ${list.total - list.rows.length} more`}</button>`)
  }`;
}

/** A project's view: its name, shipped today, the ticket route, the filters and the list. Pure. */
export function projectViewHtml(m: ProjectViewModel): string {
  const shipped = m.counts?.doneToday ?? 0;
  return html`<div class="sv-detail sv-project" data-sv-view="project" data-project="${m.project}">
  <header class="pd-h"><p class="sv-kicker">Project</p><div class="pd-h-row"><h2 class="pd-name">${m.project}</h2>${
    shipped > 0 && html`<button type="button" class="pd-shipped" data-sv-filter="done-today"><span aria-hidden="true">✓</span> ${shipped} shipped today</button>`
  }</div></header>
  ${!m.connected && notConnected}
  ${routeCard(m)}
  ${filterPills(m)}
  ${listBody(m)}
</div>`.text;
}

/** His pins and plain tasks on a ticket that aren't done, blocked first, then in board order; the agent's plan in its order. Pure. */
export function ticketTaskItems(tasks: readonly ChromeTaskSummary[], slug: string): { mine: ChromeTaskSummary[]; plan: ChromeTaskSummary[] } {
  const onTicket = tasks.filter((t) => t.ticketSlug === slug);
  const blocked = (t: ChromeTaskSummary) => Number(t.blockedReason !== null);
  return {
    mine: onTicket.filter((t) => t.source === "human" && t.status !== "done").sort((a, b) => blocked(b) - blocked(a) || a.position - b.position || a.createdAt - b.createdAt),
    plan: onTicket.filter((t) => t.source === "agent").sort((a, b) => a.position - b.position || a.createdAt - b.createdAt),
  };
}

/**
 * Who a reply from a ticket's view reaches, as the hub picks it
 * (chrome-bridge.ts unblockReplyFromPanel, sent no sessionId): the task's
 * own session, else its ticket's one live agent; never the tab's. Null
 * when there is none to tell, or its own isn't live. Pure.
 */
export function replyRecipient(task: Pick<ChromeTaskSummary, "sessionId" | "ticketSlug">, sessions: readonly ChromeSessionSummary[]): ChromeSessionSummary | null {
  if (task.sessionId) return sessions.find((s) => s.key === task.sessionId) ?? null;
  const onTicket = sessions.filter((s) => s.ticketSlug === task.ticketSlug && s.kind !== "shell" && s.controllable);
  return onTicket.length === 1 ? onTicket[0]! : null;
}

/** How many requirements a ticket lists: its list items, else its non-empty lines. */
export function requirementCount(text: string): number {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const items = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l));
  return items.length > 0 ? items.length : lines.length;
}

export interface TicketViewModel {
  slug: string;
  /** What the panel knows before ticket.get answers: its pushed summary. */
  summary: ChromeTicketSummary | null;
  detail: Load<{ ticket: ChromeTicketDetail }> | null;
  /** The live session on it, with whether it attaches here and is the one attached. */
  session: { key: string; label: string; attachable: boolean; attached: boolean } | null;
  /** Its bar (a draft's Promote, Give it a workspace); null before anything about it is known. */
  bar: TicketBarModel | null;
  mine: ChromeTaskSummary[];
  pending: ChromeAnnotationSummary[];
  plan: ChromeTaskSummary[];
  /** Each of his items' reply recipient's label (replyRecipient), by task id; null for none. */
  recipients: ReadonlyMap<string, string | null>;
  ui: { descOpen: boolean; planOpen: boolean; unblockOpen: string | null; sending: string | null; drafts: ReadonlyMap<string, string> };
  /** Its Timeline fold; null where none is shown (the Side Panel, kept lean). */
  timeline: TicketTimelineModel | null;
  /** Whether one-click `ticket.start` is currently in flight for this ticket. */
  starting?: boolean;
  /** Whether `orchestrator.start` is currently in flight for this ticket's filing orchestrator. */
  restartingOrch?: boolean;
  /** Whether the ticket's project is registered on the hub (defaults to true when omitted). */
  projectRegistered?: boolean;
  connected: boolean;
  now: number;
}

const DESC_FIELDS: readonly { key: "description" | "requirements" | "technicalDetails" | "story"; label: string | null }[] = [
  { key: "description", label: null },
  { key: "requirements", label: "Requirements" },
  { key: "technicalDetails", label: "Technical details" },
  { key: "story", label: "Story" },
];

function description(m: TicketViewModel): Html {
  const d = m.detail;
  if (!d) return m.connected ? html`<p class="sv-quiet">Loading the ticket…</p>` : notConnected;
  if (d.state === "loading") return html`<p class="sv-quiet" aria-live="polite">Loading the ticket…</p>`;
  if (d.state === "error") return failure(d.error, m.slug);
  const t = d.ticket;
  const fields = DESC_FIELDS.filter((f) => t[f.key].trim() !== "");
  const reqs = t.requirements.trim() ? requirementCount(t.requirements) : 0;
  const mention = (label: string, list: ChromeTicketDetail["waitsOn"]) =>
    list.length > 0 &&
    html`<p class="td-links"><span>${label}</span> ${list.map((x) => html`<button type="button" class="ctx-ticket typed" data-sv-ticket="${x.slug}" title="${x.title} · ${STATUS_WORD[x.status]}">${x.slug}</button> `)}</p>`;
  return html`<details class="td-desc" data-sv-fold="desc"${m.ui.descOpen ? html` open` : null}>
  <summary><span class="sv-caret-r" aria-hidden="true">›</span><h3>Description</h3><span class="sv-tier-meta">${reqs > 0 ? plural(reqs, "requirement") : ""}</span></summary>
  <div class="td-desc-body" data-updated="${t.updatedAt}">${
    fields.length > 0
      ? fields.map((f) => html`${f.label && html`<p class="td-field">${f.label}</p>`}<div class="md-body td-md" data-sv-md="${f.key}"></div>`)
      : html`<p class="sv-quiet">No description yet.</p>`
  }${t.blockedReason && html`<p class="td-field">Blocked because</p><p class="td-reason">${t.blockedReason}</p>`}${mention("Waits on", t.waitsOn)}${mention("Holds up", t.holdsUp)}${
    t.workspace && html`<p class="td-links"><span>Workspace</span> <code>${t.workspace.branch}</code>${t.workspace.machine && ` on ${t.workspace.machine}`}</p>`
  }</div>
</details>`;
}

const KIND_WORD = (t: ChromeTaskSummary): string => (t.kind === "task" ? "Task" : "Pin");

function unblockForm(t: ChromeTaskSummary, m: TicketViewModel): Html {
  const draft = m.ui.drafts.get(t.id) ?? "";
  const sending = m.ui.sending === t.id;
  const to = m.recipients.get(t.id) ?? null;
  return html`<form class="td-unblock" data-sv-unblock-form="${t.id}">
  <textarea class="td-unblock-input" data-sv-unblock-input="${t.id}" rows="3" aria-label="Your reply to: ${t.title}" placeholder="Your answer">${draft}</textarea>
  <div class="td-unblock-actions"><span class="td-recipient">${to ? html`Sends to <b>${to}</b>` : "No live session to tell: saved and unblocked"}</span><button type="button" class="btn sm ghost" data-sv-unblock-cancel>Cancel</button><button type="submit" class="btn sm" data-sv-unblock-send="${t.id}"${sending || !draft.trim() || !m.connected ? html` disabled` : null}>${sending ? "Sending…" : "Reply & Unblock"}</button></div>
</form>`;
}

function itemCard(t: ChromeTaskSummary, m: TicketViewModel): Html {
  const blocked = t.blockedReason !== null;
  const replies = t.messages.length;
  const to = m.recipients.get(t.id) ?? null;
  return html`<article class="${cls("td-item", blocked && "is-blocked", t.kind !== "task" && "is-pin")}" data-sv-task="${t.id}">
  <div class="td-item-top">${html`<span class="${cls("tbadge", blocked && "is-blocked")}">${taskStatusLabel(t)}</span>`}<span class="td-kind">${KIND_WORD(t)}</span><span class="td-age tnum">${formatRelativeTime(t.updatedAt, m.now)}</span></div>
  <p class="td-item-title">${t.title}</p>
  ${blocked && html`<p class="td-reason">${t.blockedReason}</p>`}
  <div class="td-item-foot"><span class="td-item-meta">${dotted([replies > 0 && (replies === 1 ? "1 reply" : `${replies} replies`), to])}</span>${
    blocked && m.ui.unblockOpen !== t.id && html`<button type="button" class="btn sm td-unblock-open" data-sv-unblock="${t.id}"${m.connected ? null : html` disabled`}>Reply &amp; Unblock</button>`
  }</div>
  ${blocked && m.ui.unblockOpen === t.id && unblockForm(t, m)}
</article>`;
}

const pendingCard = (a: ChromeAnnotationSummary, now: number): Html =>
  html`<article class="td-item is-pending" data-sv-annotation="${a.id}"><div class="td-item-top"><span class="td-kind">Pin</span><span class="tbadge is-pending">Pending annotation</span><span class="td-age tnum">${formatRelativeTime(a.updatedAt, now)}</span></div><p class="td-item-title">${annotationTargetLabel(a)}</p>${
    a.comment.trim() && html`<p class="td-quote">“${a.comment.trim()}”</p>`
  }</article>`;

const STEP_MARK: Readonly<Record<string, string>> = { done: "✓", doing: "●", review: "◐", todo: "○", blocked: "!" };

function agentPlan(m: TicketViewModel): Html | null {
  if (m.plan.length === 0) return null;
  const done = m.plan.filter((t) => t.status === "done").length;
  const active = m.plan.filter((t) => t.status === "doing").length;
  const stepState = (t: ChromeTaskSummary) => (t.blockedReason !== null && t.status !== "done" ? "blocked" : t.status);
  return html`<details class="td-plan" data-sv-fold="plan"${m.ui.planOpen ? html` open` : null}>
  <summary><span class="sv-caret-r" aria-hidden="true">›</span><span class="td-plan-title">Agent plan (${m.plan.length})</span><span class="sv-tier-meta">${dotted([`${done} complete`, active > 0 && `${active} active`])}</span></summary>
  <ol class="td-steps">${m.plan.map(
    (t) =>
      html`<li class="td-step" data-sv-task="${t.id}" data-status="${stepState(t)}"><span class="td-step-mark" aria-hidden="true">${STEP_MARK[stepState(t)] ?? "○"}</span><span class="td-step-title">${t.title}</span>${t.blockedReason && t.status !== "done" && html`<span class="td-reason">${t.blockedReason}</span>`}</li>`,
  )}</ol>
</details>`;
}

/** A ticket's view: its head, description, loop slot, his pins and tasks, pending pins, the agent's plan and, where shown, its Timeline. Pure. */
export function ticketViewHtml(m: TicketViewModel): string {
  const t = m.detail?.state === "ok" ? m.detail.ticket : null;
  const title = t?.title ?? m.summary?.title ?? m.slug;
  const status = (t?.status ?? m.summary?.status ?? null) as TicketStatus | null;
  const project = m.summary?.project ?? t?.project ?? null;
  const draft = m.summary ? m.summary.draft === true : t?.draft === true;
  const filedByKind = t?.filedByKind ?? m.summary?.filedByKind ?? null;
  const filedByLabel = t?.filedByLabel ?? m.summary?.filedByLabel ?? null;
  const filedByProject = t?.filedByProject ?? m.summary?.filedByProject ?? null;
  const filedByOrchestratorLive = m.summary?.filedByOrchestratorLive ?? t?.filedByOrchestratorLive ?? null;
  const orchestratorGone = m.summary
    ? m.summary.orchestratorGone === true || m.summary.filedByOrchestratorLive === false
    : t?.orchestratorGone === true || filedByOrchestratorLive === false;
  const filedReason = (t?.filedReason ?? m.summary?.filedReason ?? "")?.trim() ?? "";
  const lineage = lineageBadgesHtml({ kind: filedByKind, label: filedByLabel, orchestratorGone });
  const showReason = Boolean(filedReason) && filedByKind !== "you" && (filedByKind !== null || t?.filedBy === "agent" || m.summary?.filedBy === "agent");
  const restartBtn =
    orchestratorGone && filedByProject
      ? html`<button type="button" class="btn sm ghost td-orch-restart" data-orch-restart="${filedByProject}"${m.restartingOrch || !m.connected ? html` disabled` : null} title="Restart the ${filedByProject} orchestrator">${m.restartingOrch ? "Starting…" : "Restart orchestrator"}</button>`
      : null;
  const s = m.session;
  const canStart = status !== null && isTicketStartable({ status, draft }, Boolean(s), m.projectRegistered);
  const startAction =
    !s &&
    (canStart || m.starting) &&
    html`<button type="button" class="btn sm td-start-btn" data-ticket-start="${m.slug}"${m.starting || !m.connected ? html` disabled` : null} title="Create workspace if needed and start an agent on ${m.slug}">${m.starting ? "Starting…" : "Start"}</button>`;
  const blocked = m.mine.filter((x) => x.blockedReason !== null).length;
  const items = m.mine.length + m.pending.length;
  return html`<div class="sv-detail sv-ticket" data-sv-view="ticket" data-slug="${m.slug}">
  <header class="td-h">
    <div class="td-h-top"><code class="td-slug">${m.slug}</code>${status && statusBadge(status)}${t?.isEpic && html`<span class="tstatus is-epic">Epic</span>`}${t?.deliverable === "findings" && html`<span class="tstatus is-findings">Findings</span>`}</div>
    <h2 class="td-title">${title}</h2>
    <div class="td-h-meta"><span class="td-h-where">${dotted([project && html`<button type="button" class="td-project" data-sv-project="${project}">${project}</button>`, t && `updated ${formatRelativeTime(t.updatedAt, m.now)}`])}</span>${
      s
        ? s.attached
          ? html`<span class="sv-attached" title="${s.label} is attached to this tab's Terminal">Attached</span>`
          : html`<button type="button" class="sv-attach-term" data-sv-attach="${s.key}"${s.attachable ? null : html` disabled`} title="${s.attachable ? `Attach ${s.label} to this tab and open its Terminal` : `${s.label} has no live terminal to attach`}"><span aria-hidden="true">›_</span> Attach terminal</button>`
        : startAction
    }</div>
    ${(lineage.text || restartBtn) && html`<div class="td-lineage">${lineage}${restartBtn}</div>`}
    ${showReason && html`<p class="td-filed-reason" data-filed-reason><span class="td-filed-reason-label">Proposed:</span> ${filedReason}</p>`}
  </header>
  ${m.bar && raw(ticketBarHtml(m.bar))}
  ${!m.connected && notConnected}
  ${description(m)}
  <div data-sv-loop-slot></div>
  <section class="td-section td-mine" aria-label="Your pins and tasks"><div class="td-sec-h"><h3>Your pins &amp; tasks</h3><span class="sv-tier-meta">${dotted([plural(items, "item"), blocked > 0 && `${blocked} blocked`])}</span></div>${
    items > 0 ? html`${m.mine.map((x) => itemCard(x, m))}${m.pending.map((a) => pendingCard(a, m.now))}` : html`<p class="sv-quiet">Nothing open of yours on ${m.slug}.</p>`
  }</section>
  ${agentPlan(m)}
  ${m.timeline && ticketTimelineHtml(m.timeline)}
</div>`.text;
}

// ── Hub links anywhere in the panel ─────────────────────────────────────────

/**
 * Open hub links (`a[href]` naming a project's Chart or a ticket's page on
 * the connected hub) in the panel instead of a browser tab: the Tasks tab's
 * ticket pills and slugs, thread Markdown, the ticket view's own links. A
 * modified click (new tab, window) is his to make; any other link is left
 * alone. Returns the listener's removal.
 */
export function interceptHubLinks(doc: Pick<Document, "addEventListener" | "removeEventListener">, hubOrigin: () => string | null, open: (route: SeaRoute) => void): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
    const route = a ? parseInternalHubLink(a.href, hubOrigin()) : null;
    if (!route) return;
    e.preventDefault();
    e.stopPropagation();
    open(route);
  };
  doc.addEventListener("click", onClick as EventListener, true);
  return () => doc.removeEventListener("click", onClick as EventListener, true);
}

// ── Mounting ────────────────────────────────────────────────────────────────

/** What the panel's state gives the Sea tab beyond the overview's context. */
export interface SeaNavContext extends Omit<SeaViewContext, "liveOpen" | "harborOpen"> {
  /** His registered projects, by name: where a draft may be promoted, and a ticket's workspace made. */
  projects: readonly string[];
  sessions: readonly ChromeSessionSummary[];
  tickets: readonly ChromeTicketSummary[];
  tasks: readonly ChromeTaskSummary[];
  annotations: readonly ChromeAnnotationSummary[];
  loops: Readonly<Record<string, LoopSnapshot>>;
}

/**
 * The Sea's context from the background's state: the page says which
 * session counts as attached (the Side Panel's tab's, the full tab's picked
 * one) and which project changes are on their way. Pure.
 */
export function seaNavContextOf(state: ExtensionStateSnapshot, page: { attachedKey: string | null; mapping: ReadonlySet<string> }): SeaNavContext {
  return {
    connected: state.connection === "connected",
    attachedKey: page.attachedKey,
    attachable: new Set(state.sessions.filter((s) => s.controllable).map((s) => s.key)),
    mapping: page.mapping,
    openTabs: openTabIndex({
      tabs: state.tabs,
      tabSessions: state.tabSessions,
      bindings: state.bindings,
      workspaces: state.workspaces,
      previewDomains: state.previewDomains,
      preferredSessions: state.preferredSessions,
      sessions: state.sessions,
      sea: state.sea,
      hubOrigin: hubOriginOf(state.settings),
    }),
    projects: state.projects.map((p) => p.name).sort(),
    sessions: state.sessions,
    tickets: state.tickets ?? [],
    tasks: state.tasks ?? [],
    annotations: state.annotations ?? [],
    loops: state.loops ?? {},
  };
}

export interface SeaNavDeps {
  /** A hub request through the background; null when the background went away first. */
  ask<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null>;
  /** His explicit Attach: bind the chat to this tab and show its Terminal. Nothing else here calls it. */
  attach(sessionKey: string): void;
  mapProject(target: string, project: string | null): void;
  /** Bring one of these open tabs forward (the next one, when he is already on one). */
  focusTabs(tabIds: number[]): void;
  groupTabs(): void;
  /** Restart the project orchestrator that filed a ticket (`ORCHESTRATOR_START`); resolves null if worker drops. */
  restartOrchestrator?(project: string): Promise<{ ok: boolean; created?: boolean; error?: string } | null>;
  /** Optional hook called after one-click `ticket.start` creates a live session. */
  onTicketStarted?(slug: string, session: ChromeSessionSummary): void;
  /** Show another of the panel's tabs: Back to where a hub link was followed from. */
  showTab(tab: ReturnTab): void;
  toast(tone: "info" | "warn" | "error", text: string): void;
  /** The view shown changed (opened, Back, a filter picked, a new root): the full tab keeps its hash in step. */
  onRouteChange?(route: SeaRoute): void;
  /** Whether a ticket's view has its Timeline fold (insights.ticket): the full tab's, never the narrow Side Panel's. Off by default. */
  showTimeline?: boolean;
  /**
   * Whether a ticket's Dev Loop follows its live session's Dev Loop switch,
   * hiding while he has it off (`features.loop === false`): the Side Panel's,
   * where the switch is his per-session choice. The full tab always shows
   * it, since its DAG is where steps are edited. Off by default.
   */
  loopFollowsSession?: boolean;
  now?: () => number;
}

export interface SeaNav {
  /** Draw the view shown from a pushed snapshot and the panel's state; the route stays as it is. */
  render(sea: ChromeSeaSnapshot | null, ctx: SeaNavContext): void;
  /** Open a view on top of the stack; `from` another tab, Back returns there. */
  open(route: SeaRoute, from?: ReturnTab | null): void;
  /** Replace the whole stack with one root view (e.g. a Ticket Workspace's own ticket, with no Back bar). */
  setRoot(route: SeaRoute): void;
  /** Back one view, as the Back bar does (the browser's Back, in the full tab). */
  back(): void;
  /** The view shown. */
  route(): SeaRoute;
  stack(): readonly StackEntry[];
  /** Inform child views (such as the Dev Loop DAG's clock) whether this container is currently visible. */
  setVisible(visible: boolean): void;
  destroy(): void;
}

const listKey = (project: string, filter: TicketFilter): string => `${project}\u0000${filter}`;
const attrValue = (v: string): string => v.replace(/["\\]/g, "\\$&");

/** A selector for the control he left a view by, to focus again when he comes back to it. */
function focusKeyOf(el: Element | null, body: HTMLElement): string | null {
  if (!el || !body.contains(el)) return null;
  const d = (el as HTMLElement).dataset;
  if (d.svTicket) return `[data-sv-ticket="${attrValue(d.svTicket)}"]`;
  if (d.svProject !== undefined) return `[data-sv-project="${attrValue(d.svProject)}"]${d.svFilter ? `[data-sv-filter="${attrValue(d.svFilter)}"]` : ""}`;
  return null;
}

/** A selector for an in-place fold/timeline control that should stay focused across body redraws. */
function inPlaceFocusOf(el: Element | null, body: HTMLElement): string | null {
  if (!el || !body.contains(el)) return null;
  if (el.hasAttribute("data-td-timeline-refresh")) return "[data-td-timeline-refresh]";
  if (el.hasAttribute("data-td-timeline-retry")) return "[data-td-timeline-retry]";
  if (el.matches("summary")) {
    const parent = (el.parentElement ?? el.parentNode) as HTMLElement | null;
    if (parent?.hasAttribute?.("data-td-timeline")) return "[data-td-timeline] > summary";
    const fold = parent?.dataset?.svFold;
    if (fold) return `[data-sv-fold="${attrValue(fold)}"] > summary`;
  }
  return null;
}

export function mountSeaNav(root: HTMLElement, deps: SeaNavDeps): SeaNav {
  const now = deps.now ?? Date.now;
  const showTimeline = deps.showTimeline ?? false;
  const bar = document.createElement("nav");
  bar.className = "sv-backbar";
  bar.setAttribute("aria-label", "Sea navigation");
  bar.hidden = true;
  const body = document.createElement("div");
  body.className = "sv-body";
  const loopHost = document.createElement("div");
  loopHost.className = "sv-loop-dag";
  loopHost.hidden = true;
  root.replaceChildren(bar, body);

  let stack: StackEntry[] = [OVERVIEW];
  let sea: ChromeSeaSnapshot | null = null;
  let ctx: SeaNavContext | null = null;
  let liveOpen = true;
  let harborOpen = false;
  const lists = new Map<string, TicketListLoad & { token: number }>();
  const listCounts = new Map<string, ChromeTicketCounts>();
  const listSigs = new Map<string, string>();
  const details = new Map<string, Load<{ ticket: ChromeTicketDetail; summarySeq: number }> & { token: number }>();
  const detailSigs = new Map<string, string>();
  let summarySeq = 0;
  const summaryVersions = new Map<string, { sig: string; seq: number }>();
  const folds = new Map<string, { desc: boolean; plan: boolean | null; timeline: boolean }>();
  const foldOf = (slug: string) => folds.get(slug) ?? { desc: true, plan: null, timeline: false };
  /** Each ticket's timeline as read, kept while he browses: unfolding it again shows it at once, read again behind it. */
  const timelines = new Map<string, TimelineLoad & { token: number }>();
  const drafts = new Map<string, string>();
  /** Slugs whose `ticket.start` RPC is in flight. */
  const startingTickets = new Set<string>();
  /** Projects whose `ORCHESTRATOR_START` restart is in flight. */
  const restartingOrchs = new Set<string>();
  const actionFocus = createFocusKeeper(["data-ticket-start", "data-orch-restart"]);
  let unblockOpen: string | null = null;
  let sending: string | null = null;
  let focusUnblock = false;
  /** A press under way inside the tab: a redraw now would pull the control from under it before its click lands. */
  let pointerDown = false;
  let token = 0;
  let shownBar = "";
  let shownBody = "";
  let deferred = false;

  const top = () => stack.at(-1)!;
  const connected = () => ctx?.connected ?? false;

  const loopSig = (loop: LoopSnapshot | undefined): string => (loop ? JSON.stringify(loop) : "");
  const recentLoops = new Map<string, { loop: LoopSnapshot; seenSig: string }>();
  const loopActionSeq = new Map<string, number>();

  const openLoopTask = (taskId: string) => {
    const row = body.querySelector<HTMLElement>(`[data-sv-task="${attrValue(taskId)}"]`);
    if (!row) return;
    const fold = row.closest<HTMLDetailsElement>("details");
    if (fold && !fold.open) fold.open = true;
    row.scrollIntoView({ block: "nearest" });
    row.classList.add("is-flash");
  };

  async function actOnLoop(ticketSlug: string, action: LoopStripAction): Promise<{ ok: boolean; loop?: LoopSnapshot; error?: string }> {
    const beforeSig = loopSig(ctx?.loops[ticketSlug]);
    const res = await deps.ask({ type: "LOOP_ACTION", requestId: requestId("loop"), ticketSlug, action });
    if (!res) return { ok: false, error: LOST_WORKER };
    if (!res.ok) {
      // Refresh from the hub so non-live tickets never stay stuck on a stale revision after a conflict.
      void loadDetail(ticketSlug);
      return res;
    }
    if (res.loop) {
      loopActionSeq.set(ticketSlug, (loopActionSeq.get(ticketSlug) ?? 0) + 1);
      const live = ctx?.loops[ticketSlug];
      const liveAdvanced = loopSig(live) !== beforeSig;
      const cur = details.get(ticketSlug);
      if (cur?.state === "ok" && (!cur.ticket.loop || res.loop.revision >= cur.ticket.loop.revision)) {
        details.set(ticketSlug, { ...cur, ticket: { ...cur.ticket, loop: res.loop } });
      }
      if (!liveAdvanced) {
        recentLoops.set(ticketSlug, { loop: res.loop, seenSig: beforeSig });
      } else {
        recentLoops.delete(ticketSlug);
      }
      const r = top().route;
      if (showTimeline && r.view === "ticket" && r.slug === ticketSlug && foldOf(ticketSlug).timeline) {
        void loadTimeline(ticketSlug);
      }
      if (liveAdvanced && live && live.revision >= res.loop.revision) {
        return { ...res, loop: live };
      }
    }
    return res;
  }

  const loopDag = mountLoopDag(loopHost, {
    act: actOnLoop,
    toast: (text) => deps.toast("error", text),
    openTask: openLoopTask,
    now,
  });

  // A ticket's bar: what his Promote or Give it a workspace changed is read again with the ticket.
  const ticketBar = createTicketBar({
    ask: deps.ask,
    toast: deps.toast,
    redraw: () => draw(true),
    changed: (slug) => {
      if (details.has(slug)) void loadDetail(slug);
    },
  });

  // ── What is read from the hub ──

  /**
   * Read a project view's list: its first page, the next page (`append`), or
   * again every row he has loaded so far, a page at a time (a refresh).
   */
  async function loadList(project: string, filter: TicketFilter, append = false): Promise<void> {
    const key = listKey(project, filter);
    const cur = lists.get(key);
    const loaded = cur?.state === "ok" ? cur : null;
    const mine = ++token;
    if (append && loaded) lists.set(key, { ...loaded, more: "loading", token: mine });
    // A refresh drops any Show more in flight (its answer is stale by token): Show more is offered again.
    else if (loaded) lists.set(key, { ...loaded, more: "idle", token: mine });
    else lists.set(key, { state: "loading", token: mine });
    draw();
    const refresh = !append && loaded !== null;
    const want = refresh ? Math.max(TICKET_PAGE_DEFAULT, loaded.rows.length) : TICKET_PAGE_DEFAULT;
    let cursor = append && loaded ? (loaded.nextCursor ?? undefined) : undefined;
    const rows: ChromeTicketRow[] = [];
    let last: Omit<ChromeTicketList, "tickets"> | null = null;
    let error: string | null = null;
    do {
      const res = await deps.ask({ type: "TICKETS_LIST", requestId: requestId("tickets"), ...ticketQueryOf(project, filter, { cursor, limit: Math.min(TICKET_PAGE_MAX, want - rows.length) }) });
      // He moved on, or a newer read of the same list started: this answer is stale.
      if (lists.get(key)?.token !== mine) return;
      if (!res || !res.ok) {
        error = res ? res.error : LOST_WORKER;
        break;
      }
      rows.push(...res.tickets);
      last = { total: res.total, nextCursor: res.nextCursor, counts: res.counts };
      cursor = res.nextCursor ?? undefined;
    } while (refresh && cursor !== undefined && rows.length < want);
    const latest = lists.get(key)!;
    if (error !== null || last === null) {
      const why = error ?? LOST_WORKER;
      lists.set(key, latest.state !== "ok" ? { state: "error", error: why, token: mine } : append ? { ...latest, more: { error: why } } : latest);
      if (latest.state === "ok" && !append) deps.toast("warn", `Couldn't refresh ${project}'s tickets: ${why}`);
    } else {
      listCounts.set(project, last.counts);
      lists.set(key, { state: "ok", rows: append && latest.state === "ok" ? [...latest.rows, ...rows] : rows, total: last.total, nextCursor: last.nextCursor, more: "idle", token: mine });
    }
    draw();
  }

  async function loadDetail(slug: string): Promise<void> {
    const cur = details.get(slug);
    const mine = ++token;
    const readSeq = ticketBar.version();
    const readSummarySeq = summaryVersionOf(slug);
    const startLoopSeq = loopActionSeq.get(slug) ?? 0;
    details.set(slug, cur?.state === "ok" ? { ...cur, token: mine } : { state: "loading", token: mine });
    draw();
    const res = await deps.ask({ type: "TICKET_GET", requestId: requestId("ticket"), slug });
    const latest = details.get(slug);
    if (!latest || latest.token !== mine) return;
    if (!res || !res.ok) {
      const error = res ? res.error : LOST_WORKER;
      details.set(slug, latest.state === "ok" ? latest : { state: "error", error, token: mine });
    } else {
      const loopChangedDuringRead = (loopActionSeq.get(slug) ?? 0) !== startLoopSeq;
      if (loopChangedDuringRead) {
        const existingLoop = recentLoops.get(slug)?.loop ?? (latest.state === "ok" ? latest.ticket.loop : undefined);
        const keepExisting = Boolean(existingLoop && (!res.ticket.loop || res.ticket.loop.revision <= existingLoop.revision));
        const ticket = keepExisting && existingLoop ? { ...res.ticket, loop: existingLoop } : res.ticket;
        details.set(slug, { state: "ok", ticket, summarySeq: readSummarySeq, token: mine });
        if (!keepExisting) recentLoops.delete(slug);
      } else {
        details.set(slug, { state: "ok", ticket: res.ticket, summarySeq: readSummarySeq, token: mine });
        recentLoops.delete(slug);
      }
      ticketBar.reconcileWorkspace(slug, res.ticket.workspace !== null, readSeq);
    }
    draw();
  }

  /** Read a ticket's timeline: its first read, or again behind the one shown (his Refresh, or the ticket changed). */
  async function loadTimeline(slug: string): Promise<void> {
    const cur = timelines.get(slug);
    const mine = ++token;
    timelines.set(slug, cur?.state === "ok" ? { ...cur, refreshing: true, token: mine } : { state: "loading", token: mine });
    draw();
    const res = await deps.ask({ type: "INSIGHTS_TICKET", requestId: requestId("timeline"), slug });
    // A newer read of the same timeline started: this answer is stale. One for a ticket he left is still its timeline, kept.
    const latest = timelines.get(slug);
    if (!latest || latest.token !== mine) return;
    if (res?.ok) timelines.set(slug, { state: "ok", items: res.timeline, refreshing: false, token: mine });
    else {
      const error = res ? res.error : LOST_WORKER;
      if (latest.state !== "ok") timelines.set(slug, { state: "error", error, token: mine });
      else {
        timelines.set(slug, { ...latest, refreshing: false });
        deps.toast("warn", `Couldn't refresh ${slug}'s timeline: ${error}`);
      }
    }
    draw();
  }

  /** A pushed ticket summary's every change: any edit moves its updatedAt; a promotion or orchestrator liveness flip counts too. */
  const summarySig = (t: ChromeTicketSummary): string =>
    `${t.slug}\u0000${t.status}\u0000${t.title}\u0000${t.project}\u0000${t.draft === true}\u0000${t.updatedAt ?? ""}\u0000${t.filedByKind ?? ""}\u0000${t.filedByLabel ?? ""}\u0000${t.orchestratorGone === true}`;

  /** Monotonic version per slug, bumped only when its pushed summary actually changes. */
  const summaryVersionOf = (slug: string): number => {
    const t = ctx?.tickets.find((x) => x.slug === slug);
    const sig = t ? summarySig(t) : "";
    const prev = summaryVersions.get(slug);
    if (!prev || prev.sig !== sig) {
      const seq = ++summarySeq;
      summaryVersions.set(slug, { sig, seq });
      return seq;
    }
    return prev.seq;
  };

  /** Live reachable orchestrator projects from pushed sessions, sorted for stable reactivity past the pushed ticket cap. */
  const liveOrchProjects = (): string[] =>
    [...new Set((ctx?.sessions ?? []).filter((s) => s.role === "orchestrator" && s.project && s.reachable !== false).map((s) => s.project!))].sort();

  /** What changing on the hub means a project's list is stale: its card, any of its pushed ticket summaries, or live orchestrators. */
  const projectSig = (project: string): string => {
    const p = sea?.projects.find((x) => x.name === project);
    const tickets = (ctx?.tickets ?? []).filter((t) => t.project === project).map(summarySig);
    return JSON.stringify([p ? [p.counts, p.threadCount, p.activeTickets, p.agentInboxCount ?? 0] : null, tickets, liveOrchProjects()]);
  };

  /** What changing means a ticket's detail is stale: its pushed summary, or live orchestrators (covering tickets outside the pushed summary cap). */
  const ticketSig = (slug: string): string => {
    const t = ctx?.tickets.find((x) => x.slug === slug);
    return JSON.stringify([t ? summarySig(t) : "", liveOrchProjects()]);
  };

  /**
   * Read what the view shown needs, once; again when a push says it changed.
   * `entering`: he just moved to it, so what it shows from before is read
   * again behind it — a ticket outside the pushed summaries has no other
   * way to go stale.
   */
  function ensureLoaded(entering = false): void {
    if (!connected()) return;
    const r = top().route;
    if (r.view === "project") {
      const sig = projectSig(r.project);
      const stale = listSigs.has(r.project) && listSigs.get(r.project) !== sig;
      listSigs.set(r.project, sig);
      if (stale) {
        // The card's fresh counts show until the reread lands; other filters read again when picked.
        listCounts.delete(r.project);
        for (const k of [...lists.keys()]) if (k.startsWith(`${r.project}\u0000`) && k !== listKey(r.project, r.filter)) lists.delete(k);
      }
      if (!lists.has(listKey(r.project, r.filter)) || stale || (entering && lists.get(listKey(r.project, r.filter))!.state === "ok")) void loadList(r.project, r.filter);
    } else if (r.view === "ticket") {
      const sig = ticketSig(r.slug);
      const stale = detailSigs.has(r.slug) && detailSigs.get(r.slug) !== sig;
      detailSigs.set(r.slug, sig);
      if (!details.has(r.slug) || stale || (entering && details.get(r.slug)!.state === "ok")) void loadDetail(r.slug);
      // An unfolded timeline is read again with its ticket; a folded one waits for him to open it.
      if (showTimeline && foldOf(r.slug).timeline && (stale || entering)) void loadTimeline(r.slug);
    }
  }

  // ── Models ──

  function liveTicketSlugs(): Set<string> {
    const live = new Set<string>();
    for (const s of sea?.liveNow ?? []) if (s.ticketSlug) live.add(s.ticketSlug);
    for (const s of sea?.harbor ?? []) if (s.ticketSlug) live.add(s.ticketSlug);
    for (const s of ctx?.sessions ?? []) {
      if (s.ticketSlug && s.kind !== "shell" && (s.key.startsWith("run:") || s.harnessStatus !== "off")) {
        live.add(s.ticketSlug);
      }
    }
    return live;
  }

  function projectModel(r: Extract<SeaRoute, { view: "project" }>): ProjectViewModel {
    const card = sea?.projects.find((p) => p.name === r.project);
    const list = lists.get(listKey(r.project, r.filter)) ?? null;
    return {
      project: r.project,
      filter: r.filter,
      counts: listCounts.get(r.project) ?? (card ? portfolioCounts(card.counts) : null),
      list,
      connected: connected(),
      liveSlugs: liveTicketSlugs(),
      startingSlugs: startingTickets,
      projectRegistered: Boolean(ctx?.projects.includes(r.project)),
    };
  }

  function ticketModel(slug: string): TicketViewModel {
    const c = ctx!;
    const d = details.get(slug) ?? null;
    const detail = d?.state === "ok" ? d.ticket : null;
    // The pushed lists (every task, every pending pin) are the live truth: ticket.get's copies would
    // bring back a pin triaged since, so they are never drawn here.
    const { mine, plan } = ticketTaskItems(c.tasks, slug);
    const pending = c.annotations.filter((a) => a.ticketSlug === slug && a.triageState === "pending");
    const seaSession = [...(sea?.liveNow ?? []), ...(sea?.harbor ?? [])].find((s) => s.ticketSlug === slug) ?? null;
    const liveSession =
      c.sessions.find((s) => s.ticketSlug === slug && s.kind !== "shell" && (s.key.startsWith("run:") || s.harnessStatus !== "off")) ?? null;
    const detailKey =
      detail?.sessionKey && ((sea === null && c.sessions.length === 0) || c.sessions.some((s) => s.key === detail.sessionKey))
        ? detail.sessionKey
        : null;
    const key = seaSession?.key ?? liveSession?.key ?? detailKey;
    const detailSession = detailKey ? c.sessions.find((s) => s.key === detailKey) ?? null : null;
    const fold = foldOf(slug);
    const label = (s: ChromeSessionSummary | null) => (s ? shortSessionLabel(s) : null);
    const rawSummary = c.tickets.find((t) => t.slug === slug) ?? null;
    // Prefer pushed summary when it changed after the loaded detail; once a newer TICKET_GET answers, detail is authoritative.
    const summary = !d || d.state !== "ok" || summaryVersionOf(slug) > d.summarySeq ? rawSummary : null;
    const filedByProject = detail?.filedByProject ?? summary?.filedByProject ?? null;
    // Its draft and project as last pushed (when newer), else as read; its workspace as live or read.
    const known = summary ?? (detail ? { slug, project: detail.project, draft: detail.draft } : null);
    const project = summary?.project ?? detail?.project ?? null;
    const hasWorkspace = liveSession?.harnessStatus === "workspace" ? true : detail ? detail.workspace !== null : null;
    return {
      slug,
      summary,
      detail: d,
      session: key
        ? { key, label: seaSession?.name ?? liveSession?.name ?? detailSession?.name ?? key, attachable: c.attachable.has(key), attached: c.attachedKey === key }
        : null,
      bar: known && ticketBar.model(known, { projects: c.projects, hasWorkspace, connected: c.connected }),
      mine,
      pending,
      plan,
      recipients: new Map(mine.map((t) => [t.id, label(replyRecipient(t, c.sessions))])),
      ui: {
        descOpen: fold.desc,
        planOpen: fold.plan ?? plan.some((t) => t.status === "doing" || (t.blockedReason !== null && t.status !== "done")),
        unblockOpen,
        sending,
        drafts,
      },
      timeline: showTimeline ? { open: fold.timeline, load: timelines.get(slug) ?? null, connected: c.connected, now: now() } : null,
      starting: startingTickets.has(slug),
      restartingOrch: Boolean(filedByProject && restartingOrchs.has(filedByProject)),
      projectRegistered: project !== null && c.projects.includes(project),
      connected: c.connected,
      now: now(),
    };
  }

  function resolveLoop(slug: string): LoopSnapshot | null {
    const live = ctx?.loops[slug];
    const rec = recentLoops.get(slug);
    if (rec && loopSig(live) === rec.seenSig) return rec.loop;
    if (live) return live;
    const d = details.get(slug);
    if (d?.state !== "ok") return null;
    const read = d.ticket.loop;
    return !read || !Array.isArray(read.nodes) || read.nodes.length === 0 ? null : read;
  }

  /**
   * The live agent session on a ticket whose Dev Loop switch counts: a run, or
   * an adopted or workspace terminal (an older hub's untracked one never
   * counts), the attached one first.
   */
  function loopSession(slug: string): ChromeSessionSummary | null {
    const matching = (ctx?.sessions ?? []).filter(
      (s) =>
        s.ticketSlug === slug &&
        s.kind !== "shell" &&
        (s.key.startsWith("run:") || s.harnessStatus === "adopted" || s.harnessStatus === "workspace"),
    );
    const attachedKey = ctx?.attachedKey ?? null;
    return (attachedKey ? matching.find((s) => s.key === attachedKey) : undefined) ?? matching[0] ?? null;
  }

  function loopDagModel(slug: string): LoopDagModel | null {
    if (deps.loopFollowsSession && loopSession(slug)?.features?.loop === false) return null;
    const loop = resolveLoop(slug);
    return loop ? { ticketSlug: slug, loop, tasks: (ctx?.tasks ?? []).filter((t) => t.ticketSlug === slug), connected: connected() } : null;
  }

  // ── Drawing ──

  /** Typing a reply, editing the dev loop, or holding a project picker open: a redraw now would take the control from under him. */
  const editing = (): boolean => {
    const a = document.activeElement;
    if (pointerDown) return true;
    if (!a || !body.contains(a)) return false;
    if (loopHost.contains(a)) {
      const anyEl = a as unknown as { tagName?: string; tag?: string };
      const tag = (anyEl.tagName ?? anyEl.tag ?? "").toLowerCase();
      if (tag === "textarea" || tag === "select") return true;
      if (tag === "input") {
        const type = (a.getAttribute("type") ?? "text").toLowerCase();
        return type !== "checkbox" && type !== "radio" && type !== "button" && type !== "submit";
      }
    }
    return a instanceof HTMLTextAreaElement || a instanceof HTMLSelectElement || a instanceof HTMLInputElement;
  };

  function bodyMarkup(): string {
    const r = top().route;
    if (r.view === "overview") return seaViewHtml(sea, { ...ctx!, liveOpen, harborOpen });
    if (r.view === "project") return projectViewHtml(projectModel(r));
    return ticketViewHtml(ticketModel(r.slug));
  }

  /** The ticket read whose Markdown is drawn now. */
  let drawnMarkdown: ChromeTicketDetail | null = null;

  /** Draw the ticket view's Markdown as DOM, from the ticket read now. */
  function drawMarkdown(): void {
    const r = top().route;
    const d = r.view === "ticket" ? details.get(r.slug) : undefined;
    drawnMarkdown = d?.state === "ok" ? d.ticket : null;
    if (!drawnMarkdown) return;
    for (const el of body.querySelectorAll<HTMLElement>("[data-sv-md]")) {
      const field = el.dataset.svMd as "description" | "requirements" | "technicalDetails" | "story";
      el.replaceChildren(...renderMarkdownDom(document, drawnMarkdown[field] ?? ""));
    }
  }

  /** Fill what the markup leaves to the DOM: Markdown, the Dev Loop DAG, the reply box's focus. */
  function hydrate(): void {
    drawMarkdown();
    body.querySelector("[data-sv-loop-slot]")?.replaceWith(loopHost);
    if (focusUnblock) {
      focusUnblock = false;
      const input = body.querySelector<HTMLTextAreaElement>("[data-sv-unblock-input]");
      input?.focus();
      input?.setSelectionRange?.(input.value.length, input.value.length);
    }
  }

  function draw(force = false): void {
    if (!ctx) return;
    const label = backLabel(stack);
    const barMarkup = label ? html`<button type="button" class="sv-back" data-sv-back><span aria-hidden="true">←</span> ${label}</button>`.text : "";
    if (barMarkup !== shownBar) {
      shownBar = barMarkup;
      bar.innerHTML = barMarkup;
      bar.hidden = barMarkup === "";
    }
    const r = top().route;
    loopDag.update(r.view === "ticket" ? loopDagModel(r.slug) : null);
    const markup = bodyMarkup();
    if (markup === shownBody) {
      // The same markup over a ticket read again: only its Markdown can differ.
      const d = r.view === "ticket" ? details.get(r.slug) : undefined;
      if (d?.state === "ok" && d.ticket !== drawnMarkdown) drawMarkdown();
      ticketBar.restoreFocus(body);
      actionFocus.restore(body, startingTickets.size > 0 || restartingOrchs.size > 0);
      return;
    }
    if (!force && editing()) {
      deferred = true;
      return;
    }
    const focusingUnblock = focusUnblock;
    const keepFocus = !focusingUnblock ? inPlaceFocusOf(document.activeElement, body) : null;
    ticketBar.noteFocus(body);
    actionFocus.note(body);
    loopDag.beforeDetach();
    const scrollTop = root.scrollTop;
    shownBody = markup;
    deferred = false;
    body.innerHTML = markup;
    hydrate();
    // A push redraws in place: he stays where he had scrolled, and keyboard focus on a fold/timeline, bar, Start/Restart, or DAG control stays.
    root.scrollTop = scrollTop;
    if (keepFocus) {
      const target = body.querySelector<HTMLElement>(keepFocus);
      if (target && !target.matches(":disabled")) target.focus({ preventScroll: true });
    }
    ticketBar.restoreFocus(body);
    actionFocus.restore(body, startingTickets.size > 0 || restartingOrchs.size > 0);
    loopDag.afterAttach({ restoreFocus: !focusingUnblock });
  }

  // ── Moving between views ──

  function go(route: SeaRoute, returnTab: ReturnTab | null = null): void {
    if (returnTab === null && sameRoute(top().route, route)) return;
    actionFocus.aim(null);
    stack = pushRoute(stack, route, { scrollTop: root.scrollTop, focus: focusKeyOf(document.activeElement, body) }, returnTab);
    unblockOpen = null;
    ensureLoaded(true);
    draw(true);
    root.scrollTop = 0;
    deps.onRouteChange?.(top().route);
  }

  function back(): void {
    const leaving = top();
    if (stack.length < 2) return;
    actionFocus.aim(null);
    stack = popRoute(stack);
    unblockOpen = null;
    ensureLoaded(true);
    draw(true);
    const here = top();
    root.scrollTop = here.scrollTop;
    if (here.focus) body.querySelector<HTMLElement>(here.focus)?.focus({ preventScroll: true });
    if (leaving.returnTab) deps.showTab(leaving.returnTab);
    deps.onRouteChange?.(here.route);
  }

  function pickFilter(filter: TicketFilter): void {
    const r = top().route;
    if (r.view !== "project" || r.filter === filter) return;
    stack = replaceTop(stack, { ...r, filter });
    ensureLoaded();
    draw(true);
    deps.onRouteChange?.(top().route);
  }

  async function sendUnblock(taskId: string): Promise<void> {
    const r = top().route;
    const reply = (drafts.get(taskId) ?? "").trim();
    const task = r.view === "ticket" && ctx ? ticketModel(r.slug).mine.find((t) => t.id === taskId) : undefined;
    if (!task || !reply || sending !== null || !connected()) return;
    const recipient = replyRecipient(task, ctx!.sessions);
    sending = taskId;
    draw(true);
    // No sessionId: the hub sends to the task's own session (else its ticket's one agent), never the tab's.
    const res = await deps.ask({ type: "TASK_UNBLOCK_REPLY", requestId: requestId("unblock"), taskId, body: reply });
    sending = null;
    if (!res) deps.toast("error", LOST_WORKER);
    else if (!res.ok) deps.toast("error", res.error ?? "Couldn't save the reply.");
    else {
      drafts.delete(taskId);
      if (unblockOpen === taskId) unblockOpen = null;
      const notice = unblockReplyNotice(res, recipient ? shortSessionLabel(recipient) : null);
      deps.toast(notice.tone, notice.text);
    }
    draw(true);
  }

  async function startTicket(slug: string): Promise<void> {
    if (!slug || startingTickets.has(slug) || !connected()) return;
    startingTickets.add(slug);
    draw(true);
    // Never pass tabId here: starting from Sea / Project / Ticket views must never hijack an unrelated browser tab.
    const res = await deps.ask({ type: "TICKET_START", requestId: requestId("start"), slug });
    startingTickets.delete(slug);
    if (!res) {
      deps.toast("error", LOST_WORKER);
    } else if (!res.ok) {
      deps.toast("error", res.error ?? `Couldn't start ${slug}.`);
    } else {
      deps.toast("info", `Started ${slug}.`);
      if (res.createdWorkspace || res.workspaceDir) ticketBar.markWorkspaceCreated(slug);
      const r = top().route;
      actionFocus.note(body);
      if (actionFocus.intent() === `[data-ticket-start="${attrValue(slug)}"]`) {
        if (r.view === "ticket" && r.slug === slug && res.session) actionFocus.aim(`[data-sv-attach="${attrValue(res.session.key)}"]`);
        else if (r.view === "project") actionFocus.aim(`[data-sv-ticket="${attrValue(slug)}"]`);
      }
      if (r.view === "project") void loadList(r.project, r.filter);
      if ((r.view === "ticket" && r.slug === slug) || details.has(slug)) void loadDetail(slug);
      if (res.session) deps.onTicketStarted?.(slug, res.session);
    }
    draw(true);
  }

  async function restartOrch(project: string): Promise<void> {
    const clean = project.trim();
    if (!clean || restartingOrchs.has(clean) || !connected() || !deps.restartOrchestrator) return;
    restartingOrchs.add(clean);
    draw(true);
    const res = await deps.restartOrchestrator(clean);
    restartingOrchs.delete(clean);
    if (!res) {
      deps.toast("error", LOST_WORKER);
    } else if (!res.ok) {
      deps.toast("error", res.error ?? `Couldn't restart ${clean} orchestrator.`);
    } else {
      deps.toast("info", res.created === false ? `${clean} orchestrator is already running.` : `Restarted ${clean} orchestrator.`);
      const r = top().route;
      if (r.view === "ticket") void loadDetail(r.slug);
      else if (r.view === "project") void loadList(r.project, r.filter);
    }
    draw(true);
  }

  // ── Listeners ──

  const CLICKABLE =
    "[data-ticket-start],[data-orch-restart],[data-sv-back],[data-sv-attach],[data-sv-ticket],[data-sv-project],[data-sv-filter],[data-sv-more],[data-sv-retry],[data-sv-tabs],[data-sv-group],[data-sv-unblock],[data-sv-unblock-cancel],[data-td-timeline-refresh],[data-td-timeline-retry]";

  root.addEventListener("click", (e) => {
    if (ticketBar.handle(e)) return;
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>(CLICKABLE) : null;
    if (!el || !root.contains(el) || (el as HTMLButtonElement).disabled) return;
    const d = el.dataset;
    if (d.ticketStart) {
      e.stopPropagation();
      return void startTicket(d.ticketStart);
    }
    if (d.orchRestart) {
      e.stopPropagation();
      return void restartOrch(d.orchRestart);
    }
    if (el.hasAttribute("data-sv-back")) return back();
    // The one way to rebind the tab's session: his explicit Attach.
    if (d.svAttach) return deps.attach(d.svAttach);
    if (d.svTicket) return go({ view: "ticket", slug: d.svTicket });
    if (d.svProject !== undefined) return go({ view: "project", project: d.svProject, filter: isTicketFilter(d.svFilter) ? d.svFilter : "open" });
    if (isTicketFilter(d.svFilter)) return pickFilter(d.svFilter);
    if (el.hasAttribute("data-sv-more")) {
      const r = top().route;
      if (r.view === "project") void loadList(r.project, r.filter, true);
      return;
    }
    if (el.hasAttribute("data-sv-retry")) {
      const r = top().route;
      if (r.view === "project") {
        const cur = lists.get(listKey(r.project, r.filter));
        void loadList(r.project, r.filter, cur?.state === "ok");
      } else if (r.view === "ticket") void loadDetail(r.slug);
      return;
    }
    if (el.hasAttribute("data-td-timeline-refresh") || el.hasAttribute("data-td-timeline-retry")) {
      const r = top().route;
      if (r.view === "ticket") void loadTimeline(r.slug);
      return;
    }
    if (d.svTabs) return deps.focusTabs(d.svTabs.split(",").map(Number));
    if (el.hasAttribute("data-sv-group")) return deps.groupTabs();
    if (d.svUnblock) {
      unblockOpen = d.svUnblock;
      focusUnblock = true;
      return draw(true);
    }
    if (el.hasAttribute("data-sv-unblock-cancel")) {
      unblockOpen = null;
      return draw(true);
    }
  });

  root.addEventListener("submit", (e) => {
    const form = e.target instanceof Element ? e.target.closest<HTMLFormElement>("[data-sv-unblock-form]") : null;
    if (!form) return;
    e.preventDefault();
    void sendUnblock(form.dataset.svUnblockForm!);
  });

  root.addEventListener("input", (e) => {
    const input = e.target instanceof Element ? e.target.closest<HTMLTextAreaElement>("[data-sv-unblock-input]") : null;
    if (!input) return;
    const id = input.dataset.svUnblockInput!;
    drafts.set(id, input.value);
    const send = body.querySelector<HTMLButtonElement>(`[data-sv-unblock-send="${attrValue(id)}"]`);
    if (send) send.disabled = sending !== null || !input.value.trim() || !connected();
  });

  root.addEventListener("keydown", (e) => {
    if (ticketBar.handle(e)) return;
    const input = e.target instanceof Element ? e.target.closest<HTMLTextAreaElement>("[data-sv-unblock-input]") : null;
    if (!input) return;
    if (e.key === "Escape") {
      e.preventDefault();
      unblockOpen = null;
      draw(true);
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void sendUnblock(input.dataset.svUnblockInput!);
    }
  });

  root.addEventListener("change", (e) => {
    if (ticketBar.handle(e)) return;
    const sel = e.target instanceof HTMLSelectElement ? e.target : null;
    if (sel?.dataset.svMap) deps.mapProject(sel.dataset.svMap, sel.value || null);
  });

  // His folds are his: a redraw keeps them.
  root.addEventListener(
    "toggle",
    (e) => {
      const d = e.target instanceof HTMLDetailsElement ? e.target : null;
      if (!d || !body.contains(d)) return;
      if (d.hasAttribute("data-sv-live")) liveOpen = d.open;
      else if (d.hasAttribute("data-sv-harbor")) harborOpen = d.open;
      const r = top().route;
      if (r.view !== "ticket") return;
      const fold = foldOf(r.slug);
      if (d.hasAttribute("data-td-timeline")) {
        // A redraw recreates it open, which fires toggle again: only his own unfolding reads it.
        if (fold.timeline === d.open) return;
        folds.set(r.slug, { ...fold, timeline: d.open });
        const cur = timelines.get(r.slug);
        const reading = cur?.state === "loading" || (cur?.state === "ok" && cur.refreshing);
        if (d.open && !reading) void loadTimeline(r.slug);
        return;
      }
      if (!d.dataset.svFold) return;
      folds.set(r.slug, d.dataset.svFold === "desc" ? { ...fold, desc: d.open } : { ...fold, plan: d.open });
    },
    true,
  );

  // A push that landed while he typed, picked or pressed is drawn once he leaves the control —
  // after the click that ends a press, never under it (a Send pressed from the reply box).
  root.addEventListener("focusout", () => {
    queueMicrotask(() => {
      if (deferred && !editing()) draw();
    });
  });
  root.addEventListener("pointerdown", () => {
    pointerDown = true;
  });
  const onPointerRelease = () => {
    if (!pointerDown) return;
    pointerDown = false;
    if (deferred) {
      setTimeout(() => {
        if (deferred && !editing()) draw();
      }, 0);
    }
  };
  window.addEventListener("pointerup", onPointerRelease);
  window.addEventListener("pointercancel", onPointerRelease);

  return {
    render(nextSea, nextCtx) {
      for (const [slug, rec] of recentLoops) {
        if (loopSig(nextCtx.loops[slug]) !== rec.seenSig) recentLoops.delete(slug);
      }
      sea = nextSea;
      ctx = nextCtx;
      ensureLoaded();
      draw();
    },
    open(route, from = null) {
      go(route, from);
    },
    setRoot(route) {
      if (stack.length === 1 && sameRoute(stack[0]!.route, route) && stack[0]!.returnTab === null) return;
      actionFocus.aim(null);
      stack = [{ route, scrollTop: 0, focus: null, returnTab: null }];
      unblockOpen = null;
      ensureLoaded(true);
      draw(true);
      root.scrollTop = 0;
      deps.onRouteChange?.(route);
    },
    back,
    route: () => top().route,
    stack: () => stack,
    setVisible(visible) {
      loopDag.setVisible(visible);
    },
    destroy() {
      loopDag.destroy();
      window.removeEventListener("pointerup", onPointerRelease);
      window.removeEventListener("pointercancel", onPointerRelease);
    },
  };
}
