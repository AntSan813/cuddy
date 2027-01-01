/**
 * The Tasks tab's "Sent to agent" section: feedback he dropped, on any page,
 * that the agent hasn't triaged yet (core/annotations.ts), each with its
 * thumbnails (or, for one on the Side Panel itself, what it is on), target
 * and comment, queued Send now (when blocked), and a collapsible Manual
 * override disclosure (Create task, Attach to task, Dismiss).
 * Only Send now types into a terminal, as his explicit Send; the
 * others write cuddy.db alone.
 *
 * The picks, drafts, and override disclosure state live in the panel; this
 * module holds the pure choices (which annotations, which tasks) and builds
 * the DOM.
 */
import type { AnnotationThreadMessage, ChromeAnnotationSummary, ChromeAnnotationTriageAction, ChromeTaskSummary } from "../../src/core/chrome-protocol";
import { buildPanelTargetCard, parsePanelAnnotationPage, type PanelAnnotationPage } from "./panel-annotator";
import { renderShotStrip, type OpenShot, type ShotHub, type ThreadShotCache } from "./thread-shots";

/** What the Tasks tab shows: a ticket's board, and the session picked in the header; either may be none. */
export interface PendingTriageScope {
  ticketSlug: string | null;
  sessionKey: string | null;
}

/**
 * The pending annotations the Tasks tab offers for triage, oldest first (the
 * order he dropped them): on a ticket's board, that ticket's plus those on no
 * ticket (a public page's, the Side Panel's own) that went to the session he
 * picked; when no ticket is scoped (All tickets, or an unscoped session),
 * every pending annotation so none can be stranded if its session exits.
 */
export function pendingTriageFor(annotations: readonly ChromeAnnotationSummary[], scope: PendingTriageScope): ChromeAnnotationSummary[] {
  const toPicked = (a: ChromeAnnotationSummary) => scope.sessionKey !== null && a.sessionId === scope.sessionKey;
  const shown = (a: ChromeAnnotationSummary) =>
    scope.ticketSlug !== null ? a.ticketSlug === scope.ticketSlug || (a.ticketSlug === null && toPicked(a)) : true;
  return annotations.filter((a) => a.triageState === "pending" && shown(a)).sort((a, b) => a.createdAt - b.createdAt);
}

/** The tasks of `ticketSlug` an annotation can be attached to: his first, then the agent's plan, none done. */
export function attachableTasks(tasks: readonly ChromeTaskSummary[], ticketSlug: string): ChromeTaskSummary[] {
  const open = tasks.filter((t) => t.ticketSlug === ticketSlug && t.status !== "done");
  return [...open.filter((t) => t.source === "human"), ...open.filter((t) => t.source === "agent")];
}

/** What an annotation is on, in a line: its element, else the text it pinned, else its page's path. */
export function annotationTargetLabel(a: Pick<ChromeAnnotationSummary, "kind" | "selector" | "targetText" | "pageUrl">): string {
  if (a.selector) return a.selector;
  if (a.targetText) return `“${a.targetText}”`;
  if (a.kind === "region") return "A region of the page";
  try {
    return a.pageUrl ? new URL(a.pageUrl).pathname || "/" : "A note";
  } catch {
    return a.pageUrl ?? "A note";
  }
}

/** His screenshots, as the thumbnail strip takes a message's: the annotation stands in for its one message. */
export const annotationShotMessage = (a: ChromeAnnotationSummary): AnnotationThreadMessage => ({
  id: a.id,
  threadId: a.id,
  author: "user",
  body: a.comment,
  authorLabel: null,
  createdAt: a.createdAt,
  ...(a.attachments.length > 0 ? { attachments: a.attachments } : {}),
});

