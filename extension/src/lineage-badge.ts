/**
 * Shared pure lineage badge markup and ticket startability rules for the
 * Chrome extension.
 *
 * Zero DOM dependency: single source of truth shared by `sea-view.ts`,
 * `sea-nav.ts`, and `sidepanel.ts`, escaped via `src/web/html.ts`.
 */
import type { ChromeTicketSummary } from "../../src/core/chrome-protocol";
import { cls, html, type Html } from "../../src/web/html";

export interface LineageBadgeInfo {
  kind?: "orchestrator" | "agent" | "you" | null;
  label?: string | null;
  orchestratorGone?: boolean | null;
  compact?: boolean;
}

/**
 * Ticket statuses that `ticket.start` (`isOpen(status) && startable(status)` in
 * `src/core/needs.ts`) accepts: open, unblocked, non-closed statuses.
 */
const STARTABLE_STATUSES: ReadonlySet<string> = new Set(["inbox", "refined", "in_progress", "in_review"]);

/**
 * Escaped lineage chip (`↳ <label>`) and optional `orchestrator gone` warning
 * badge. Returns empty `html\`\`` for human-filed tickets (`kind === "you"`) or
 * when neither a non-empty label nor `orchestratorGone` is present.
 */
export function lineageBadgesHtml(info: LineageBadgeInfo): Html {
  const label = info.label?.trim() ?? "";
  const showChip = (info.kind === "orchestrator" || info.kind === "agent") && label.length > 0;
  const showGone = info.orchestratorGone === true;
  if (!showChip && !showGone) return html``;
  const chip = showChip
    ? html`<span class="${cls("lineage-chip", info.compact && "is-compact")}" data-lineage-kind="${info.kind!}" title="Filed by ${label}">↳ ${label}</span>`
    : null;
  const gone = showGone
    ? html`<span class="${cls("orch-gone-badge", info.compact && "is-compact")}" data-orchestrator-gone title="The orchestrator that filed this ticket is no longer running">orchestrator gone</span>`
    : null;
  return html`${chip}${gone}`;
}

/**
 * Whether a ticket can be started right now via one-click `Start` (`ticket.start`):
 * mirrors backend `chrome-bridge.ts` (`!ticket.draft && registeredProject && isOpen(status) && startable(status)`)
 * plus `!hasLiveRun` and `!ticket.blocked`.
 */
export function isTicketStartable(
  ticket: Pick<ChromeTicketSummary, "status" | "draft"> & { blocked?: boolean | null },
  hasLiveRun: boolean,
  projectRegistered = true,
): boolean {
  if (hasLiveRun || !projectRegistered || ticket.draft === true || ticket.blocked === true) return false;
  return STARTABLE_STATUSES.has(ticket.status);
}
