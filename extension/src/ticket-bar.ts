/**
 * The bar over a ticket, drawn alike by the Side Panel's Tasks tab and the
 * Sea's ticket view (sea-nav.ts, in the panel and the full tab):
 *
 * - A draft (an adopted chat's ticket, off his backlog): the Draft pill,
 *   where it sits, and Promote: one click into the registered project it is
 *   in, else an inline picker of his projects (Escape or Cancel closes it).
 * - Give it a workspace on a ticket in one of his projects that has none
 *   yet, draft or promoted: the hub's workspace.create, its checks its own.
 *
 * None of these types into a terminal: cuddy.db and the project's repo,
 * through the hub.
 *
 * Markup is built as escaped strings (pure, testable without a DOM), as
 * sea-view.ts's is; createTicketBar holds what is in flight per ticket, the
 * workspaces made here, and where his keyboard focus goes across redraws.
 */
import type { ChromeTicketSummary } from "../../src/core/chrome-protocol";
import { html, type Html } from "../../src/web/html";
import { createFocusKeeper } from "./focus-keeper";
import type { PanelHubRequest, PanelHubResultFor } from "./messages";
import { LOST_WORKER, requestId } from "./panel-port";

const disabledIf = (yes: boolean) => (yes ? html` disabled` : null);

// ── The ticket bar ──────────────────────────────────────────────────────────

/** One ticket's bar as he left it: the project picker open (with his pick), and the move in flight. */
export interface TicketBarUi {
  picking: boolean;
  pick: string | null;
  busy: "promote" | "workspace" | null;
}

export const IDLE_BAR: TicketBarUi = { picking: false, pick: null, busy: null };

export interface TicketBarModel {
  slug: string;
  draft: boolean;
  project: string;
  /** His registered projects, sorted. */
  projects: readonly string[];
  /** Whether it has a workspace; null while that isn't known, when none is offered. */
  hasWorkspace: boolean | null;
  connected: boolean;
  ui: TicketBarUi;
}

/** Give it a workspace: a ticket in one of his projects known to have none, draft or promoted. Pure. */
export const offersWorkspace = (m: Pick<TicketBarModel, "project" | "projects" | "hasWorkspace">): boolean => m.projects.includes(m.project) && m.hasWorkspace === false;

/** Whether a ticket has a bar: a draft, or a workspace to offer. Pure. */
export const ticketBarShown = (m: Pick<TicketBarModel, "draft" | "project" | "projects" | "hasWorkspace">): boolean => m.draft || offersWorkspace(m);

/** The controls of the ticket bar, by the attribute that names each. */
export const BAR_CONTROLS = ["data-draft-promote", "data-draft-promote-project", "data-draft-promote-confirm", "data-draft-promote-cancel", "data-ticket-workspace-create"] as const;

/** The inline project picker a draft opens on Promote: his projects, Promote and Cancel; a note when he has none. */
function promotePicker(m: TicketBarModel): Html {
  const busy = m.ui.busy !== null || !m.connected;
  if (m.projects.length === 0) {
    return html`<div class="draft-picker" data-draft-promote-picker role="group" aria-label="Promote ${m.slug}"><p class="draft-note" data-draft-no-projects>No registered project to promote it into: add one with <code>cuddy projects add &lt;path&gt;</code>.</p><button type="button" class="btn sm ghost" data-draft-promote-cancel>Cancel</button></div>`;
  }
  const pick = m.ui.pick && m.projects.includes(m.ui.pick) ? m.ui.pick : m.projects.includes(m.project) ? m.project : m.projects[0];
  return html`<div class="draft-picker" data-draft-promote-picker role="group" aria-label="Promote ${m.slug} into a project"><select class="tb-input draft-picker-select" data-draft-promote-project aria-label="Project to promote ${m.slug} into"${disabledIf(busy)}>${m.projects.map(
    (p) => html`<option value="${p}"${p === pick ? html` selected` : null}>${p}</option>`,
  )}</select><button type="button" class="btn sm" data-draft-promote-confirm${disabledIf(busy)}>${m.ui.busy === "promote" ? "Promoting…" : "Promote"}</button><button type="button" class="btn sm ghost" data-draft-promote-cancel${disabledIf(m.ui.busy !== null)}>Cancel</button></div>`;
}