export interface PendingTriageView {
  hub: ShotHub | null;
  shots: ThreadShotCache;
  openShot: (shot: OpenShot) => void;
  /** Annotations with a triage request in flight: their buttons wait. */
  busy: ReadonlySet<string>;
  /** The one its pin on the page opened, marked for a moment. */
  highlighted: string | null;
  /** The task picked to attach each one to. */
  attachPicks: ReadonlyMap<string, string>;
  onPick: (annotationId: string, taskId: string) => void;
  /** The one whose Dismiss form is open, and what it says so far. */
  dismissOpen: string | null;
  dismissDraft: string;
  onDismissOpen: (annotationId: string | null) => void;
  onDismissDraft: (text: string) => void;
  /** Annotations whose collapsible Manual override disclosure is open across live redraws. */
  overrideOpenIds?: ReadonlySet<string>;
  onOverrideToggle?: (annotationId: string, open: boolean) => void;
  /** Sessions currently reporting `blocked`, so queued annotations offer Send anyway (explicit force-send). */
  blockedSessions?: ReadonlySet<string>;
  triage: (a: ChromeAnnotationSummary, action: ChromeAnnotationTriageAction, extra?: { taskId?: string; reason?: string; force?: boolean }) => void;
  /** Show a Side Panel annotation's element in the panel (its Locate in panel). */
  locateInPanel: (page: PanelAnnotationPage, selector: string) => void;
}

function button(label: string, action: string, onClick: () => void, disabled: boolean, primary = false): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = primary ? "btn sm" : "btn sm ghost";
  btn.dataset.triageAction = action;
  btn.textContent = label;
  btn.disabled = disabled;
  btn.addEventListener("click", onClick);
  return btn;
}

