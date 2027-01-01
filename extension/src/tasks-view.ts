/**
 * The Side Panel's Tasks tab: on a ticket — the shown
 * tab's workspace's, or the picked session's on a tab of no workspace — a
 * banner, its bar (a draft's Promote, Give it a workspace: ticket-bar.ts),
 * the live Now strip for its agent, the loop strip, Pending triage, the
 * user's pins and tasks, and the agent's plan (or, before it keeps one, the
 * session's own to-do list, read only); on no ticket, every thread,
 * filtered by status and page or app, listed or grouped by ticket, under
 * the Track strip while the picked chat is on no ticket.
 *
 * Mounted once by sidepanel.ts behind TasksViewDeps, as sea-view.ts and
 * loop-strip.ts are: the panel hands it the state it draws, a PanelClient to
 * the background, and the elements it owns; everything else the tab holds
 * (filters, drafts, attached screenshots, what is in flight) lives here.
 *
 * Only an explicit Send types into a session — a thread reply, a
 * queued comment's Send now, a pending annotation's Send now, and Reply &
 * Unblock. Everything else goes to cuddy.db through the hub.
 */
import {
  MAX_REPLY_IMAGE_BYTES,
  normalizePageKey,
  pendingAnnotationPins,
  REPLY_IMAGE_MIMES,
  type AnnotationThread,
  type ChromeAnnotationSummary,
  type ChromeAnnotationTriageAction,
  type ChromeSessionSummary,
  type ChromeTaskSummary,
  type ChromeTicketSummary,
  type ReplyImage,
  type TranscriptTodo,
} from "../../src/core/chrome-protocol";
import { stripMarkdownInline } from "../../src/core/markdown";
import { renderThreadMarkdown, type FileOpenRequest } from "./file-drawer";
import { escapeCssAttr } from "./focus-keeper";
import { isBackingDraftTicket } from "./harness-modal";
import { diffListRows, THREAD_EXIT_MS, type ListSnapshot } from "./list-motion";
import { mountLoopStrip } from "./loop-strip";
import type {
  BgToPanelMessage,
  ExtensionStateSnapshot,
  PanelHubRequest,
  PanelHubResultFor,
  PanelToBgMessage,
  PinPresence,
  TaskChange,
} from "./messages";
import { buildPanelTargetCard, parsePanelAnnotationPage, type PanelAnnotationPage } from "./panel-annotator";
import { attachableTasks, buildPendingTriage, pendingTriageFor } from "./pending-triage";
import { formatTabHost, isPlainShellSession, shortSessionLabel } from "./session-format";
import { extractClipboardImage, inferImageMimeType } from "./term-paste";
import { createTicketBar, ticketBarHtml } from "./ticket-bar";
import {
  agentPlanLabel,
  annotatablePageUrl,
  filterThreadsByScope,
  filterThreadsForPanel,
  formatRelativeTime,
  formatThreadMessageAuthor,
  formatTicketStatusLabel,
  groupThreadsByTicket,
  humanTaskActions,
  isQueuedThread,
  nowSessionFor,
  pageThreadIndexMap,
  QUEUED_HINT,
  queuedSendBlocked,
  TASK_ACTION_LABELS,
  taskStatusLabel,
  tasksScopeOf,
  threadHeadline,
  threadOrigin,
  threadPagePath,
  threadStatusLabel,
  threadTargetLabel,
  ticketTaskBoard,
  type TasksScope,
  type ThreadScope,
  type ThreadScopeFilter,
  type ThreadViewMode,
  type TicketTaskBoard,
} from "./thread-format";
import { renderShotStrip, type OpenShot, type ShotHub, type ThreadShotCache } from "./thread-shots";

// ── The seam ────────────────────────────────────────────────────────────────

/** The panel's way to the background: a message, or a hub request answered by its `requestId` (null once the background went away). */
export interface PanelClient {
  post(msg: PanelToBgMessage): void;
  ask<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null>;
}

/** The parts of sidepanel.html the Tasks tab draws into and listens on. */
export interface TasksViewElements {
  list: HTMLElement;
  empty: HTMLElement;
  banner: HTMLElement;
  /** Under the banner: the ticket's Draft / workspace bar (ticket-bar.ts). */
  ticketBar: HTMLElement;
  nowStrip: HTMLElement;
  loopStrip: HTMLElement;
  /** Optional Active/Resolved segmented group wrapper (falls back to `statusBtns[0].closest(".seg-group")`). */
  statusGroup?: HTMLElement | null;
  statusBtns: readonly HTMLButtonElement[];
  scopeGroup: HTMLElement;
  scopeBtns: readonly HTMLButtonElement[];
  viewGroup: HTMLElement;
  viewBtns: readonly HTMLButtonElement[];
  activeCount: HTMLElement;
  resolvedCount: HTMLElement;
}

export interface TasksViewDeps {
  client: PanelClient;
  els: TasksViewElements;
  /** What the panel draws from; null before the background's first snapshot. */
  state(): ExtensionStateSnapshot | null;
  /** The session picked in the panel's header for the active tab. */
  selectedSession(): ChromeSessionSummary | null;
  /** Whether the Tasks tab is the one shown. */
  shown(): boolean;
  /** Show the Tasks tab (the panel redraws). */
  showTab(): void;
  /** Redraw the panel: something only this tab holds changed. */
  requestRender(): void;
  toast(tone: "info" | "warn" | "error", text: string): void;
  shots: { hub(): ShotHub | null; cache: ThreadShotCache; open(shot: OpenShot): void };
  ticketUrl(slug: string): string;
  openFile(link: Omit<FileOpenRequest, "session">, session: string | null): void;
  /** Show a Side Panel annotation's element where it is in the panel: its view, scrolled to and highlighted. */
  locateInPanel(page: PanelAnnotationPage, selector: string): void;
  /** He switched list and by-ticket views: the panel keeps it with its prefs. */
  onViewModeChange(mode: ThreadViewMode): void;
  now?: () => number;
}

export interface TasksView {
  /** Draw the tab from the state now; nothing is redrawn when nothing it shows changed. */
  render(): void;
  /** Forget what was drawn, so the next render draws again. */
  invalidate(): void;
  /** The Tasks tab was shown or hidden: hidden, the page's selection and hover clear and the Now strip's clock stops. */
  setShown(shown: boolean): void;
  /** The active tab moved to another page (or origin): a card it no longer lists closes. */
  pageChanged(originChanged: boolean): void;
  /** A pin's "Reply in panel" on the page: its card, opened and focused, or its Pending triage row. */
  openThread(threadId: string): void;
  /** A task a loop step links to, where the tab lists it, marked for a moment. */
  openTask(taskId: string): void;
  /** Opened from its Ticket page: the workspace's ticket, not every ticket. */
  showTicketTasks(): void;
  /** Focus "+ Add task" on `ticketSlug`'s board once drawn, optionally highlighting a newly created task. */
  focusNewTicketTask(ticketSlug: string, taskId?: string): void;
  viewMode(): ThreadViewMode;
  setViewMode(mode: ThreadViewMode): void;
  /** Send queued comments/annotations one at a time on his click, stopping at the first refusal. Shared with the panel's Send queued. */
  deliverQueued(threadIds: readonly string[], annotationIds?: readonly string[], opts?: { force?: boolean }): Promise<void>;
  isDelivering(): boolean;
  /** The background answers this tab hears (a thread reply's, a thread change's); true when it was one. */
  handleMessage(msg: BgToPanelMessage): boolean;
  /** The background or the bridge went away: what was waiting on it never will. */
  connectionLost(): void;
  destroy(): void;
}

// ── Pure parts (tested without a DOM) ───────────────────────────────────────

/** What the Now strip says of the agent working on the ticket. */
export interface NowStripModel {
  sessionKey: string;
  name: string;
  state: "working" | "blocked" | "idle";
  /** When it entered that state (epoch ms); null when unknown. */
  since: number | null;
  message: string | null;
  turns: number | null;
}

export function nowStripModel(s: ChromeSessionSummary): NowStripModel {
  return {
    sessionKey: s.key,
    name: shortSessionLabel(s),
    state: s.status === "working" ? "working" : s.status === "blocked" ? "blocked" : "idle",
    since: s.statusAt ?? null,
    message: s.statusMessage ?? s.message ?? null,
    turns: s.turnCount ?? null,
  };
}

/** A span of time as the Now strip counts it: `42s`, `3m 05s`, `1h 02m`. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The session's own to-do list, as the agent plan's place shows it before the agent keeps one: `Session to-dos · 2/5 done`. */
export const sessionTodosLabel = (todos: readonly TranscriptTodo[]): string =>
  `Session to-dos · ${todos.filter((t) => t.status === "completed").length}/${todos.length} done`;

/**
 * The session Reply & Unblock tells of a blocked task: the one it belongs
 * to while that is live and takes a reply, else `fallback`, the ticket's Now
 * strip agent. A task one session blocked on never goes to another just
 * because the panel's strip follows it.
 */
export function unblockRecipient(
  task: Pick<ChromeTaskSummary, "sessionId">,
  sessions: readonly ChromeSessionSummary[],
  fallback: ChromeSessionSummary | null,
): ChromeSessionSummary | null {
  const own = task.sessionId ? sessions.find((s) => s.key === task.sessionId && s.controllable && !isPlainShellSession(s)) : undefined;
  return own ?? fallback;
}

/** What a Reply & Unblock answer says once the reply is saved. */
export function unblockReplyNotice(res: { delivery?: string; message?: string }, sessionLabel: string | null): { tone: "info" | "warn"; text: string } {
  if (res.delivery === "sent") return { tone: "info", text: sessionLabel ? `Replied and unblocked — sent to ${sessionLabel}.` : "Replied and unblocked — sent to its session." };
  return { tone: "warn", text: res.message ?? "Replied and unblocked; not sent to a session." };
}

/** A screenshot attached to a reply before it is sent: what goes, and what its chip shows. */
export interface AttachedImage extends Required<ReplyImage> {
  name: string;
  size: number;
  /** An object URL for the chip's thumbnail; revoked when it goes. */
  previewUrl: string | null;
}

/** The type `file` is attached as, by its declared type or its name; or why it can't be attached to a reply. */
export function replyImageMime(file: { type?: string; name?: string; size: number }): { mime: string } | { refusal: string } {
  const mime = inferImageMimeType(file);
  if (!mime || !(REPLY_IMAGE_MIMES as readonly string[]).includes(mime)) return { refusal: "Attach a PNG, JPEG or WebP screenshot." };
  if (file.size > MAX_REPLY_IMAGE_BYTES) return { refusal: `That screenshot is over the ${MAX_REPLY_IMAGE_BYTES / (1024 * 1024)} MB limit.` };
  return { mime };
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const kb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);

const LOST_WORKER = "Lost the extension's background worker — try again.";

/** What each triage he makes says once it is done. */
const TRIAGED: Readonly<Record<ChromeAnnotationTriageAction, string>> = {
  create_task: "Added a task for it.",
  attach: "Attached it to the task.",
  dismiss: "Dismissed it.",
  deliver: "Sent it to its agent.",
};

const hubRequestId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

/** A drawn thread row that just left the list, with where it sat; read before the list is cleared. */
interface LeavingThreadRow {
  el: HTMLElement;
  height: number;
  nextId: string | null;
  prevId: string | null;
}

// ── The mount ───────────────────────────────────────────────────────────────