/** The bar over a ticket, or "" when it has none (ticketBarShown). Pure. */
export function ticketBarHtml(m: TicketBarModel): string {
  if (!ticketBarShown(m)) return "";
  const registered = m.projects.includes(m.project);
  const busy = m.ui.busy !== null || !m.connected;
  const where = m.draft ? (registered ? `Hidden from backlog · ${m.project}` : "Unassigned draft · hidden from backlog") : `No workspace yet · ${m.project}`;
  const promote =
    m.draft &&
    !m.ui.picking &&
    html`<button type="button" class="btn sm" data-draft-promote title="${registered ? `Put ${m.slug} on your ${m.project} backlog` : `Pick a project to put ${m.slug} on its backlog`}"${disabledIf(busy)}>${m.ui.busy === "promote" ? "Promoting…" : "Promote"}</button>`;
  const workspace =
    offersWorkspace(m) &&
    html`<button type="button" class="btn sm ghost" data-ticket-workspace-create title="Make ${m.slug}'s workspace in ${m.project}"${disabledIf(busy)}>${m.ui.busy === "workspace" ? "Creating…" : "Give it a workspace"}</button>`;
  return html`<div class="draft-bar" data-draft-bar data-slug="${m.slug}" data-registered="${String(registered)}"${m.draft ? html` data-draft` : null}>
  <div class="draft-bar-row">${m.draft && html`<span class="draft-pill">Draft</span>`}<span class="draft-where" title="${where}">${where}</span><span class="draft-actions">${promote}${workspace}</span></div>
  ${m.draft && m.ui.picking && promotePicker(m)}
</div>`.text;
}

// ── The controller ──────────────────────────────────────────────────────────

type Ask = <R extends PanelHubRequest>(req: R) => Promise<PanelHubResultFor<R> | null>;

export interface TicketBarDeps {
  ask: Ask;
  toast(tone: "info" | "warn" | "error", text: string): void;
  /** Draw again: something a bar shows changed. */
  redraw(): void;
  /** His move here changed the ticket (its project, its draft, its workspace): read it again where it is read. */
  changed?(slug: string): void;
}

export interface TicketBar {
  /** The bar's model for `ticket`, with what is in flight and the workspaces made here. */
  model(
    ticket: Pick<ChromeTicketSummary, "slug" | "project" | "draft">,
    ctx: { projects: readonly string[]; hasWorkspace: boolean | null; connected: boolean },
  ): TicketBarModel;
  /** A click, change or keydown inside a drawn bar: true when it was the bar's. */
  handle(e: Event): boolean;
  /** Before `container` is drawn again: the bar control he is on. */
  noteFocus(container: ParentNode & Pick<Node, "contains">): void;
  /** After: his focus back there, or where his move sent it, once that control is enabled. */
  restoreFocus(container: ParentNode): void;
  /** Mark a ticket's workspace as created (e.g. via `ticket.start`) until an authoritative read catches up. */
  markWorkspaceCreated(slug: string): void;
  /** Monotonic sequence for workspace creations made here; capture before a TICKET_GET read to reconcile safely. */
  version(): number;
  /** Reconcile the optimistic workspace-created cache with an authoritative TICKET_GET started at `readSeq`. */
  reconcileWorkspace(slug: string, hasWorkspace: boolean, readSeq: number): void;
  /** Whether a move is in flight on any bar. */
  busy(): boolean;
}