function buildAnnotationRow(a: ChromeAnnotationSummary, tasks: readonly ChromeTaskSummary[], view: PendingTriageView): HTMLDivElement {
  const busy = view.busy.has(a.id);
  const row = document.createElement("div");
  row.className = "tb-annotation";
  row.classList.toggle("tb-highlight", a.id === view.highlighted);
  row.dataset.annotationId = a.id;
  row.dataset.delivery = a.deliveryState;

  const top = document.createElement("div");
  top.className = "tb-task-top";
  const pill = document.createElement("span");
  pill.className = "tb-pill";
  pill.dataset.status = a.deliveryState === "queued" ? "queued" : "pending";
  pill.textContent = a.deliveryState === "queued" ? "Queued" : "Waiting";
  pill.title =
    a.deliveryState === "queued"
      ? "Saved, not sent to its agent yet: Send now delivers it, or use Manual override."
      : "Sent to the agent — waiting for it to attach, create a task, or dismiss it.";
  const target = document.createElement("span");
  target.className = "tb-task-title";
  target.textContent = annotationTargetLabel(a);
  target.title = a.pageUrl ?? "";
  top.append(pill, target);
  row.appendChild(top);

  const comment = document.createElement("div");
  comment.className = "tb-ann-comment";
  comment.textContent = a.comment;
  row.appendChild(comment);

  const panelPage = parsePanelAnnotationPage(a.pageUrl);
  if (panelPage) {
    const { selector } = a;
    row.appendChild(
      buildPanelTargetCard(document, panelPage, a, () => {
        if (selector) view.locateInPanel(panelPage, selector);
      }),
    );
  }
  const strip = view.hub ? renderShotStrip(annotationShotMessage(a), view.shots, view.hub, view.openShot) : null;
  if (strip) row.appendChild(strip);

  if (a.deliveryState === "queued") {
    const deliveryActions = document.createElement("div");
    deliveryActions.className = "tb-task-actions";
    const blocked = Boolean(a.sessionId && view.blockedSessions?.has(a.sessionId));
    const sendBtn = button(
      busy ? "Sending…" : blocked ? "Send anyway" : "Send now",
      "deliver",
      () => view.triage(a, "deliver", blocked ? { force: true } : undefined),
      busy,
      true,
    );
    if (blocked) sendBtn.title = "Session reports waiting on a prompt — click to send to the terminal anyway.";
    deliveryActions.appendChild(sendBtn);
    row.appendChild(deliveryActions);
  }

  const override = document.createElement("details");
  override.className = "tb-triage-override";
  override.dataset.triageOverride = a.id;
  let drawnOpen = Boolean(view.overrideOpenIds?.has(a.id) || view.dismissOpen === a.id || view.attachPicks.has(a.id));
  override.open = drawnOpen;
  // Setting `open` on a newly-created <details> queues a browser toggle event of its own:
  // only notify when the state differs from what was drawn (tracks consecutive toggles without redraws).
  override.addEventListener("toggle", () => {
    if (override.open === drawnOpen) return;
    drawnOpen = override.open;
    view.onOverrideToggle?.(a.id, override.open);
  });
  const summary = document.createElement("summary");
  summary.className = "tb-triage-override-toggle";
  summary.dataset.triageOverrideToggle = a.id;
  summary.textContent = "Manual override";
  override.appendChild(summary);

  const overrideBody = document.createElement("div");
  overrideBody.className = "tb-triage-override-body";
  const actions = document.createElement("div");
  actions.className = "tb-task-actions";
  actions.appendChild(button("Create task", "create_task", () => view.triage(a, "create_task"), busy));
  actions.appendChild(button("Dismiss", "dismiss", () => view.onDismissOpen(view.dismissOpen === a.id ? null : a.id), busy));
  overrideBody.appendChild(actions);

  if (tasks.length > 0) {
    const attach = document.createElement("form");
    attach.className = "tb-form tb-attach";
    const select = document.createElement("select");
    select.className = "tb-input";
    select.dataset.attachFor = a.id;
    select.setAttribute("aria-label", "Task to attach it to");
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Attach to task…";
    select.appendChild(none);
    const picked = view.attachPicks.get(a.id) ?? "";
    for (const t of tasks) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = `${t.source === "agent" ? "Plan: " : ""}${t.title}`;
      opt.selected = t.id === picked;
      select.appendChild(opt);
    }
    select.disabled = busy;
    select.addEventListener("change", () => view.onPick(a.id, select.value));
    const go = document.createElement("button");
    go.type = "submit";
    go.className = "btn sm ghost";
    go.dataset.triageAction = "attach";
    go.textContent = "Attach";
    go.disabled = busy || !tasks.some((t) => t.id === picked);
    attach.append(select, go);
    attach.addEventListener("submit", (e) => {
      e.preventDefault();
      if (picked) view.triage(a, "attach", { taskId: picked });
    });
    overrideBody.appendChild(attach);
  }

  if (view.dismissOpen === a.id) {
    const form = document.createElement("form");
    form.className = "tb-form tb-dismiss";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tb-input";
    input.dataset.taskInput = `dismiss:${a.id}`;
    input.value = view.dismissDraft;
    input.placeholder = "Why? (optional)";
    input.autocomplete = "off";
    input.addEventListener("input", () => view.onDismissDraft(input.value));
    const go = document.createElement("button");
    go.type = "submit";
    go.className = "btn sm";
    go.textContent = "Dismiss";
    go.disabled = busy;
    form.append(input, go);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const reason = input.value.trim();
      view.triage(a, "dismiss", reason ? { reason } : {});
    });
    overrideBody.appendChild(form);
  }
  override.appendChild(overrideBody);
  row.appendChild(override);
  return row;
}

/** The section, for the top of the Tasks tab; null when nothing waits for the agent. `tasksFor` gives each the tasks it may be attached to. */
export function buildPendingTriage(
  pending: readonly ChromeAnnotationSummary[],
  tasksFor: (a: ChromeAnnotationSummary) => readonly ChromeTaskSummary[],
  view: PendingTriageView,
): HTMLElement | null {
  if (pending.length === 0) return null;
  const section = document.createElement("section");
  section.className = "tb-section tb-pending";
  section.dataset.taskSection = "pending";
  const head = document.createElement("h3");
  head.className = "tb-head";
  head.textContent = `Sent to agent · ${pending.length} waiting`;
  head.title = "Feedback sent to the agent — it decides whether to attach it to an existing task, create a new task, or dismiss it.";
  section.appendChild(head);
  for (const a of pending) section.appendChild(buildAnnotationRow(a, tasksFor(a), view));
  return section;
}