export function mountTasksView(deps: TasksViewDeps): TasksView {
  const { client, els } = deps;
  const now = deps.now ?? Date.now;

  let statusFilter: "active" | "resolved" = "active";
  let scopeFilter: ThreadScope = "page";
  let viewMode: ThreadViewMode = "list";
  let expandedThreadId: string | null = null;
  let highlightedTaskId: string | null = null;
  let highlightedAnnotationId: string | null = null;
  let lastSentSelectedThreadId: string | null = null;
  let lastSentHoveredThreadId: string | null = null;
  let pendingFocusReplyThreadId: string | null = null;
  let pendingReply: { requestId: string; threadId: string } | null = null;
  let deliveringQueued = false;
  let lastRenderKey = "";
  let lastThreadRows: ListSnapshot | null = null;
  let enteringThreads: ReadonlyMap<string, number> = new Map();
  /** He asked for every ticket's threads while on one: until the panel moves to another workspace or session. */
  let showAllTickets = false;
  let scopedKey: string | null = null;
  let addTaskPending = false;
  const tasksChanging = new Set<string>();
  let openTaskReplyId: string | null = null;
  let openUnblockId: string | null = null;
  let editingTitleId: string | null = null;
  let editingTitleOriginal = "";
  let editingTitleDraft = "";
  let editingTitleBusy = false;
  let editingTitleError: string | null = null;
  let editingTitleGen = 0;
  let pendingFocusRenameId: string | null = null;
  let pendingFocusRenameSelect = false;
  let pendingFocusRenameOpenId: string | null = null;
  let agentPlanFold: { ticketSlug: string; open: boolean } | null = null;
  const annotationsTriaging = new Set<string>();
  const annotationAttachPicks = new Map<string, string>();
  const overrideOpenIds = new Set<string>();
  let annotationDismissOpen: string | null = null;
  let annotationDismissDraft = "";
  /** What he is typing, by composer: `thread:<id>`, `task:<id>`, `unblock:<id>`, `add`. */
  const drafts = new Map<string, string>();
  /** The screenshot attached to each composer, by the same keys. */
  const images = new Map<string, AttachedImage>();
  /** The read under way of a screenshot being attached to a composer, by the same keys: its token, so a read cleared or superseded meanwhile lands nowhere. */
  const imageReads = new Map<string, number>();
  let lastImageRead = 0;
  let highlightTaskTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightAnnTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const loopStrip = mountLoopStrip(els.loopStrip, {
    act: async (ticketSlug, action) => {
      const res = await client.ask({ type: "LOOP_ACTION", requestId: hubRequestId("loop"), ticketSlug, action });
      return res ? { ok: res.ok, error: res.error } : { ok: false, error: LOST_WORKER };
    },
    toast: (text) => deps.toast("error", text),
    openTask: (taskId) => openTask(taskId),
  });

  // ── The bar under the banner: a promoted ticket's workspace bar ──

  /** Each ticket's workspace as ticket.get last said, with the summary and connection epoch it was read for. */
  const workspaceReads = new Map<string, { sig: string; has: boolean | null; status: "loading" | "ok" | "error"; epoch: number }>();
  let lastConnected = false;
  let connectEpoch = 0;
  const ticketBar = createTicketBar({
    ask: client.ask,
    toast: deps.toast,
    redraw: () => redraw(),
    changed: (slug) => workspaceReads.delete(slug),
  });
  let barMarkup = "";
  /** The ticket an Enable harness action with a first task just opened: focus "+ Add task" once drawn. */
  let focusAddTaskOn: string | null = null;
  /** A press under way in the bar: a redraw now would pull its control from under it before the click lands. */
  let barPressed = false;
  let barDeferred = false;

  /**
   * Whether `ticket` has a workspace, for Give it a workspace: yes while one
   * of its served workspaces is live (the state lists only those), else as
   * ticket.get last said, read again once its summary changes. Null while
   * the first read is on its way.
   */
  function workspaceOf(ticket: ChromeTicketSummary, state: ExtensionStateSnapshot): boolean | null {
    if (state.workspaces.some((w) => w.ticketSlug === ticket.slug)) return true;
    const sig = `${ticket.project}\u0000${ticket.draft === true}\u0000${ticket.status}\u0000${ticket.updatedAt ?? ""}`;
    const read = workspaceReads.get(ticket.slug);
    if (read?.sig === sig && (read.status === "ok" || read.status === "loading" || (read.status === "error" && read.epoch === connectEpoch))) {
      return read.has;
    }
    if (state.connection !== "connected") return read?.has ?? null;
    const epoch = connectEpoch;
    const readSeq = ticketBar.version();
    workspaceReads.set(ticket.slug, { sig, has: read?.has ?? null, status: "loading", epoch });
    void client.ask({ type: "TICKET_GET", requestId: hubRequestId("ticket"), slug: ticket.slug }).then((res) => {
      if (destroyed || workspaceReads.get(ticket.slug)?.sig !== sig) return;
      if (res?.ok) {
        const has = res.ticket.workspace !== null;
        workspaceReads.set(ticket.slug, { sig, has, status: "ok", epoch });
        ticketBar.reconcileWorkspace(ticket.slug, has, readSeq);
      } else {
        workspaceReads.set(ticket.slug, { sig, has: read?.has ?? null, status: "error", epoch });
      }
      redraw();
    });
    return read?.has ?? null;
  }

  /** Draw the ticket's workspace bar (or nothing for backing drafts / served workspaces); held while a press in it is under way. */
  function renderBar(state: ExtensionStateSnapshot, ticket: ChromeTicketSummary | null, isBackingDraft: boolean): void {
    const connected = state.connection === "connected";
    const projects = state.projects.map((p) => p.name).sort();
    const markup =
      ticket && !isBackingDraft
        ? ticketBarHtml(
            ticketBar.model(ticket, {
              projects,
              hasWorkspace: projects.includes(ticket.project) ? workspaceOf(ticket, state) : null,
              connected,
            }),
          )
        : "";
    if (markup === barMarkup) return;
    if (barPressed) {
      barDeferred = true;
      return;
    }
    barDeferred = false;
    ticketBar.noteFocus(els.ticketBar);
    barMarkup = markup;
    els.ticketBar.innerHTML = markup;
    els.ticketBar.hidden = markup === "";
    ticketBar.restoreFocus(els.ticketBar);
  }

  /** Focus "+ Add task" on the board of the ticket just enabled, once it is drawn; any other ticket's board drops it. */
  function handFocusToAddTask(scopeTicket: string | null): void {
    if (!focusAddTaskOn || !scopeTicket) return;
    const input = scopeTicket === focusAddTaskOn ? els.list.querySelector<HTMLInputElement>('[data-task-input="add"]') : null;
    if (scopeTicket !== focusAddTaskOn || input) focusAddTaskOn = null;
    input?.focus();
  }

  els.ticketBar.addEventListener("click", (e) => void ticketBar.handle(e));
  els.ticketBar.addEventListener("change", (e) => void ticketBar.handle(e));
  els.ticketBar.addEventListener("keydown", (e) => void ticketBar.handle(e));
  els.ticketBar.addEventListener("pointerdown", () => {
    barPressed = true;
  });
  const onBarPointerRelease = () => {
    if (!barPressed) return;
    barPressed = false;
    // After the click that ends the press has landed on the control it was on.
    if (barDeferred) setTimeout(() => !barPressed && redraw(), 0);
  };
  window.addEventListener("pointerup", onBarPointerRelease);
  window.addEventListener("pointercancel", onBarPointerRelease);

  const clearHighlightTimers = () => {
    if (highlightTaskTimer !== null) {
      clearTimeout(highlightTaskTimer);
      highlightTaskTimer = null;
    }
    if (highlightAnnTimer !== null) {
      clearTimeout(highlightAnnTimer);
      highlightAnnTimer = null;
    }
  };

  const redraw = () => {
    if (destroyed) return;
    lastRenderKey = "";
    deps.requestRender();
  };

  // ── The page's selection and hover ──

  const activePageUrl = (s: ExtensionStateSnapshot) => annotatablePageUrl(s.activeTab);

  function syncPageThreadSelection(threadId: string | null): void {
    const state = deps.state();
    const pageUrl = state ? activePageUrl(state) : null;
    const activeKey = pageUrl ? normalizePageKey(pageUrl) : "";
    let effectiveId: string | null = null;
    if (threadId && activeKey && deps.shown() && state) {
      const match = state.threads.find((t) => t.id === threadId && t.kind !== "note" && t.status !== "resolved" && t.pageKey === activeKey);
      if (match) effectiveId = match.id;
    }
    if (effectiveId === lastSentSelectedThreadId) return;
    lastSentSelectedThreadId = effectiveId;
    client.post({ type: "THREAD_SELECT_PAGE", threadId: effectiveId });
  }

  function setPageThreadHover(threadId: string | null): void {
    if (threadId === lastSentHoveredThreadId) return;
    lastSentHoveredThreadId = threadId;
    client.post({ type: "THREAD_HOVER_PAGE", threadId });
  }

  // ── Requests ──

  function resolveReplySession(thread: AnnotationThread): ChromeSessionSummary | null {
    const state = deps.state();
    const chosen = deps.selectedSession();
    if (chosen && chosen.controllable && !isPlainShellSession(chosen)) return chosen;
    if (!state || !thread.sessionId) return chosen && !isPlainShellSession(chosen) ? chosen : null;
    const fromThread = state.sessions.find((s) => s.key === thread.sessionId && s.controllable && !isPlainShellSession(s));
    return fromThread ?? (chosen && !isPlainShellSession(chosen) ? chosen : null);
  }

  const imageFields = (key: string): ReplyImage => {
    const image = images.get(key);
    return image ? { imageBase64: image.imageBase64, imageMime: image.imageMime } : {};
  };

  /** Composer `key`'s screenshot gone, and any read of one under way for it discarded. */
  function dropImage(key: string): void {
    const image = images.get(key);
    if (image?.previewUrl) URL.revokeObjectURL(image.previewUrl);
    images.delete(key);
    imageReads.delete(key);
  }

  /** Whether composer `key` is still reading the screenshot attached to it: its Send waits until it is read. */
  const readingImage = (key: string): boolean => imageReads.has(key);

  /**
   * Attach `file` to composer `key` in place of any it had, or say why it
   * can't be. Its Send waits while the file is read; a read the composer's
   * clear, send or a newer attach overtook lands nowhere.
   */
  async function attachImage(key: string, file: File): Promise<void> {
    const checked = replyImageMime(file);
    if ("refusal" in checked) {
      deps.toast("warn", checked.refusal);
      return;
    }
    const token = ++lastImageRead;
    dropImage(key);
    imageReads.set(key, token);
    redraw();
    let bytes: Uint8Array | null = null;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      // Said below, unless this read was overtaken.
    }
    if (imageReads.get(key) !== token) return;
    imageReads.delete(key);
    if (!bytes) {
      deps.toast("error", "Couldn't read that screenshot.");
      redraw();
      return;
    }
    images.set(key, {
      imageBase64: base64Of(bytes),
      imageMime: checked.mime,
      name: file.name || "pasted screenshot",
      size: bytes.length,
      previewUrl: typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null,
    });
    redraw();
  }

  function sendThreadReply(thread: AnnotationThread, textarea: HTMLTextAreaElement): void {
    const state = deps.state();
    if (!state || state.connection !== "connected" || pendingReply !== null) return;
    const body = textarea.value.trim();
    if (!body) {
      textarea.focus();
      return;
    }
    if (readingImage(`thread:${thread.id}`)) return;
    const target = resolveReplySession(thread);
    if (!target) {
      deps.toast("warn", "Select a live Herdr session above before sending a reply.");
      return;
    }
    const requestId = `treply-${Date.now()}`;
    pendingReply = { requestId, threadId: thread.id };
    drafts.set(`thread:${thread.id}`, textarea.value);
    redraw();
    client.post({ type: "THREAD_REPLY", requestId, threadId: thread.id, body, sessionId: target.key, ...imageFields(`thread:${thread.id}`) });
  }

  /** Add, move or answer a task through the hub (cuddy.db only: no terminal hears it), saying what went wrong. */
  async function changeTask(change: TaskChange, failure: string): Promise<boolean> {
    const res = await client.ask({ type: "TASK_CHANGE", requestId: hubRequestId("task"), change });
    if (!res?.ok) deps.toast("error", res?.error ?? `${failure} ${LOST_WORKER}`);
    return Boolean(res?.ok);
  }

  async function addTask(ticketSlug: string): Promise<void> {
    const title = (drafts.get("add") ?? "").trim();
    if (!title || addTaskPending) return;
    addTaskPending = true;
    redraw();
    const ok = await changeTask({ op: "create", ticketSlug, title }, "Couldn't add the task.");
    addTaskPending = false;
    if (ok) drafts.delete("add");
    redraw();
  }

  async function moveTask(task: ChromeTaskSummary, change: TaskChange, failure: string): Promise<void> {
    if (tasksChanging.has(task.id)) return;
    tasksChanging.add(task.id);
    redraw();
    const ok = await changeTask(change, failure);
    tasksChanging.delete(task.id);
    if (ok && change.op === "reply") {
      drafts.delete(`task:${task.id}`);
      dropImage(`task:${task.id}`);
      openTaskReplyId = null;
    }
    redraw();
  }

  function resetRenameState(opts: { restoreFocusTo?: string | null; force?: boolean } = {}): boolean {
    if (editingTitleBusy && !opts.force) return false;
    const had = editingTitleId !== null || editingTitleBusy || editingTitleError !== null;
    editingTitleGen++;
    editingTitleId = null;
    editingTitleOriginal = "";
    editingTitleDraft = "";
    editingTitleBusy = false;
    editingTitleError = null;
    pendingFocusRenameId = null;
    pendingFocusRenameSelect = false;
    if (opts.restoreFocusTo) pendingFocusRenameOpenId = opts.restoreFocusTo;
    return had;
  }

  function openRename(taskId: string, currentTitle: string): void {
    if (editingTitleBusy) return;
    editingTitleGen++;
    editingTitleId = taskId;
    editingTitleOriginal = currentTitle.replace(/\s+/g, " ").trim();
    editingTitleDraft = currentTitle;
    editingTitleError = null;
    pendingFocusRenameId = taskId;
    pendingFocusRenameSelect = true;
    pendingFocusRenameOpenId = null;
    redraw();
  }

  function cancelRename(restoreFocus = false): void {
    if (editingTitleBusy) return;
    const prev = editingTitleId;
    resetRenameState({ restoreFocusTo: restoreFocus ? prev : null });
    redraw();
  }

  async function submitRename(taskId: string): Promise<void> {
    if (editingTitleBusy || editingTitleId !== taskId) return;
    const trimmed = editingTitleDraft.replace(/\s+/g, " ").trim();
    if (!trimmed) {
      editingTitleError = "Title can't be empty.";
      pendingFocusRenameId = taskId;
      pendingFocusRenameSelect = false;
      redraw();
      return;
    }
    if (trimmed === editingTitleOriginal) {
      cancelRename(true);
      return;
    }
    const gen = ++editingTitleGen;
    editingTitleBusy = true;
    editingTitleError = null;
    redraw();
    const res = await client.ask({ type: "TASK_CHANGE", requestId: hubRequestId("task"), change: { op: "rename", taskId, title: trimmed } });
    if (destroyed || gen !== editingTitleGen || editingTitleId !== taskId) return;
    editingTitleBusy = false;
    if (res?.ok) {
      editingTitleId = null;
      editingTitleOriginal = "";
      editingTitleDraft = "";
      editingTitleError = null;
      pendingFocusRenameOpenId = taskId;
    } else {
      editingTitleError = res?.error ?? `Couldn't rename the task. ${LOST_WORKER}`;
      pendingFocusRenameId = taskId;
      pendingFocusRenameSelect = false;
    }
    redraw();
  }

  /**
   * His Reply & Unblock: the reply (and screenshot) saved and the task
   * unblocked by the hub, then sent to `recipient` (unblockRecipient) as his
   * explicit Send; the answer says whether it went.
   */
  async function unblockReply(task: ChromeTaskSummary, recipient: ChromeSessionSummary | null): Promise<void> {
    const key = `unblock:${task.id}`;
    const body = (drafts.get(key) ?? "").trim();
    if (!body || tasksChanging.has(task.id) || readingImage(key)) return;
    tasksChanging.add(task.id);
    redraw();
    const res = await client.ask({
      type: "TASK_UNBLOCK_REPLY",
      requestId: hubRequestId("unblock"),
      taskId: task.id,
      body,
      ...(recipient ? { sessionId: recipient.key } : {}),
      ...imageFields(key),
    });
    tasksChanging.delete(task.id);
    if (res?.ok) {
      const notice = unblockReplyNotice(res, recipient ? shortSessionLabel(recipient) : null);
      deps.toast(notice.tone, notice.text);
      drafts.delete(key);
      dropImage(key);
      if (openUnblockId === task.id) openUnblockId = null;
    } else {
      deps.toast("error", res?.error ?? LOST_WORKER);
    }
    redraw();
  }

  /**
   * His own triage of a pending annotation through the hub: Create task,
   * Attach and Dismiss write cuddy.db alone; Send now types its queued prompt,
   * his explicit Send. The hub's push redraws the section without it.
   */
  async function triagePendingAnnotation(
    a: ChromeAnnotationSummary,
    action: ChromeAnnotationTriageAction,
    extra: { taskId?: string; reason?: string; ticketSlug?: string; force?: boolean } = {},
  ): Promise<void> {
    if (annotationsTriaging.has(a.id)) return;
    annotationsTriaging.add(a.id);
    redraw();
    const res = await client.ask({ type: "ANNOTATION_TRIAGE", requestId: hubRequestId("annotation"), annotationId: a.id, action, ...extra });
    annotationsTriaging.delete(a.id);
    if (res?.ok) {
      deps.toast("info", TRIAGED[action]);
      annotationAttachPicks.delete(a.id);
      overrideOpenIds.delete(a.id);
      if (annotationDismissOpen === a.id) annotationDismissOpen = null;
      if (res.task) highlightTask(res.task.id);
    } else {
      deps.toast(res?.status === "blocked" ? "warn" : "error", res?.error ?? LOST_WORKER);
    }
    redraw();
  }

  async function deliverQueued(threadIds: readonly string[], annotationIds: readonly string[] = [], opts?: { force?: boolean }): Promise<void> {
    const total = threadIds.length + annotationIds.length;
    if (deliveringQueued || total === 0) return;
    deliveringQueued = true;
    redraw();
    let outcome: { tone: "info" | "warn" | "error"; text: string } = { tone: "info", text: total === 1 ? "Queued comment sent." : "Queued comments sent." };
    let stopped = false;
    const force = opts?.force === true;
    for (const threadId of threadIds) {
      // One batch's threads go out together: skip any an earlier Send here already took.
      if (!deps.state()?.threads.some((t) => t.id === threadId && isQueuedThread(t))) continue;
      const res = await client.ask({ type: "THREAD_DELIVER", requestId: hubRequestId("deliver"), threadId, ...(force ? { force: true } : {}) });
      if (!res?.ok) {
        outcome = { tone: res?.status === "blocked" ? "warn" : "error", text: res?.message ?? LOST_WORKER };
        stopped = true;
        break;
      }
    }
    if (!stopped) {
      for (const annotationId of annotationIds) {
        if (!deps.state()?.annotations.some((a) => a.id === annotationId && a.triageState === "pending" && a.deliveryState === "queued")) continue;
        const res = await client.ask({
          type: "ANNOTATION_TRIAGE",
          requestId: hubRequestId("annotation"),
          annotationId,
          action: "deliver",
          ...(force ? { force: true } : {}),
        });
        if (!res?.ok) {
          outcome = { tone: res?.status === "blocked" ? "warn" : "error", text: res?.error ?? LOST_WORKER };
          break;
        }
      }
    }
    deliveringQueued = false;
    deps.toast(outcome.tone, outcome.text);
    redraw();
  }

  // ── Marks that last a moment ──

  function highlightTask(taskId: string): void {
    highlightedTaskId = taskId;
    if (highlightTaskTimer !== null) clearTimeout(highlightTaskTimer);
    highlightTaskTimer = setTimeout(() => {
      highlightTaskTimer = null;
      if (destroyed || highlightedTaskId !== taskId) return;
      highlightedTaskId = null;
      redraw();
    }, 1_600);
  }

  function openTask(taskId: string): void {
    const state = deps.state();
    const task = state?.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (task.source === "agent" && task.ticketSlug) agentPlanFold = { ticketSlug: task.ticketSlug, open: true };
    else statusFilter = task.status === "done" ? "resolved" : "active";
    if (state?.threads.some((t) => t.id === taskId)) expandedThreadId = taskId;
    if (editingTitleId && editingTitleId !== taskId && !editingTitleBusy) resetRenameState();
    highlightTask(taskId);
    redraw();
    const row = els.list.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`) ?? drawnThreadRow(taskId);
    row?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function openThread(threadId: string): void {
    const state = deps.state();
    // A pending annotation's pin is no thread: its row is in Pending triage, shown with what is open.
    const ann = state?.annotations.find((a) => a.id === threadId);
    if (ann) {
      const chosen = deps.selectedSession();
      const scope = tasksScopeOf(state?.activeWorkspace ?? null, chosen);
      scopedKey = scope?.key ?? null;
      const inScoped = scope
        ? pendingTriageFor(state!.annotations, { ticketSlug: scope.ticketSlug, sessionKey: chosen?.key ?? null }).some((a) => a.id === ann.id)
        : true;
      showAllTickets = !inScoped;
      statusFilter = "active";
      if (editingTitleId && !editingTitleBusy) resetRenameState();
      highlightedAnnotationId = threadId;
      lastRenderKey = "";
      deps.showTab();
      els.list.querySelector<HTMLElement>(`[data-annotation-id="${CSS.escape(threadId)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
      if (highlightAnnTimer !== null) clearTimeout(highlightAnnTimer);
      highlightAnnTimer = setTimeout(() => {
        highlightAnnTimer = null;
        if (destroyed || highlightedAnnotationId !== threadId) return;
        highlightedAnnotationId = null;
        redraw();
      }, 1_600);
      return;
    }
    const thread = state?.threads.find((t) => t.id === threadId) ?? null;
    if (thread && state) {
      statusFilter = thread.status === "resolved" ? "resolved" : "active";
      const pageUrl = activePageUrl(state);
      if (pageUrl && filterThreadsByScope([thread], scopeFilter, pageUrl).length === 0) {
        scopeFilter = "app";
        if (filterThreadsByScope([thread], "app", pageUrl).length === 0) {
          deps.toast("info", `That thread is on ${formatTabHost(thread.pageUrl ?? "")} — open that app to see it here.`);
        }
      }
    }
    expandedThreadId = threadId;
    if (editingTitleId && editingTitleId !== threadId && !editingTitleBusy) resetRenameState();
    pendingFocusReplyThreadId = threadId;
    lastRenderKey = "";
    deps.showTab();
    syncPageThreadSelection(threadId);
  }

  // ── Leaving rows fold away instead of jumping ──

  const drawnThreadRow = (id: string | null): HTMLElement | null =>
    id ? els.list.querySelector<HTMLElement>(`.thread-item[data-thread-id="${CSS.escape(id)}"]:not([data-leaving])`) : null;

  function siblingThreadId(el: Element, step: "nextElementSibling" | "previousElementSibling"): string | null {
    for (let at = el[step]; at; at = at[step]) {
      if ((at as HTMLElement).matches(".thread-item:not([data-leaving])")) return (at as HTMLElement).dataset.threadId ?? null;
    }
    return null;
  }

  function captureLeavingThreadRows(ids: readonly string[]): LeavingThreadRow[] {
    if (ids.length === 0 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return [];
    return ids.flatMap((id) => {
      const el = drawnThreadRow(id);
      if (!el) return [];
      return [{ el, height: el.offsetHeight, nextId: siblingThreadId(el, "nextElementSibling"), prevId: siblingThreadId(el, "previousElementSibling") }];
    });
  }

  /**
   * Put each row that left back where it sat, inert, and fold it to nothing so
   * the rows around it close up instead of jumping. A row whose neighbors left
   * too (its group emptied, the list changed shape) just goes.
   */
  function foldAwayLeavingThreadRows(rows: readonly LeavingThreadRow[]): void {
    for (const { el, height, nextId, prevId } of rows) {
      const next = drawnThreadRow(nextId);
      const prev = next ? null : drawnThreadRow(prevId);
      if (!next && !prev) continue;
      el.inert = true;
      el.setAttribute("aria-hidden", "true");
      delete el.dataset.entering;
      el.dataset.leaving = "true";
      el.style.maxHeight = `${height}px`;
      if (next) next.before(el);
      else prev?.after(el);
      // The list's row gap stays behind a zero-height row, so the fold pulls it in too.
      const gap = parseFloat(getComputedStyle(el.parentElement ?? els.list).rowGap) || 0;
      void el.offsetHeight; // Commit the start height, or the fold would not transition.
      el.dataset.leaving = "folding";
      el.style.maxHeight = "0px";
      el.style.marginBottom = `${-gap}px`;
      setTimeout(() => el.remove(), THREAD_EXIT_MS);
    }
  }

  // ── Small builders ──

  function button(className: string, text: string, onClick: (e: MouseEvent) => void, opts: { disabled?: boolean; title?: string; data?: Record<string, string> } = {}): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.textContent = text;
    btn.disabled = opts.disabled ?? false;
    if (opts.title) btn.title = opts.title;
    for (const [k, v] of Object.entries(opts.data ?? {})) btn.dataset[k] = v;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function taskInput(key: string, placeholder: string, onInput?: (v: string) => void): HTMLInputElement {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tb-input";
    input.dataset.taskInput = key;
    input.value = drafts.get(key) ?? "";
    input.placeholder = placeholder;
    input.autocomplete = "off";
    input.addEventListener("input", () => {
      drafts.set(key, input.value);
      onInput?.(input.value);
    });
    return input;
  }

  /**
   * A composer's screenshot controls: a hidden file picker behind an Attach
   * button, a paste of an image into `field` attaching it, and a chip with a
   * remove button: the attached one's, with its thumbnail, or "Reading
   * image…" while one is read, when `reading` says its Send must wait.
   */
  function attachControls(key: string, field: HTMLTextAreaElement | HTMLInputElement, disabled: boolean): { attach: HTMLElement; chip: HTMLElement | null; reading: boolean } {
    field.addEventListener("paste", (e) => {
      const file = extractClipboardImage((e as ClipboardEvent).clipboardData);
      if (!file) return;
      e.preventDefault();
      void attachImage(key, file);
    });
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = REPLY_IMAGE_MIMES.join(",");
    picker.hidden = true;
    picker.dataset.replyShotInput = key;
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (file) void attachImage(key, file);
    });
    const open = button("btn sm ghost reply-shot-attach", "📎 Screenshot", () => picker.click(), { disabled, title: "Attach a screenshot (or paste one into the reply)", data: { replyShotAttach: key } });
    const attach = document.createElement("span");
    attach.className = "reply-shot-controls";
    attach.append(picker, open);

    const reading = readingImage(key);
    const image = images.get(key);
    if (!reading && !image) return { attach, chip: null, reading };
    const chip = document.createElement("span");
    chip.className = "reply-shot-chip";
    const label = document.createElement("span");
    label.className = "reply-shot-name";
    if (image) {
      chip.dataset.replyShotChip = key;
      if (image.previewUrl) {
        const img = document.createElement("img");
        img.src = image.previewUrl;
        img.alt = "Attached screenshot";
        chip.appendChild(img);
      }
      label.textContent = `${image.name} · ${kb(image.size)}`;
      label.title = image.name;
    } else {
      chip.dataset.replyShotReading = key;
      label.textContent = "Reading image…";
    }
    const remove = button("reply-shot-remove", "✕", () => {
      dropImage(key);
      redraw();
    }, { title: "Remove the screenshot", data: { replyShotRemove: key } });
    remove.setAttribute("aria-label", "Remove the screenshot");
    chip.append(label, remove);
    return { attach, chip, reading };
  }

  // ── The banner and the Now strip ──

  /**
   * The banner over a real ticket's Tasks tab: its ticket, how the panel got
   * to it (this tab's workspace, or the picked session on a tab of no
   * workspace), a link to the ticket's page, and the switch between it and
   * every ticket. Hidden completely for adopted chats backed by a draft ticket.
   */
  function renderBanner(scope: TasksScope | null, scopeTicket: string | null, ticket: ChromeTicketSummary | null, isBackingDraft: boolean): void {
    const hide = !scope || isBackingDraft;
    els.banner.hidden = hide;
    els.banner.replaceChildren();
    delete els.banner.dataset.via;
    if (hide) return;
    const slug = scope.ticketSlug;
    const scopeBtn = button("link-btn ws-banner-scope", scopeTicket ? "All tickets" : `Back to ${slug}`, () => {
      showAllTickets = scopeTicket !== null;
      if (editingTitleId && !editingTitleBusy) resetRenameState();
      redraw();
    }, { title: scopeTicket ? "Browse every ticket's threads" : `Show only ${slug}'s pins, tasks and agent plan`, data: { tasksScope: scopeTicket ? "all" : "ticket" } });
    if (!scopeTicket) {
      const note = document.createElement("span");
      note.className = "ws-banner-all";
      note.textContent = "All tickets";
      els.banner.append(note, scopeBtn);
      return;
    }
    els.banner.dataset.via = scope.via;
    const main = document.createElement("div");
    main.className = "ws-banner-main";
    const slugEl = document.createElement("span");
    slugEl.className = "ws-banner-slug";
    slugEl.textContent = slug;
    main.appendChild(slugEl);
    const titleText = scope.ticketTitle ?? ticket?.title ?? "";
    if (titleText) {
      const titleEl = document.createElement("span");
      titleEl.className = "ws-banner-title";
      titleEl.textContent = ` · ${titleText}`;
      titleEl.title = titleText;
      main.appendChild(titleEl);
    }
    if (scope.via === "session") {
      const via = document.createElement("span");
      via.className = "ws-banner-via";
      via.textContent = "via session";
      via.title = "This tab is on no workspace: showing the picked session's ticket";
      main.appendChild(via);
    }
    const link = document.createElement("a");
    link.className = "ws-banner-link";
    link.href = deps.ticketUrl(slug);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open ticket ↗";
    els.banner.append(main, link, scopeBtn);
  }

  /**
   * The top session header already shows the active session, live dot, and
   * working state (and the blocked banner handles prompts), so the redundant
   * Now strip stays hidden in the Side Panel Tasks tab.
   */
  function renderNowStrip(): void {
    els.nowStrip.hidden = true;
    els.nowStrip.replaceChildren();
  }

  // ── Task rows ──

  function lastMessageLine(task: ChromeTaskSummary, className: string): HTMLDivElement | null {
    const last = task.messages[task.messages.length - 1];
    if (!last) return null;
    const msg = document.createElement("div");
    msg.className = className;
    msg.textContent = `${formatThreadMessageAuthor(last)}: ${stripMarkdownInline(last.body)}`;
    msg.title = `${task.messages.length} message${task.messages.length === 1 ? "" : "s"} · ${formatRelativeTime(last.createdAt)}`;
    return msg;
  }

  const isBlocked = (task: ChromeTaskSummary) => task.blockedReason !== null && task.status !== "done";

  function blockedReasonLine(task: ChromeTaskSummary): HTMLDivElement {
    const why = document.createElement("div");
    why.className = "tb-blocked";
    why.textContent = task.blockedReason;
    return why;
  }

  /** Under a pin's card while its task is blocked: what it is blocked on, Reply & Unblock, and its form when open. */
  function blockedPinSection(task: ChromeTaskSummary, nowSession: ChromeSessionSummary | null, connected: boolean): HTMLDivElement {
    const section = document.createElement("div");
    section.className = "thread-blocked";
    section.dataset.threadBlocked = task.id;
    const actions = document.createElement("div");
    actions.className = "tb-task-actions";
    actions.appendChild(unblockToggle(task, connected));
    section.append(blockedReasonLine(task), actions);
    if (openUnblockId === task.id) section.appendChild(unblockForm(task, nowSession, connected));
    return section;
  }

  /** His Reply & Unblock form on a blocked task: what to answer, a screenshot, and Send, to the task's own session or else `nowSession`. */
  function unblockForm(task: ChromeTaskSummary, nowSession: ChromeSessionSummary | null, connected: boolean): HTMLFormElement {
    const key = `unblock:${task.id}`;
    const busy = tasksChanging.has(task.id);
    const session = unblockRecipient(task, deps.state()?.sessions ?? [], nowSession);
    const form = document.createElement("form");
    form.className = "tb-form tb-unblock";
    form.dataset.unblockForm = task.id;
    const field = document.createElement("textarea");
    field.className = "tb-input tb-unblock-input";
    field.dataset.taskInput = key;
    field.rows = 2;
    field.placeholder = "Answer what it's blocked on…";
    field.value = drafts.get(key) ?? "";
    const send = document.createElement("button");
    send.type = "submit";
    send.className = "btn sm";
    send.dataset.unblockSend = task.id;
    send.textContent = busy ? "Sending…" : "Reply & Unblock";
    const { attach, chip, reading } = attachControls(key, field, busy);
    const sync = () => (send.disabled = busy || reading || !connected || !field.value.trim());
    sync();
    field.addEventListener("input", () => {
      drafts.set(key, field.value);
      sync();
    });
    field.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void unblockReply(task, session);
      }
    });
    const bar = document.createElement("div");
    bar.className = "tb-form-bar";
    const target = document.createElement("span");
    target.className = "tb-unblock-target";
    target.textContent = session ? `→ ${shortSessionLabel(session)}` : "Saved for its agent (no live session)";
    bar.append(attach, target, send);
    form.append(field, ...(chip ? [chip] : []), bar);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void unblockReply(task, session);
    });
    return form;
  }

  function unblockToggle(task: ChromeTaskSummary, connected: boolean): HTMLButtonElement {
    const btn = button("btn sm tb-unblock-open", "Reply & Unblock", () => {
      openUnblockId = openUnblockId === task.id ? null : task.id;
      redraw();
    }, { disabled: !connected, data: { taskAction: "unblock-reply" } });
    btn.setAttribute("aria-expanded", String(openUnblockId === task.id));
    return btn;
  }

  function buildRenameButton(taskId: string, currentTitle: string, connected: boolean, className = "btn sm ghost"): HTMLButtonElement {
    return button(
      className,
      "Rename",
      (e) => {
        e.stopPropagation();
        openRename(taskId, currentTitle);
      },
      {
        disabled: !connected || editingTitleBusy,
        title: "Rename task",
        data: { taskRenameOpen: taskId },
      },
    );
  }

  function buildRenameForm(taskId: string, connected: boolean): HTMLFormElement {
    const form = document.createElement("form");
    form.className = "tb-form tb-rename";
    form.dataset.taskRenameForm = taskId;
    form.addEventListener("click", (e) => e.stopPropagation());
    form.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelRename(true);
      }
    });
    const row = document.createElement("div");
    row.className = "tb-rename-row";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tb-input tb-rename-input";
    input.dataset.taskRenameInput = taskId;
    input.value = editingTitleDraft;
    input.setAttribute("maxlength", "240");
    input.autocomplete = "off";
    input.setAttribute("aria-label", "Task title");
    input.disabled = editingTitleBusy;
    input.addEventListener("input", () => {
      editingTitleDraft = input.value;
      if (editingTitleError) {
        editingTitleError = null;
        form.querySelector<HTMLElement>("[data-task-rename-error]")?.remove();
      }
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void submitRename(taskId);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelRename(true);
      }
    });
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "btn sm";
    save.dataset.taskRenameSave = taskId;
    save.textContent = editingTitleBusy ? "Saving…" : "Save";
    save.disabled = editingTitleBusy || !connected;
    const cancel = button(
      "btn sm ghost",
      "Cancel",
      (e) => {
        e.stopPropagation();
        cancelRename(true);
      },
      {
        disabled: editingTitleBusy,
        data: { taskRenameCancel: taskId },
      },
    );
    row.append(input, save, cancel);
    form.appendChild(row);
    if (editingTitleError) {
      const err = document.createElement("div");
      err.className = "tb-rename-error";
      err.dataset.taskRenameError = taskId;
      err.setAttribute("role", "alert");
      err.textContent = editingTitleError;
      form.appendChild(err);
    }
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void submitRename(taskId);
    });
    return form;
  }

  /** One of his plain tasks: its status, title, why it is blocked, its latest message, and its moves. */
  function buildHumanTaskRow(task: ChromeTaskSummary, session: ChromeSessionSummary | null, connected: boolean): HTMLDivElement {
    const busy = tasksChanging.has(task.id);
    const row = document.createElement("div");
    row.className = "tb-task";
    row.classList.toggle("tb-highlight", task.id === highlightedTaskId);
    row.dataset.taskId = task.id;
    row.dataset.status = task.status;
    row.dataset.blocked = String(task.blockedReason !== null);
    const top = document.createElement("div");
    top.className = "tb-task-top";
    const pill = document.createElement("span");
    pill.className = "tb-pill";
    pill.dataset.status = isBlocked(task) ? "blocked" : task.status;
    pill.textContent = taskStatusLabel(task);
    const title = document.createElement("span");
    title.className = "tb-task-title";
    title.textContent = task.title;
    title.title = task.title;
    top.append(pill, title);
    row.appendChild(top);
    if (editingTitleId === task.id) row.appendChild(buildRenameForm(task.id, connected));
    if (isBlocked(task)) row.appendChild(blockedReasonLine(task));
    const last = lastMessageLine(task, "tb-last");
    if (last) row.appendChild(last);

    const actions = document.createElement("div");
    actions.className = "tb-task-actions";
    if (isBlocked(task)) actions.appendChild(unblockToggle(task, connected));
    for (const action of humanTaskActions(task)) {
      actions.appendChild(
        button("btn sm ghost", TASK_ACTION_LABELS[action], () => void moveTask(task, { op: "status", taskId: task.id, action }, `Couldn't ${TASK_ACTION_LABELS[action].toLowerCase()} the task.`), {
          disabled: busy,
          data: { taskAction: action },
        }),
      );
    }
    if (task.status !== "done") {
      const replyBtn = button("btn sm ghost", "Reply", () => {
        openTaskReplyId = openTaskReplyId === task.id ? null : task.id;
        redraw();
      }, { data: { taskAction: "reply" } });
      replyBtn.setAttribute("aria-expanded", String(openTaskReplyId === task.id));
      actions.appendChild(replyBtn);
    }
    if (editingTitleId !== task.id) actions.appendChild(buildRenameButton(task.id, task.title, connected));
    row.appendChild(actions);

    if (openUnblockId === task.id && isBlocked(task)) row.appendChild(unblockForm(task, session, connected));
    if (openTaskReplyId === task.id && task.status !== "done") {
      const key = `task:${task.id}`;
      const form = document.createElement("form");
      form.className = "tb-form";
      const input = taskInput(key, "Reply… (saved for the agent to read)");
      const { attach, chip, reading } = attachControls(key, input, busy);
      const send = document.createElement("button");
      send.type = "submit";
      send.className = "btn sm";
      send.textContent = busy ? "Saving…" : "Save";
      send.disabled = busy || reading;
      form.append(input, attach, send, ...(chip ? [chip] : []));
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const body = (drafts.get(key) ?? "").trim();
        if (body && !readingImage(key)) void moveTask(task, { op: "reply", taskId: task.id, body, ...imageFields(key) }, "Couldn't save the reply.");
      });
      row.appendChild(form);
    }
    return row;
  }

  /**
   * One step of the agent's plan: a status dot, its title and pill, why it is
   * blocked, and its latest note — what the agent last said of it. A blocked
   * step offers Reply & Unblock; otherwise it is read only.
   */
  function buildAgentStepRow(task: ChromeTaskSummary, session: ChromeSessionSummary | null, connected: boolean): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "tb-step";
    li.classList.toggle("tb-highlight", task.id === highlightedTaskId);
    li.dataset.taskId = task.id;
    li.dataset.status = isBlocked(task) ? "blocked" : task.status;
    const dot = document.createElement("span");
    dot.className = "tb-dot";
    dot.setAttribute("aria-hidden", "true");
    const title = document.createElement("span");
    title.className = "tb-step-title";
    title.textContent = task.title;
    title.title = task.title;
    const meta = document.createElement("span");
    meta.className = "tb-step-meta";
    if (editingTitleId !== task.id) meta.appendChild(buildRenameButton(task.id, task.title, connected, "btn xs ghost tb-step-rename"));
    const pill = document.createElement("span");
    pill.className = "tb-pill";
    pill.dataset.status = li.dataset.status;
    pill.textContent = taskStatusLabel(task);
    meta.appendChild(pill);
    li.append(dot, title, meta);
    if (editingTitleId === task.id) li.appendChild(buildRenameForm(task.id, connected));
    if (isBlocked(task)) li.appendChild(blockedReasonLine(task));
    const note = lastMessageLine(task, "tb-step-note");
    if (note) li.appendChild(note);
    if (isBlocked(task)) {
      const actions = document.createElement("div");
      actions.className = "tb-task-actions";
      actions.appendChild(unblockToggle(task, connected));
      li.appendChild(actions);
      if (openUnblockId === task.id) li.appendChild(unblockForm(task, session, connected));
    }
    return li;
  }

  /** Before the agent keeps a cuddy plan: its session's own to-do list, read only, where the plan goes. */
  function buildSessionTodos(todos: readonly TranscriptTodo[]): HTMLDetailsElement {
    const fold = document.createElement("details");
    fold.className = "tb-plan tb-session-todos";
    fold.dataset.taskSection = "session-todos";
    fold.open = true;
    const summary = document.createElement("summary");
    summary.className = "tb-plan-head";
    summary.textContent = sessionTodosLabel(todos);
    summary.title = "The session's own to-do list, read from its transcript: read only, not cuddy tasks";
    const ro = document.createElement("span");
    ro.className = "tb-readonly";
    ro.textContent = "read only";
    summary.appendChild(ro);
    const list = document.createElement("ol");
    list.className = "tb-steps";
    for (const todo of todos) {
      const li = document.createElement("li");
      li.className = "tb-step tb-todo";
      li.dataset.todoStatus = todo.status;
      li.dataset.status = todo.status === "completed" ? "done" : todo.status === "in_progress" ? "doing" : "todo";
      const dot = document.createElement("span");
      dot.className = "tb-dot";
      dot.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.className = "tb-step-title";
      text.textContent = todo.content;
      text.title = todo.content;
      li.append(dot, text);
      list.appendChild(li);
    }
    fold.append(summary, list);
    return fold;
  }

  /**
   * A ticket's Tasks tab: his pins (the thread cards, with their shots,
   * status, Resolve/Reopen and Reply) and his plain tasks first, with
   * "+ Add task"; then the agent's plan in a fold, open while a step is
   * being done or is stuck unless he folded it himself — or, before it keeps
   * one, its session's own to-dos.
   */
  function renderTicketTaskBoard(
    board: TicketTaskBoard,
    ticketSlug: string,
    session: ChromeSessionSummary | null,
    connected: boolean,
    isBackingDraft: boolean,
    buildPin: (t: AnnotationThread) => HTMLElement,
  ): void {
    const mine = document.createElement("section");
    mine.className = "tb-section";
    mine.dataset.taskSection = "human";
    const head = document.createElement("h3");
    head.className = "tb-head";
    head.textContent = "Tasks";
    mine.appendChild(head);
    for (const pin of board.pins) mine.appendChild(buildPin(pin));
    for (const task of board.humanTasks) mine.appendChild(buildHumanTaskRow(task, session, connected));
    if (board.pins.length === 0 && board.humanTasks.length === 0) {
      const empty = document.createElement("p");
      empty.className = "tb-empty";
      empty.textContent = isBackingDraft
        ? statusFilter === "resolved"
          ? "No completed tasks yet."
          : "No tasks yet — add one below, or click Annotate to send page feedback to the agent."
        : statusFilter === "resolved"
          ? `Nothing on ${ticketSlug} is done yet.`
          : `No tasks yet on ${ticketSlug} — add one below, or click Annotate to send page feedback to the agent.`;
      mine.appendChild(empty);
    }
    const add = document.createElement("form");
    add.className = "tb-form tb-add";
    const addBtn = document.createElement("button");
    const input = taskInput("add", "+ Add task", (v) => (addBtn.disabled = addTaskPending || !v.trim()));
    input.setAttribute("aria-label", isBackingDraft ? "Add a task" : `Add a task to ${ticketSlug}`);
    addBtn.type = "submit";
    addBtn.className = "btn sm";
    addBtn.textContent = addTaskPending ? "Adding…" : "Add";
    addBtn.disabled = addTaskPending || !(drafts.get("add") ?? "").trim();
    add.append(input, addBtn);
    add.addEventListener("submit", (e) => {
      e.preventDefault();
      void addTask(ticketSlug);
    });
    mine.appendChild(add);
    els.list.appendChild(mine);

    if (board.agentPlan.length === 0) {
      const todos = session?.transcriptTodos ?? [];
      if (todos.length > 0) els.list.appendChild(buildSessionTodos(todos));
      return;
    }
    const plan = document.createElement("details");
    plan.className = "tb-plan";
    plan.dataset.taskSection = "agent";
    const open = agentPlanFold?.ticketSlug === ticketSlug ? agentPlanFold.open : board.agentPlanOpen;
    plan.open = open;
    // Setting `open` queues a toggle event of its own: only a change from what was drawn is his.
    plan.addEventListener("toggle", () => {
      if (plan.open !== open) agentPlanFold = { ticketSlug, open: plan.open };
    });
    const summary = document.createElement("summary");
    summary.className = "tb-plan-head";
    summary.textContent = agentPlanLabel(board.agentDone, board.agentPlan.length);
    const steps = document.createElement("ol");
    steps.className = "tb-steps";
    for (const task of board.agentPlan) steps.appendChild(buildAgentStepRow(task, session, connected));
    plan.append(summary, steps);
    els.list.appendChild(plan);
  }

  // ── The whole tab ──

  function render(): void {
    const state = deps.state();
    if (!state) return;
    const isConnected = state.connection === "connected";
    if (isConnected && !lastConnected) connectEpoch++;
    lastConnected = isConnected;
    if (!isConnected) pendingReply = null;
    const allThreads = state.threads ?? [];
    const allTickets = state.tickets ?? [];
    const ticketBySlug = new Map(allTickets.filter((tk) => tk.slug).map((tk) => [tk.slug, tk]));
    const pageUrl = activePageUrl(state);
    const activeKey = pageUrl ? normalizePageKey(pageUrl) : "";
    const activeOrigin = threadOrigin(pageUrl);
    const appLabel = formatTabHost(pageUrl);
    const effectiveScope: ThreadScopeFilter = !activeKey ? "all" : scopeFilter;
    const chosen = deps.selectedSession();

    // On a ticket's workspace tab — or on a tab of no workspace with a session on a ticket picked — the list is
    // that ticket's (pins, tasks, agent plan); moving to another workspace or session starts it scoped again.
    const activeWorkspace = state.activeWorkspace ?? null;
    const scope = tasksScopeOf(activeWorkspace, chosen);
    const scopeChanged = (scope?.key ?? null) !== scopedKey;
    if (scopeChanged) {
      scopedKey = scope?.key ?? null;
      showAllTickets = false;
    }
    const scopeTicket = scope && !showAllTickets ? scope.ticketSlug : null;
    const allTasks = state.tasks ?? [];
    // A pin is a task (its thread shares its id): its block is the task's.
    const taskById = new Map(allTasks.map((task) => [task.id, task]));
    const blockedPinTask = (t: AnnotationThread): ChromeTaskSummary | null => {
      const task = taskById.get(t.id);
      return task && isBlocked(task) ? task : null;
    };
    const board = scopeTicket ? ticketTaskBoard(scopeTicket, allThreads, allTasks, statusFilter) : null;
    const nowSession = scopeTicket ? nowSessionFor(scopeTicket, state.sessions, chosen, scope?.via === "workspace" ? (activeWorkspace?.sessionId ?? null) : null) : null;
    const scopeTicketSummary = scopeTicket ? (ticketBySlug.get(scopeTicket) ?? null) : null;
    const onWorkspaceUrl = scope?.via === "workspace";
    const isBackingDraft = isBackingDraftTicket(scopeTicketSummary, chosen, onWorkspaceUrl);
    const featureSession = nowSession ?? (chosen && chosen.ticketSlug === scopeTicket ? chosen : null);
    const tasksFeatureOn = featureSession?.features ? featureSession.features.tasks : true;
    const loopFeatureOn = featureSession?.features ? featureSession.features.loop : !isBackingDraft;
    const showLoop = Boolean(scopeTicket && loopFeatureOn);
    const hideTasksForFeature = Boolean(scopeTicket && !tasksFeatureOn && !onWorkspaceUrl);
    renderBar(state, scopeTicketSummary, isBackingDraft);
    renderNowStrip();

    const statusGroup = els.statusGroup ?? els.statusBtns[0]?.closest<HTMLElement>(".seg-group") ?? null;
    if (statusGroup) {
      statusGroup.hidden = hideTasksForFeature;
    } else {
      for (const btn of els.statusBtns) btn.hidden = hideTasksForFeature;
    }
    const toolbar =
      statusGroup?.closest<HTMLElement>(".threads-toolbar") ??
      els.scopeGroup.closest<HTMLElement>(".threads-toolbar") ??
      null;
    if (toolbar) toolbar.hidden = hideTasksForFeature;
    els.scopeGroup.hidden = hideTasksForFeature || !activeKey || board !== null;
    els.viewGroup.hidden = hideTasksForFeature || board !== null;
    for (const btn of els.statusBtns) btn.setAttribute("aria-selected", String(btn.dataset.threadStatus === statusFilter));
    for (const btn of els.scopeBtns) {
      const s = btn.dataset.threadScope;
      btn.setAttribute("aria-selected", String(s === effectiveScope));
      if (s === "page") btn.title = activeKey ? `Threads on ${activeKey}` : "Threads on this page";
      else if (s === "app") btn.title = activeOrigin ? `Threads across ${appLabel}` : "Threads across this app";
    }
    for (const btn of els.viewBtns) btn.setAttribute("aria-selected", String(btn.dataset.threadView === viewMode));

    if (scopeTicket) {
      // His pins and tasks on the ticket, open and done; the agent's plan keeps its own tally.
      const mine = (b: TicketTaskBoard) => String(b.pins.length + b.humanTasks.length);
      els.activeCount.textContent = mine(ticketTaskBoard(scopeTicket, allThreads, allTasks, "active"));
      els.resolvedCount.textContent = mine(ticketTaskBoard(scopeTicket, allThreads, allTasks, "resolved"));
    } else {
      const scoped = filterThreadsByScope(allThreads, effectiveScope, pageUrl);
      els.activeCount.textContent = String(scoped.filter((t) => t.status !== "resolved").length);
      els.resolvedCount.textContent = String(scoped.filter((t) => t.status === "resolved").length);
    }

    const pagePinMap = pageUrl ? pageThreadIndexMap([...allThreads, ...pendingAnnotationPins(state.annotations)], pageUrl) : new Map<string, number>();
    const pinStates: Readonly<Record<string, PinPresence>> = state.activePinStates ?? {};
    const visible = board ? board.pins : filterThreadsForPanel(allThreads, { statusFilter, scopeFilter: effectiveScope, activePageUrl: pageUrl });

    // Drop any non-busy inline rename form whose target disappeared (deleted remotely, moved out of filter, or scope changed).
    if (editingTitleId && !editingTitleBusy) {
      const stillVisible =
        !scopeChanged &&
        !hideTasksForFeature &&
        (visible.some((t) => t.id === editingTitleId && expandedThreadId === t.id) ||
          Boolean(board && (board.humanTasks.some((t) => t.id === editingTitleId) || board.agentPlan.some((t) => t.id === editingTitleId))));
      if (!stillVisible) resetRenameState();
    }

    // If tasks are hidden for this session, or the previously selected thread was resolved, deleted, or filtered out, clear the page highlight.
    if (hideTasksForFeature) setPageThreadHover(null);
    syncPageThreadSelection(!hideTasksForFeature && expandedThreadId && visible.some((t) => t.id === expandedThreadId) ? expandedThreadId : null);

    const statusMatches = (t: AnnotationThread) => (statusFilter === "resolved" ? t.status === "resolved" : t.status !== "resolved");
    const statusFilteredAll = allThreads.filter(statusMatches);
    const inPageIds = new Set(filterThreadsByScope(statusFilteredAll, "page", pageUrl).map((t) => t.id));
    const inAppList = activeOrigin ? filterThreadsByScope(statusFilteredAll, "app", pageUrl) : [];
    const otherInAppCount = activeKey && activeOrigin ? inAppList.filter((t) => !inPageIds.has(t.id)).length : 0;

    const loop = scopeTicket ? (state.loops?.[scopeTicket] ?? null) : null;
    // Feedback sent to the agent that it hasn't triaged yet: open work, shown above tasks.
    const pendingTriage = statusFilter === "active" ? pendingTriageFor(state.annotations ?? [], { ticketSlug: scopeTicket, sessionKey: chosen?.key ?? null }) : [];
    if (overrideOpenIds.size > 0) {
      const livePending = new Set((state.annotations ?? []).filter((a) => a.triageState === "pending").map((a) => a.id));
      for (const id of overrideOpenIds) {
        if (!livePending.has(id)) overrideOpenIds.delete(id);
      }
    }
    // Each may go onto an open task of its own ticket, or, on none, of the ticket shown.
    const attachTo = new Map(
      pendingTriage.map((a) => {
        const slug = a.ticketSlug ?? scopeTicket;
        return [a.id, slug ? attachableTasks(allTasks, slug) : []] as const;
      }),
    );
    const renderKey = JSON.stringify({
      conn: state.connection,
      host: state.settings.host,
      port: state.settings.port,
      statusFilter,
      effectiveScope,
      viewMode,
      activeKey,
      activeOrigin,
      otherInAppCount,
      expandedThreadId,
      pendingReply,
      deliveringQueued,
      blockedKeys: state.sessions.filter((s) => s.status === "blocked").map((s) => s.key),
      chosenKey: chosen?.key ?? null,
      chosenCtrl: chosen?.controllable ?? false,
      sessionsReplySig: state.sessions.map((s) => `${s.key}:${s.controllable ? 1 : 0}:${s.kind ?? "agent"}`).join(","),
      ticketsSig: allTickets.map((tk) => `${tk.slug}:${tk.status}:${tk.project}:${tk.draft ? 1 : 0}:${tk.title}`).join("|"),
      scope,
      isBackingDraft,
      tasksFeatureOn,
      loopFeatureOn,
      hideTasksForFeature,
      showAllTickets,
      board: board && {
        tasks: [...board.humanTasks, ...board.agentPlan].map((t) => [t.id, t.status, t.blockedReason ?? "", t.sessionId ?? "", t.title, t.updatedAt, t.messages.length]),
        planOpen: board.agentPlanOpen,
      },
      nowSession: nowSession && [nowSession.key, nowSession.transcriptTodos ?? null],
      addTaskPending,
      // Every field a pending annotation's row draws, and his picks and drafts on them, so a triage (his, or its agent's) redraws at once.
      pendingTriage: pendingTriage.map((a) => [a.id, a.deliveryState, a.updatedAt, a.comment, a.attachments.length]),
      attachTo: [...attachTo].map(([id, list]) => [id, list.map((t) => [t.id, t.title, t.source])]),
      annotationsTriaging: [...annotationsTriaging],
      annotationAttachPicks: [...annotationAttachPicks],
      annotationDismissOpen,
      highlightedAnnotationId,
      // The whole loop, so any push that changes it redraws its strip; the elapsed time's ticks are the strip's own clock's.
      loop,
      highlightedTaskId,
      tasksChanging: [...tasksChanging],
      openTaskReplyId,
      openUnblockId,
      editingTitleId,
      editingTitleBusy,
      editingTitleError,
      images: [...images.keys()],
      imageReads: [...imageReads.keys()],
      agentPlanFold,
      focusPending: pendingFocusReplyThreadId,
      items: visible.map((t) => [
        t.id,
        t.title ?? "",
        t.kind,
        pagePinMap.get(t.id) ?? 0,
        pinStates[t.id] ?? "",
        t.status,
        t.ticketSlug ?? "",
        t.deliveryState ?? "",
        t.updatedAt,
        t.messages.length,
        t.messages[0]?.body ?? "",
        t.messages[t.messages.length - 1]?.id ?? "",
        t.messages[t.messages.length - 1]?.authorLabel ?? "",
        blockedPinTask(t)?.blockedReason ?? "",
        blockedPinTask(t)?.sessionId ?? "",
      ]),
    });
    if (renderKey === lastRenderKey) return handFocusToAddTask(scopeTicket);
    lastRenderKey = renderKey;

    renderBanner(scope, scopeTicket, scopeTicketSummary, isBackingDraft);
    loopStrip.update(showLoop && scopeTicket ? { ticketSlug: scopeTicket, loop, tasks: allTasks.filter((t) => t.ticketSlug === scopeTicket) } : null);

    if (hideTasksForFeature) {
      els.list.replaceChildren();
      els.empty.replaceChildren();
      const note = document.createElement("span");
      note.dataset.tasksFeatureOff = "true";
      note.textContent = "Tasks & Pins are off for this session — enable them in Harness configuration.";
      els.empty.appendChild(note);
      els.empty.hidden = false;
      return;
    }

    // Preserve active typing focus & caret when a live update arrives mid-composition.
    const activeEl = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
    const focusedReplyId = activeEl?.dataset?.threadReplyId ?? null;
    const focusedTaskInput = activeEl?.dataset?.taskInput ?? null;
    const focusedRenameId = activeEl?.dataset?.taskRenameInput ?? null;
    const focusedOverrideToggle = (activeEl as HTMLElement | null)?.dataset?.triageOverrideToggle ?? null;
    const focusedSelStart = focusedReplyId || focusedTaskInput || focusedRenameId ? (activeEl?.selectionStart ?? null) : null;
    const focusedSelEnd = focusedReplyId || focusedTaskInput || focusedRenameId ? (activeEl?.selectionEnd ?? null) : null;

    const at = now();
    const rows: ListSnapshot = {
      view: JSON.stringify([state.connection, state.settings.host, state.settings.port, statusFilter, effectiveScope, viewMode, activeKey, scopeTicket]),
      ids: visible.map((t) => t.id),
    };
    const motion = diffListRows(lastThreadRows, rows, enteringThreads, at);
    lastThreadRows = rows;
    enteringThreads = motion.entering;
    const leavingRows = captureLeavingThreadRows(motion.leaving);

    els.list.replaceChildren();
    const pendingSection = buildPendingTriage(pendingTriage, (a) => attachTo.get(a.id) ?? [], {
      hub: deps.shots.hub(),
      shots: deps.shots.cache,
      openShot: deps.shots.open,
      busy: annotationsTriaging,
      highlighted: highlightedAnnotationId,
      attachPicks: annotationAttachPicks,
      onPick: (annotationId, taskId) => {
        if (taskId) {
          annotationAttachPicks.set(annotationId, taskId);
          overrideOpenIds.add(annotationId);
        } else {
          annotationAttachPicks.delete(annotationId);
        }
        redraw();
      },
      dismissOpen: annotationDismissOpen,
      dismissDraft: annotationDismissDraft,
      onDismissOpen: (annotationId) => {
        annotationDismissOpen = annotationId;
        annotationDismissDraft = "";
        if (annotationId) overrideOpenIds.add(annotationId);
        redraw();
      },
      onDismissDraft: (text) => {
        annotationDismissDraft = text;
      },
      overrideOpenIds,
      onOverrideToggle: (annotationId, open) => {
        if (open) {
          overrideOpenIds.add(annotationId);
        } else {
          overrideOpenIds.delete(annotationId);
          let needsRedraw = false;
          if (annotationDismissOpen === annotationId) {
            annotationDismissOpen = null;
            annotationDismissDraft = "";
            needsRedraw = true;
          }
          if (annotationAttachPicks.delete(annotationId)) needsRedraw = true;
          if (needsRedraw) redraw();
        }
      },
      blockedSessions: new Set(state.sessions.filter((s) => s.status === "blocked").map((s) => s.key)),
      triage: (a, action, extra) =>
        void triagePendingAnnotation(a, action, {
          ...extra,
          ...(action === "create_task" && a.ticketSlug === null && scopeTicket ? { ticketSlug: scopeTicket } : {}),
        }),
      locateInPanel: deps.locateInPanel,
    });
    if (pendingSection) els.list.appendChild(pendingSection);
    if (!board && visible.length === 0 && !pendingSection) {
      els.empty.replaceChildren();
      const msg = document.createElement("span");
      const addScopeSwitch = (label: string, target: ThreadScope) =>
        els.empty.appendChild(
          button("link-btn", label, () => {
            scopeFilter = target;
            if (editingTitleId && !editingTitleBusy) resetRenameState();
            redraw();
          }),
        );
      if (effectiveScope === "page" && activeKey) {
        if (otherInAppCount > 0) {
          msg.textContent = `No ${statusFilter} threads on this page (${otherInAppCount} on other pages in this app).`;
          els.empty.appendChild(msg);
          addScopeSwitch("Show this app", "app");
        } else {
          msg.textContent = statusFilter === "resolved" ? "No resolved threads on this page." : "No active threads on this page — click Annotate to leave a comment.";
          els.empty.appendChild(msg);
        }
      } else if (effectiveScope === "app" && activeOrigin) {
        msg.textContent = statusFilter === "resolved" ? `No resolved threads in ${appLabel} yet.` : `No active threads in ${appLabel} yet — click Annotate to leave a comment.`;
        els.empty.appendChild(msg);
      } else {
        msg.textContent = statusFilter === "resolved" ? "No resolved annotation threads yet." : "No active annotation threads — click Annotate on any local page to start one.";
        els.empty.appendChild(msg);
      }
      els.empty.hidden = false;
      return;
    }

    els.empty.hidden = true;
    const focusState: { input: HTMLTextAreaElement | null; card: HTMLElement | null } = { input: null, card: null };
    const sessions = state.sessions;

    const buildThreadCard = (t: AnnotationThread, opts: { showTicketPill: boolean }): HTMLDivElement => {
      const isExpanded = expandedThreadId === t.id;
      const isNote = t.kind === "note";
      const pinNum = !isNote && t.status !== "resolved" ? pagePinMap.get(t.id) : undefined;
      const isOnActivePage = Boolean(!isNote && activeKey && t.pageKey === activeKey);
      const isCrossPage = Boolean(t.pageUrl && (!activeKey || t.pageKey !== activeKey));
      // Its element, as the page reported it: missing means not on this view (a closed drawer, another query).
      const missing = isOnActivePage && t.status !== "resolved" && pinStates[t.id] === "missing";
      const blocked = blockedPinTask(t);
      // On the Side Panel itself: no tab can open its page, so its card says what it is on and locates it in the panel.
      const panelPage = parsePanelAnnotationPage(t.pageUrl);

      const item = document.createElement("div");
      item.className = "thread-item";
      item.classList.toggle("tb-highlight", t.id === highlightedTaskId);
      item.dataset.threadId = t.id;
      item.dataset.kind = t.kind;
      item.dataset.status = t.status;
      item.dataset.selected = String(isExpanded);
      if (missing) item.dataset.pinMissing = "true";
      if (blocked) item.dataset.blocked = "true";
      if (pinNum !== undefined) item.dataset.pinIndex = String(pinNum);
      const enteredAt = motion.entering.get(t.id);
      if (enteredAt !== undefined) {
        item.dataset.entering = "true";
        // Negative once a redraw lands mid-slide: the animation resumes where it was instead of replaying.
        item.style.setProperty("--enter-offset", `${enteredAt - at}ms`);
      }
      if (isOnActivePage && t.status !== "resolved" && !missing) {
        item.addEventListener("mouseenter", () => setPageThreadHover(t.id));
        item.addEventListener("mouseleave", () => {
          if (lastSentHoveredThreadId === t.id) setPageThreadHover(null);
        });
      }

      const summary = document.createElement("div");
      summary.className = "thread-summary";
      summary.setAttribute("role", "button");
      summary.tabIndex = 0;
      summary.setAttribute("aria-expanded", String(isExpanded));
      const topRow = document.createElement("div");
      topRow.className = "thread-summary-top";
      if (isNote) {
        const noteBadge = document.createElement("span");
        noteBadge.className = "thread-note-badge";
        noteBadge.dataset.status = t.status;
        noteBadge.textContent = "NOTE";
        noteBadge.title = "Tool-created note thread";
        topRow.appendChild(noteBadge);
      } else if (pinNum !== undefined) {
        const pinBadge = document.createElement("span");
        pinBadge.className = "thread-pin-badge";
        pinBadge.dataset.status = t.status;
        pinBadge.dataset.pinIndex = String(pinNum);
        pinBadge.title = `On-page pin #${pinNum}`;
        const pinDot = document.createElement("span");
        pinDot.className = "thread-pin-dot";
        const pinText = document.createElement("span");
        pinText.textContent = `#${pinNum}`;
        pinBadge.append(pinDot, pinText);
        topRow.appendChild(pinBadge);
      }
      const pill = document.createElement("span");
      pill.className = "thread-pill";
      pill.dataset.status = t.status;
      pill.textContent = threadStatusLabel(t.status);
      topRow.appendChild(pill);
      if (missing) {
        const off = document.createElement("span");
        off.className = "thread-missing-badge";
        off.dataset.pinMissing = t.id;
        off.textContent = "Not on this view";
        off.title = "Its element isn't on the page as it is now — a closed drawer or dialog, another tab of the page, or it changed. Its pin is hidden until it's back.";
        topRow.appendChild(off);
      }
      if (isQueuedThread(t)) {
        const queuedPill = document.createElement("span");
        queuedPill.className = "thread-queued-pill";
        queuedPill.textContent = "Queued";
        queuedPill.title = "Saved, not sent: its session was waiting on a prompt";
        const waiting = queuedSendBlocked(t, sessions);
        topRow.append(
          queuedPill,
          button("btn xs thread-send-now", deliveringQueued ? "Sending…" : waiting ? "Send anyway" : "Send now", () => void deliverQueued([t.id], [], waiting ? { force: true } : undefined), {
            disabled: !isConnected || deliveringQueued,
            title: waiting ? "Session reports waiting on a prompt — click to send to the terminal anyway." : "Send this queued comment to its session now",
            data: { threadSendNow: t.id },
          }),
        );
      }
      if (opts.showTicketPill && t.ticketSlug) {
        const liveTicket = ticketBySlug.get(t.ticketSlug) ?? null;
        const ticketLink = document.createElement("a");
        ticketLink.className = "ticket-pill";
        ticketLink.href = deps.ticketUrl(t.ticketSlug);
        ticketLink.target = "_blank";
        ticketLink.rel = "noopener noreferrer";
        if (liveTicket) {
          ticketLink.dataset.ticketStatus = liveTicket.status;
          const statusLabel = formatTicketStatusLabel(liveTicket.status);
          const slugSpan = document.createElement("span");
          slugSpan.textContent = t.ticketSlug;
          const sepSpan = document.createElement("span");
          sepSpan.className = "ticket-pill-sep";
          sepSpan.textContent = "·";
          const statusSpan = document.createElement("span");
          statusSpan.className = "ticket-pill-status";
          statusSpan.textContent = statusLabel.toLowerCase();
          ticketLink.append(slugSpan, sepSpan, statusSpan);
          ticketLink.title = `${t.ticketSlug} · ${liveTicket.title} (${statusLabel})`;
        } else {
          ticketLink.textContent = t.ticketSlug;
          ticketLink.title = `Open ticket ${t.ticketSlug} in cuddy`;
        }
        ticketLink.addEventListener("click", (e) => e.stopPropagation());
        topRow.appendChild(ticketLink);
      }
      const when = document.createElement("span");
      when.className = "thread-time";
      when.textContent = formatRelativeTime(t.updatedAt);
      topRow.appendChild(when);
      summary.appendChild(topRow);

      // Lead every card with its task title (LLM-authored or dev-renamed), falling back to the opening comment.
      const headline = document.createElement("div");
      headline.className = "thread-headline";
      const headlineText = threadHeadline(t);
      headline.textContent = headlineText;
      headline.title = headlineText;
      summary.appendChild(headline);
      if (isExpanded && editingTitleId === t.id) summary.appendChild(buildRenameForm(t.id, isConnected));

      // Secondary metadata row: the selector (pins only), the path (off-page, wider scope, or a note), where it goes, its count.
      const subRow = document.createElement("div");
      subRow.className = "thread-subrow";
      if (!isNote) {
        const selectorMeta = document.createElement("span");
        selectorMeta.className = "thread-selector-meta";
        const targetLabel = threadTargetLabel(t);
        selectorMeta.textContent = targetLabel;
        selectorMeta.title = `${targetLabel} (${t.id})`;
        subRow.appendChild(selectorMeta);
      }
      if (isNote || effectiveScope !== "page" || isCrossPage) {
        const hasUrl = Boolean(t.pageKey || t.pageUrl);
        const pathSpan = document.createElement("span");
        pathSpan.className = "thread-path";
        pathSpan.textContent = isNote && !hasUrl ? "Global" : threadPagePath(t, effectiveScope === "all");
        pathSpan.title = isNote && !hasUrl ? "Visible across all apps" : t.pageKey || t.pageUrl;
        subRow.appendChild(pathSpan);
      }
      const rightMeta = document.createElement("span");
      rightMeta.className = "thread-subrow-right";
      const stopping = (msg: PanelToBgMessage) => (e: MouseEvent) => {
        e.stopPropagation();
        client.post(msg);
      };
      // A Side Panel thread's page is no tab's: its Locate in panel is on its target card below.
      if (isCrossPage && !panelPage) {
        rightMeta.appendChild(button("thread-open-page-btn", "Open page →", stopping({ type: "THREAD_OPEN_PAGE", url: t.pageUrl }), { title: `Navigate active tab to ${t.pageUrl}` }));
      } else if (missing) {
        // Its pin is not on the page as it is now: no ring to draw, so Locate gives way to the view it was pinned on.
        rightMeta.appendChild(
          button("thread-open-page-btn", "Open captured view", stopping({ type: "THREAD_OPEN_PAGE", url: t.pageUrl }), { title: `Open ${t.pageUrl} as it was when pinned`, data: { pinOpenCaptured: t.id } }),
        );
      } else if (isOnActivePage && t.status !== "resolved") {
        rightMeta.appendChild(button("thread-open-page-btn", "Locate", stopping({ type: "THREAD_HIGHLIGHT_PAGE", threadId: t.id }), { title: "Scroll the page to its pin", data: { pinLocate: t.id } }));
      }
      const countSpan = document.createElement("span");
      countSpan.textContent = `${t.messages.length} msg${t.messages.length === 1 ? "" : "s"}`;
      rightMeta.appendChild(countSpan);
      subRow.appendChild(rightMeta);
      summary.appendChild(subRow);
      if (panelPage) {
        const { selector } = t;
        summary.appendChild(
          buildPanelTargetCard(document, panelPage, t, () => {
            if (selector) deps.locateInPanel(panelPage, selector);
          }),
        );
      }

      if (!isExpanded && t.messages.length > 1) {
        const latest = t.messages[t.messages.length - 1];
        if (latest) {
          const preview = document.createElement("div");
          preview.className = "thread-preview";
          const who = latest.author === "agent" ? "Agent" : formatThreadMessageAuthor(latest);
          preview.textContent = `${who}: ${stripMarkdownInline(latest.body)}`;
          summary.appendChild(preview);
        }
      }

      const toggleExpand = () => {
        const next = expandedThreadId === t.id ? null : t.id;
        expandedThreadId = next;
        if (editingTitleId && !editingTitleBusy && editingTitleId !== next && (editingTitleId === t.id || allThreads.some((th) => th.id === editingTitleId))) {
          resetRenameState();
        }
        redraw();
        syncPageThreadSelection(next);
      };
      summary.addEventListener("click", (e) => {
        if ((e.target as HTMLElement | null)?.closest("a, button, input, form")) return;
        toggleExpand();
      });
      summary.addEventListener("keydown", (e) => {
        if ((e.target as HTMLElement | null)?.closest("a, button, input, form")) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleExpand();
        }
      });
      item.appendChild(summary);
      if (blocked) item.appendChild(blockedPinSection(blocked, nowSession, isConnected));

      if (isExpanded) {
        const detail = document.createElement("div");
        detail.className = "thread-detail";

        const timeline = document.createElement("div");
        timeline.className = "thread-timeline";
        const hub = deps.shots.hub();
        for (const m of t.messages) {
          const msgEl = document.createElement("div");
          msgEl.className = "thread-msg";
          msgEl.dataset.author = m.author;
          const mHead = document.createElement("div");
          mHead.className = "thread-msg-head";
          const authorEl = document.createElement("span");
          authorEl.className = "thread-msg-author";
          authorEl.textContent = formatThreadMessageAuthor(m);
          const timeEl = document.createElement("span");
          timeEl.className = "thread-msg-time";
          timeEl.textContent = formatRelativeTime(m.createdAt);
          mHead.append(authorEl, timeEl);
          const bodyEl = document.createElement("div");
          bodyEl.className = "thread-msg-body md-body";
          bodyEl.append(...renderThreadMarkdown(document, m.body, (link) => deps.openFile(link, t.sessionId)));
          msgEl.append(mHead, bodyEl);
          const shots = hub ? renderShotStrip(m, deps.shots.cache, hub, deps.shots.open) : null;
          if (shots) msgEl.appendChild(shots);
          timeline.appendChild(msgEl);
        }
        detail.appendChild(timeline);

        // The reply composer: background → `thread.reply` → the single send helper, his explicit Send.
        const key = `thread:${t.id}`;
        const replyBox = document.createElement("div");
        replyBox.className = "thread-reply-box";
        const replyInput = document.createElement("textarea");
        replyInput.className = "thread-reply-input";
        replyInput.dataset.threadReplyId = t.id;
        replyInput.placeholder = t.status === "resolved" ? "Write a follow-up to reopen and notify the agent…" : "Reply to this thread…";
        replyInput.value = drafts.get(key) ?? "";
        const replyBar = document.createElement("div");
        replyBar.className = "thread-reply-bar";
        const replyTarget = document.createElement("span");
        replyTarget.className = "thread-reply-target";
        const targetSess = resolveReplySession(t);
        const isSendingThis = pendingReply?.threadId === t.id;
        if (!isConnected) replyTarget.textContent = "Offline — reconnect to reply";
        else if (targetSess) {
          replyTarget.textContent = `→ ${shortSessionLabel(targetSess)}`;
          replyTarget.title = `Send reply strictly to ${shortSessionLabel(targetSess)}`;
        } else replyTarget.textContent = "Select a Herdr session above";
        const sendReplyBtn = button("btn sm", isSendingThis ? "Sending…" : "Send reply ⌘↵", () => sendThreadReply(t, replyInput), { data: { threadReplySend: t.id } });
        const { attach, chip, reading } = attachControls(key, replyInput, isSendingThis);
        const updateReplyBtnState = () => {
          sendReplyBtn.disabled = !isConnected || !targetSess || pendingReply !== null || reading || replyInput.value.trim().length === 0;
        };
        updateReplyBtnState();
        replyInput.addEventListener("input", () => {
          drafts.set(key, replyInput.value);
          updateReplyBtnState();
        });
        replyInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            sendThreadReply(t, replyInput);
          }
        });
        replyBar.append(attach, replyTarget, sendReplyBtn);
        replyBox.append(replyInput, ...(chip ? [chip] : []), replyBar);
        detail.appendChild(replyBox);

        const actions = document.createElement("div");
        actions.className = "thread-actions";
        const leftActions = document.createElement("div");
        leftActions.className = "thread-actions-left";
        leftActions.appendChild(
          t.status === "resolved"
            ? button("btn ghost sm", "Reopen", () => client.post({ type: "THREAD_REOPEN", requestId: `reopen-${Date.now()}`, threadId: t.id }), { disabled: !isConnected })
            : button("btn sm resolve-btn", "✓ Resolve", () => client.post({ type: "THREAD_RESOLVE", requestId: `resolve-${Date.now()}`, threadId: t.id }), { disabled: !isConnected }),
        );
        if (editingTitleId !== t.id) leftActions.appendChild(buildRenameButton(t.id, headlineText, isConnected));
        const idTag = document.createElement("span");
        idTag.className = "thread-time";
        idTag.textContent = t.id;
        leftActions.appendChild(idTag);
        actions.append(
          leftActions,
          button("btn sm danger-ghost", "Delete", () => client.post({ type: "THREAD_DELETE", requestId: `del-${Date.now()}`, threadId: t.id }), {
            disabled: !isConnected || (editingTitleBusy && editingTitleId === t.id),
            data: { threadDelete: t.id },
          }),
        );
        detail.appendChild(actions);
        item.appendChild(detail);

        requestAnimationFrame(() => {
          timeline.scrollTop = timeline.scrollHeight;
        });
        if (pendingFocusReplyThreadId === t.id || focusedReplyId === t.id) {
          focusState.input = replyInput;
          focusState.card = item;
        }
      }
      return item;
    };

    if (board && scopeTicket) {
      renderTicketTaskBoard(board, scopeTicket, nowSession, isConnected, isBackingDraft, (t) => buildThreadCard(t, { showTicketPill: false }));
    } else if (viewMode === "ticket") {
      for (const group of groupThreadsByTicket(visible, allTickets)) {
        const groupEl = document.createElement("div");
        groupEl.className = "ticket-group";
        groupEl.dataset.ticketSlug = group.ticketSlug ?? "";
        groupEl.dataset.unlinked = String(!group.ticketSlug);
        const headEl = document.createElement("div");
        headEl.className = "ticket-group-head";
        const headTop = document.createElement("div");
        headTop.className = "ticket-group-head-top";
        if (group.ticketSlug) {
          const slugLink = document.createElement("a");
          slugLink.className = "ticket-group-slug";
          slugLink.href = deps.ticketUrl(group.ticketSlug);
          slugLink.target = "_blank";
          slugLink.rel = "noopener noreferrer";
          slugLink.textContent = group.ticketSlug;
          slugLink.title = group.ticket ? `Open ${group.ticketSlug} · ${group.ticket.title}` : `Open /t/${group.ticketSlug} in cuddy`;
          headTop.appendChild(slugLink);
          if (group.ticket) {
            const stBadge = document.createElement("span");
            stBadge.className = "ticket-status-badge";
            stBadge.dataset.ticketStatus = group.ticket.status;
            stBadge.textContent = formatTicketStatusLabel(group.ticket.status);
            headTop.appendChild(stBadge);
          }
        } else {
          const unlinkedLabel = document.createElement("span");
          unlinkedLabel.className = "ticket-group-unlinked";
          unlinkedLabel.textContent = "Unlinked";
          headTop.appendChild(unlinkedLabel);
        }
        const isComplete = group.totalCount > 0 && group.readyCount === group.totalCount;
        const progressChip = document.createElement("span");
        progressChip.className = "ticket-progress-chip";
        progressChip.dataset.complete = String(isComplete);
        progressChip.textContent = `${group.readyCount}/${group.totalCount} ready`;
        headTop.appendChild(progressChip);
        headEl.appendChild(headTop);
        if (group.ticket?.title) {
          const titleEl = document.createElement("div");
          titleEl.className = "ticket-group-title";
          titleEl.textContent = group.ticket.title;
          titleEl.title = group.ticket.title;
          headEl.appendChild(titleEl);
        }
        const pct = group.totalCount > 0 ? Math.round((group.readyCount / group.totalCount) * 100) : 0;
        const barEl = document.createElement("div");
        barEl.className = "ticket-progress-bar";
        barEl.setAttribute("role", "progressbar");
        barEl.setAttribute("aria-valuenow", String(group.readyCount));
        barEl.setAttribute("aria-valuemax", String(group.totalCount));
        const fillEl = document.createElement("div");
        fillEl.className = "ticket-progress-fill";
        fillEl.dataset.complete = String(isComplete);
        fillEl.style.width = `${pct}%`;
        barEl.appendChild(fillEl);
        headEl.appendChild(barEl);
        groupEl.appendChild(headEl);
        const bodyEl = document.createElement("div");
        bodyEl.className = "ticket-group-body";
        for (const t of group.threads) bodyEl.appendChild(buildThreadCard(t, { showTicketPill: false }));
        groupEl.appendChild(bodyEl);
        els.list.appendChild(groupEl);
      }
    } else {
      for (const t of visible) els.list.appendChild(buildThreadCard(t, { showTicketPill: true }));
    }
    foldAwayLeavingThreadRows(leavingRows);

    const restoreCaret = (input: HTMLTextAreaElement | HTMLInputElement, preventScroll = false) => {
      if (preventScroll) input.focus({ preventScroll: true });
      else input.focus();
      if (focusedSelStart === null || focusedSelEnd === null) return;
      try {
        input.setSelectionRange(focusedSelStart, focusedSelEnd);
      } catch {
        // Ignore selection restore race.
      }
    };
    if (pendingFocusRenameId) {
      const targetId = pendingFocusRenameId;
      const shouldSelect = pendingFocusRenameSelect;
      pendingFocusRenameId = null;
      pendingFocusRenameSelect = false;
      const input = els.list.querySelector<HTMLInputElement>(`[data-task-rename-input="${CSS.escape(targetId)}"]`);
      if (input) {
        input.focus({ preventScroll: true });
        if (shouldSelect && typeof input.select === "function") input.select();
      }
    } else if (pendingFocusRenameOpenId) {
      const targetId = pendingFocusRenameOpenId;
      pendingFocusRenameOpenId = null;
      const btn = els.list.querySelector<HTMLButtonElement>(`[data-task-rename-open="${CSS.escape(targetId)}"]`);
      if (btn) btn.focus({ preventScroll: true });
    } else if (focusedRenameId) {
      const input = els.list.querySelector<HTMLInputElement>(`[data-task-rename-input="${CSS.escape(focusedRenameId)}"]`);
      if (input) restoreCaret(input, true);
    } else if (focusState.input) {
      const shouldScroll = pendingFocusReplyThreadId !== null;
      pendingFocusReplyThreadId = null;
      const { input, card } = focusState;
      requestAnimationFrame(() => {
        if (shouldScroll && card) card.scrollIntoView({ block: "nearest" });
        restoreCaret(input);
      });
    } else if (focusedTaskInput) {
      const input = els.list.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-task-input="${CSS.escape(focusedTaskInput)}"]`);
      if (input) requestAnimationFrame(() => restoreCaret(input));
    } else if (focusedOverrideToggle) {
      els.list
        .querySelector<HTMLElement>(`[data-triage-override-toggle="${escapeCssAttr(focusedOverrideToggle)}"]`)
        ?.focus({ preventScroll: true });
    }
    handFocusToAddTask(scopeTicket);
  }

  // ── Its own controls ──

  els.list.addEventListener("mouseleave", () => setPageThreadHover(null));
  for (const btn of els.statusBtns) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.threadStatus === "resolved" ? "resolved" : "active";
      if (statusFilter === next) return;
      statusFilter = next;
      if (editingTitleId && !editingTitleBusy) resetRenameState();
      if (next === "resolved") {
        setPageThreadHover(null);
        syncPageThreadSelection(null);
      }
      redraw();
    });
  }
  for (const btn of els.scopeBtns) {
    btn.addEventListener("click", () => {
      const next: ThreadScope = btn.dataset.threadScope === "app" ? "app" : "page";
      if (scopeFilter === next) return;
      scopeFilter = next;
      if (editingTitleId && !editingTitleBusy) resetRenameState();
      redraw();
    });
  }
  for (const btn of els.viewBtns) {
    btn.addEventListener("click", () => {
      const next: ThreadViewMode = btn.dataset.threadView === "ticket" ? "ticket" : "list";
      if (viewMode === next) return;
      viewMode = next;
      deps.onViewModeChange(next);
      redraw();
    });
  }

  return {
    render,
    invalidate: () => {
      lastRenderKey = "";
    },
    setShown(shown) {
      lastRenderKey = "";
      if (shown) return;
      setPageThreadHover(null);
      syncPageThreadSelection(null);
    },
    pageChanged(originChanged) {
      lastRenderKey = "";
      const state = deps.state();
      if (expandedThreadId && state) {
        const pageUrl = activePageUrl(state);
        const effective: ThreadScopeFilter = !pageUrl ? "all" : scopeFilter;
        const stillListed = filterThreadsForPanel(state.threads ?? [], { statusFilter, scopeFilter: effective, activePageUrl: pageUrl }).some((t) => t.id === expandedThreadId);
        if (originChanged || !stillListed) expandedThreadId = null;
      }
      if (editingTitleId && !editingTitleBusy) {
        if (originChanged || (state && state.threads.some((t) => t.id === editingTitleId) && expandedThreadId !== editingTitleId)) {
          resetRenameState();
        }
      }
      setPageThreadHover(null);
      syncPageThreadSelection(expandedThreadId);
    },
    openThread,
    openTask,
    showTicketTasks() {
      if (showAllTickets && editingTitleId && !editingTitleBusy) resetRenameState();
      showAllTickets = false;
      lastRenderKey = "";
      deps.showTab();
    },
    focusNewTicketTask(ticketSlug, taskId) {
      focusAddTaskOn = ticketSlug;
      if (taskId) highlightTask(taskId);
      lastRenderKey = "";
    },
    viewMode: () => viewMode,
    setViewMode(mode) {
      viewMode = mode;
      lastRenderKey = "";
    },
    deliverQueued,
    isDelivering: () => deliveringQueued,
    handleMessage(msg) {
      if (msg.type === "THREAD_REPLY_RESULT") {
        const threadId = pendingReply?.requestId === msg.requestId ? pendingReply.threadId : (msg.thread?.id ?? null);
        if (pendingReply?.requestId === msg.requestId) pendingReply = null;
        if (msg.status === "sent" || msg.status === "queued") {
          if (threadId) {
            drafts.delete(`thread:${threadId}`);
            dropImage(`thread:${threadId}`);
          }
          if (msg.status === "sent") deps.toast("info", "Reply sent to Herdr session.");
          else deps.toast("warn", msg.message ?? QUEUED_HINT);
        } else if (msg.status === "blocked") {
          deps.toast("warn", msg.message ?? "Agent is blocked waiting for input — switch to Terminal tab to respond.");
        } else {
          deps.toast("error", msg.message ?? `Reply failed (${msg.status}).`);
        }
        redraw();
        return true;
      }
      if (msg.type === "THREAD_MUTATION_RESULT") {
        if (!msg.ok) deps.toast("error", msg.error ?? "Thread update failed.");
        else if (msg.deletedId) {
          drafts.delete(`thread:${msg.deletedId}`);
          dropImage(`thread:${msg.deletedId}`);
          if (editingTitleId === msg.deletedId) {
            resetRenameState({ force: true });
          }
          if (expandedThreadId === msg.deletedId) {
            expandedThreadId = null;
            syncPageThreadSelection(null);
          }
          deps.toast("info", "Annotation thread deleted.");
        } else if (msg.thread?.status === "resolved" && expandedThreadId === msg.thread.id) {
          syncPageThreadSelection(null);
        }
        redraw();
        return true;
      }
      return false;
    },
    connectionLost() {
      let changed = false;
      if (pendingReply !== null) {
        pendingReply = null;
        changed = true;
      }
      if (editingTitleBusy) {
        editingTitleGen++;
        editingTitleBusy = false;
        editingTitleError = LOST_WORKER;
        changed = true;
      }
      if (changed) redraw();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearHighlightTimers();
      loopStrip.destroy();
      window.removeEventListener("pointerup", onBarPointerRelease);
      window.removeEventListener("pointercancel", onBarPointerRelease);
      for (const key of [...images.keys(), ...imageReads.keys()]) dropImage(key);
    },
  };
}