export function createTicketBar(deps: TicketBarDeps): TicketBar {
  const uis = new Map<string, TicketBarUi>();
  /** Tickets whose workspace was made here (value: seq when created), before an authoritative read catches up. */
  let seq = 0;
  const made = new Map<string, number>();
  const focus = createFocusKeeper(BAR_CONTROLS);
  const ui = (slug: string): TicketBarUi => uis.get(slug) ?? IDLE_BAR;
  const set = (slug: string, next: Partial<TicketBarUi>): void => {
    const merged = { ...ui(slug), ...next };
    if (merged.picking || merged.busy) uis.set(slug, merged);
    else uis.delete(slug);
  };
  const busy = (): boolean => [...uis.values()].some((u) => u.busy !== null);
  /** Focus that was on a control his move just took away goes to the one the bar offers next. */
  const handOn = (from: readonly string[], to: string): void => {
    const meant = focus.intent();
    if (meant && from.some((f) => meant === `[${f}]`)) focus.aim(to);
  };

  async function promote(slug: string, project: string | null): Promise<void> {
    if (ui(slug).busy) return;
    set(slug, { busy: "promote" });
    deps.redraw();
    const res = await deps.ask({ type: "TICKET_PROMOTE", requestId: requestId("promote"), slug, ...(project ? { project } : {}) });
    if (res?.ok) {
      set(slug, { busy: null, picking: false, pick: null });
      handOn(["data-draft-promote", "data-draft-promote-confirm", "data-draft-promote-project"], "[data-ticket-workspace-create]");
      deps.toast("info", `Promoted ${slug} to ${res.ticket.project}.`);
      deps.changed?.(slug);
    } else {
      set(slug, { busy: null });
      deps.toast("error", res ? res.error : LOST_WORKER);
    }
    deps.redraw();
  }

  async function makeWorkspace(slug: string): Promise<void> {
    if (ui(slug).busy) return;
    set(slug, { busy: "workspace" });
    deps.redraw();
    const res = await deps.ask({ type: "TICKET_WORKSPACE_CREATE", requestId: requestId("workspace"), slug });
    set(slug, { busy: null });
    if (res?.ok) {
      made.set(slug, ++seq);
      deps.toast("info", `Created workspace ${res.workspace.branch}.`);
      deps.changed?.(slug);
    } else {
      deps.toast("error", res ? res.error : LOST_WORKER);
    }
    deps.redraw();
  }

  function closePicker(slug: string): void {
    set(slug, { picking: false, pick: null });
    focus.aim("[data-draft-promote]");
    deps.redraw();
  }

  return {
    model(ticket, ctx) {
      return {
        slug: ticket.slug,
        draft: ticket.draft === true,
        project: ticket.project,
        projects: ctx.projects,
        hasWorkspace: made.has(ticket.slug) ? true : ctx.hasWorkspace,
        connected: ctx.connected,
        ui: ui(ticket.slug),
      };
    },
    handle(e) {
      const target = e.target instanceof Element ? e.target : null;
      const bar = target?.closest<HTMLElement>("[data-draft-bar]");
      const slug = bar?.dataset.slug;
      if (!target || !bar || !slug) return false;
      if (e.type === "change") {
        if (!target.hasAttribute("data-draft-promote-project")) return false;
        set(slug, { pick: (target as HTMLSelectElement).value });
        return true;
      }
      if (e.type === "keydown") {
        if ((e as KeyboardEvent).key !== "Escape" || !target.closest("[data-draft-promote-picker]") || ui(slug).busy) return false;
        e.preventDefault();
        closePicker(slug);
        return true;
      }
      if (e.type !== "click") return false;
      const btn = target.closest<HTMLButtonElement>("button");
      if (!btn || btn.disabled || !bar.contains(btn)) return false;
      if (btn.hasAttribute("data-draft-promote")) {
        if (bar.dataset.registered === "true") void promote(slug, null);
        else {
          set(slug, { picking: true });
          focus.aim("[data-draft-promote-project]");
          deps.redraw();
        }
        return true;
      }
      if (btn.hasAttribute("data-draft-promote-confirm")) {
        const select = bar.querySelector<HTMLSelectElement>("[data-draft-promote-project]");
        if (select?.value) void promote(slug, select.value);
        return true;
      }
      if (btn.hasAttribute("data-draft-promote-cancel")) {
        closePicker(slug);
        return true;
      }
      if (btn.hasAttribute("data-ticket-workspace-create")) {
        void makeWorkspace(slug);
        return true;
      }
      return false;
    },
    noteFocus: (container) => focus.note(container),
    restoreFocus: (container) => focus.restore(container, busy()),
    markWorkspaceCreated(slug) {
      made.set(slug, ++seq);
    },
    version: () => seq,
    reconcileWorkspace(slug, hasWorkspace, readSeq) {
      const madeAt = made.get(slug);
      if (madeAt !== undefined && readSeq >= madeAt && !hasWorkspace) made.delete(slug);
    },
    busy,
  };
}
