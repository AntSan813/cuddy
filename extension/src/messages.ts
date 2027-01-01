/**
 * Internal message contract between the Chrome extension's background service
 * worker, content script overlay, and Side Panel UI.
 */
import type {
  AnnotationThread,
  BackendActionKind,
  BlockedPromptSnapshot,
  BlockedRespondStatus,
  ChromeAnnotationSummary,
  ChromeAnnotationTriageAction,
  ChromeBinding,
  ChromeDoctorSnapshot,
  ChromeInsightsSnapshot,
  ChromeProjectConfigSummary,
  ChromeProjectSummary,
  ChromeSeaSnapshot,
  ChromeSelectableBackend,
  ChromeSessionSummary,
  ChromeSettingsProject,
  ChromeTab,
  ChromeTaskAction,
  ChromeTaskSummary,
  ChromeTelemetrySettings,
  ChromeTerminalBackendInfo,
  ChromeTicketDetail,
  ChromeTicketList,
  ChromeTicketQuery,
  ChromeTicketSummary,
  ChromeTicketTimelineItem,
  ChromeUserConfigState,
  ChromeWorkspaceEntry,
  ElementRect,
  ElementTarget,
  HarnessFeatures,
  HarnessFeaturesPatch,
  InsightsRangeDays,
  LoopSnapshot,
  ReplyImage,
  UnblockDelivery,
  ViewportInfo,
} from "../../src/core/chrome-protocol";
import type { HarnessId } from "../../src/core/harness-id";
import type { PageErrorDigest } from "../../src/core/chrome-diagnostics";
import type { AgentAccessState } from "./agent-access";
import type { LoopStripAction } from "./loop-strip";
import type { SidePanelMode } from "./sidepanel-mode";

export interface ExtensionSettings {
  host: string;
  port: number;
  token: string;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "auth_error" | "no_token";

/**
 * Whether a pin's element is on its page as the page is now: `visible`
 * (shown, or a scroll away), or `missing` (not there, hidden, clipped away or
 * covered; a region pin on another query of its page). Only a visible pin is
 * drawn; the Tasks tab says "Not on this view" of a missing one.
 */
export type PinPresence = "visible" | "missing";

export interface PinDraft {
  /** One per popover draft, kept across restores and retries: the hub files a repeat of it at most once. */
  draftId: string;
  kind: "element" | "group" | "region";
  url: string;
  title: string;
  viewport: ViewportInfo;
  note: string;
  elements: ElementTarget[];
  regionRect: ElementRect;
}

/** In-progress annotation popover draft persisted per `(tabId, pageKey)` in `chrome.storage.session`. */
export interface SavedAnnotationDraft {
  draftId: string;
  pageKey: string;
  kind: "element" | "group" | "region";
  elements: ElementTarget[];
  regionRect: ElementRect;
  note: string;
  includeScreenshot: boolean;
  updatedAt: number;
}

export interface AnnotationSendResponse {
  ok: boolean;
  /** "queued": saved on its threads while the session waits on a prompt, sent only by his explicit Send once it's answered. */
  status: "sent" | "queued" | "no_session" | "blocked" | "gone" | "error";
  threadIds?: string[];
  /** The pending annotations pins on a workspace's tab were filed as, instead of threads. */
  annotationIds?: string[];
  briefPath?: string | null;
  message?: string;
  screenshotAttached?: boolean;
  screenshotWarning?: string;
}

export interface ExtensionStateSnapshot {
  connection: ConnectionStatus;
  connectionError: string | null;
  settings: ExtensionSettings;
  clientVersion: string;
  clientBuildId: string;
  serverExtensionVersion: string | null;
  serverBuildId: string | null;
  updateAvailable: boolean;
  /** Whether the extension reloads itself once its folder holds a newer build (Settings → Updates; on by default). */
  autoReloadOnUpdate: boolean;
  /** The hub build the last reload was meant to load, while Chrome came back without it; null otherwise. */
  staleReloadFor: string | null;
  activeTab: ChromeTab | null;
  activeTabAllowed: boolean;
  pickerActive: boolean;
  selectedSessionKey: string | null;
  includeScreenshot: boolean;
  sessions: ChromeSessionSummary[];
  projects: ChromeProjectSummary[];
  tabs: ChromeTab[];
  bindings: ChromeBinding[];
  threads: AnnotationThread[];
  tickets: ChromeTicketSummary[];
  /** Every task in cuddy.db (welcome, then `threads.updated` pushes). */
  tasks: ChromeTaskSummary[];
  /** The loops of the tickets with a live workspace, by ticket slug (welcome, then `threads.updated`): the Tasks tab's strip. */
  loops: Record<string, LoopSnapshot>;
  /** Every pending annotation (welcome, then `threads.updated`): the Tasks tab's Pending triage section, and pins on their pages. */
  annotations: ChromeAnnotationSummary[];
  /** The live workspaces a tab's URL resolves to (welcome, then `sea.updated` pushes). */
  workspaces: ChromeWorkspaceEntry[];
  /** The workspace `activeTab` is on, by its URL; null on any other tab. */
  activeWorkspace: ChromeWorkspaceEntry | null;
  /** config.yaml's preview_domains (welcome, then `sea.updated`): their subdomains' tabs are workspace tabs too. */
  previewDomains: string[];
  preferredSessions: Record<string, string>;
  /** Per-tab session bindings (`tabId -> sessionKey`) for ANY Chrome tab (persisted locally in session storage). */
  tabSessions: Record<number, string>;
  /** Server-advertised terminal backend metadata, capabilities, daemon status, and machines. */
  terminalBackend: ChromeTerminalBackendInfo | null;
  /** The Deck's sea for the Sea tab (welcome, then `sea.updated` pushes); null until the hub first sends it. */
  sea: ChromeSeaSnapshot | null;
  /** Current Tier 1 telemetry settings (`config.yaml` telemetry); null until the hub sends them. */
  telemetry?: ChromeTelemetrySettings | null;
  /** Whether a desktop alert fires when an agent starts waiting on him (opt-in, off by default). */
  waitingNotificationsEnabled: boolean;
  /** Whether agents may read and drive the active tab, and why not; null without an active tab. */
  activeTabAgentAccess: AgentAccessState | null;
  /** One panel per tab, or one shared by the whole window (Settings → Side panel). */
  sidePanelMode: SidePanelMode;
  /** Each of the active tab's pins, by its thread's id, as its page last reported finding it; empty until it does. */
  activePinStates: Record<string, PinPresence>;
}

/** One element of the Side Panel itself, annotated with the panel's own inspector (panel-annotator.ts). */
export interface PanelAnnotationDraft {
  /** Which panel view the element sits in: "terminal", "threads", "sea" or "settings". */
  view: string;
  note: string;
  element: ElementTarget;
  viewport: ViewportInfo;
  /** Client-captured full-viewport PNG of the Side Panel DOM (panel-capture.ts), when capture succeeded. */
  panelPngDataUrl?: string | null;
  /** Pixel scale the Side Panel PNG was rendered at (may be capped below `viewport.dpr`, e.g. at 2x). */
  panelPngScale?: number;
  /** Why client-side Side Panel screenshot capture could not attach an image, when capture failed. */
  captureWarning?: string | null;
}

/** Messages sent from background → content script (via chrome.tabs.sendMessage). */
export type BgToContentMessage =
  | {
      type: "PICKER_SET";
      active: boolean;
      pageKey?: string;
      targetSessionLabel?: string | null;
      /** The workspace the tab is on (where its pins are filed); null on any other tab. */
      workspace?: ChromeWorkspaceEntry | null;
      includeScreenshot?: boolean;
      restoreDraft?: SavedAnnotationDraft | null;
    }
  | { type: "PICKER_CONTEXT"; targetSessionLabel: string | null; workspace: ChromeWorkspaceEntry | null; includeScreenshot: boolean }
  | { type: "THREADS_SYNC"; threads: AnnotationThread[]; pageKey?: string }
  /** The annotation's screenshot is taken (or failed): the page may show its pins again. */
  | { type: "ANNOTATION_CAPTURE_DONE" }
  | { type: "THREAD_FOCUS"; threadId: string }
  | { type: "THREAD_SELECTED"; threadId: string | null }
  | { type: "THREAD_HOVER"; threadId: string | null }
  /** Where the thread's target is on screen now (live element, else its saved document position). */
  | { type: "THREAD_RECT"; thread: AnnotationThread }
  | { type: "TAB_HIGHLIGHT"; label: string };

/** Messages sent from content script → background (via chrome.runtime.sendMessage). */
export type ContentToBgMessage =
  | { type: "PICKER_EXITED" }
  /** `pageErrors`: the page's recent console errors and failed requests, when it had any. */
  | { type: "ANNOTATION_SEND"; draft: PinDraft; includeScreenshot: boolean; pageErrors?: PageErrorDigest | null }
  | { type: "DRAFT_SAVE"; draft: SavedAnnotationDraft }
  | { type: "DRAFT_CLEAR"; pageKey?: string }
  | { type: "SHOT_PREF_SET"; includeScreenshot: boolean }
  | { type: "THREADS_REQUEST" }
  | { type: "THREAD_RESOLVE"; threadId: string }
  /** Whether each pin drawn for `pageKey` finds its element now, sent whenever any of that changes. */
  | { type: "PIN_STATES"; pageKey: string; states: Record<string, PinPresence> }
  | { type: "THREAD_OPEN_PANEL"; threadId: string }
  | { type: "OPEN_TICKET"; ticketSlug: string }
  /** His click on a Ticket page's "Open workspace in Chrome" (`a[data-open-workspace-tab]`): its data attributes, as the page wrote them. */
  | { type: "OPEN_WORKSPACE_TAB"; url: string; workspaceSlug: string; ticketSlug: string; sessionId: string };

/**
 * Side Panel requests the hub answers: the background forwards each over the
 * bridge and posts back its `*_RESULT` with the same `requestId` (or a failure
 * on timeout or a closed socket).
 */
export type PanelHubRequest =
  /** A blocked session's prompt, read from its screen. */
  | { type: "PROMPT_READ"; requestId: string; sessionKey: string }
  /** His answer to it: keys pressed, or text typed; refused as `stale` once the prompt is no longer `expectedMessage`. */
  | {
      type: "PROMPT_RESPOND";
      requestId: string;
      sessionKey: string;
      action: "keys" | "text";
      keys?: string[];
      text?: string;
      expectedMessage?: string | null;
    }
  /** Send one queued thread's saved prompt now: only ever on his explicit click; `force` sends even while blocked. */
  | { type: "THREAD_DELIVER"; requestId: string; threadId: string; force?: boolean }
  /** Add, move or answer a task: written to cuddy.db, typed into no terminal (task.create, task.status, task.reply). */
  | { type: "TASK_CHANGE"; requestId: string; change: TaskChange }
  /** His Reply & Unblock (task.unblock_reply): saved and unblocked, then his explicit Send of it to the task's session. */
  | ({ type: "TASK_UNBLOCK_REPLY"; requestId: string; taskId: string; body: string; sessionId?: string | null } & ReplyImage)
  /** His override or amendment of a ticket's loop (loop.action): written to cuddy.db as his, typed into no terminal. */
  | { type: "LOOP_ACTION"; requestId: string; ticketSlug: string; action: LoopStripAction }
  /** A page of tickets (tickets.list): the Sea tab's project view. Reads only. */
  | ({ type: "TICKETS_LIST"; requestId: string } & ChromeTicketQuery)
  /** One ticket whole (ticket.get): the Sea tab's ticket view. Reads only. */
  | { type: "TICKET_GET"; requestId: string; slug: string }
  /** His triage of a pending annotation (annotation.triage): only `deliver`, his Send now, types into a terminal. */
  | {
      type: "ANNOTATION_TRIAGE";
      requestId: string;
      annotationId: string;
      action: ChromeAnnotationTriageAction;
      taskId?: string;
      title?: string;
      reason?: string;
      ticketSlug?: string;
      force?: boolean;
    }
  /** Insights over a range, of one project or every one (null): the full tab's Insights view. Reads cuddy.db only. */
  | { type: "INSIGHTS_GET"; requestId: string; rangeDays: InsightsRangeDays; project: string | null }
  /** His telemetry settings changed (insights.config): `enabled`, the whole `excludedProjects` list, or both. */
  | { type: "INSIGHTS_CONFIG"; requestId: string; enabled?: boolean; excludedProjects?: string[] }
  /** Every recorded tool call deleted, on his confirmed asking (insights.clear). */
  | { type: "INSIGHTS_CLEAR"; requestId: string }
  /** One ticket's timeline (insights.ticket): the full tab's Ticket view. Reads only. */
  | { type: "INSIGHTS_TICKET"; requestId: string; slug: string }
  /** His Track of a chat on no ticket (session.adopt_draft): onto a new draft ticket, with his first task and optional feature overrides when given. cuddy.db only, typed into no terminal. */
  | { type: "SESSION_ADOPT_DRAFT"; requestId: string; sessionKey: string; initialTask?: { title: string }; features?: HarnessFeaturesPatch }
  /** Configure per-session harness features (`tasks`, `loop`, `telemetry`) on any live run (adopted or workspace). Never types into a terminal. */
  | { type: "SESSION_CONFIGURE"; requestId: string; sessionKey: string; features: HarnessFeaturesPatch }
  /** His Disable harness on a tracked terminal (session.detach): detaches tracking without killing the terminal or deleting its ticket/tasks. */
  | { type: "SESSION_DETACH"; requestId: string; sessionKey: string }
  /** His explicit Tell agent click on a CLI-mode tracked terminal (session.brief): sends a 2-line CLI orientation via the single Send seam. */
  | { type: "SESSION_BRIEF"; requestId: string; sessionKey: string }
  /** His Promote of a draft onto his backlog (ticket.promote): into `project`, else the registered one it is in. */
  | { type: "TICKET_PROMOTE"; requestId: string; slug: string; project?: string }
  /** His Give it a workspace (ticket.workspace_create): the ticket's workspace made in its project. */
  | { type: "TICKET_WORKSPACE_CREATE"; requestId: string; slug: string }
  /** His one-click Start on a ticket (ticket.start): creates its workspace if needed and launches its agent (human-only). */
  | { type: "TICKET_START"; requestId: string; slug: string; harness?: HarnessId; machine?: string | null; tabId?: number }
  /** His choice of the backend new terminals start in (backend.select), saved to config.yaml. */
  | { type: "BACKEND_SELECT"; requestId: string; backend: ChromeSelectableBackend }
  /** Platform config (~/.cuddy/config.yaml), projects, cuddy.yaml, and on-demand Doctor: never types into a terminal. */
  | { type: "SETTINGS_CONFIG_GET"; requestId: string }
  | { type: "SETTINGS_CONFIG_SET"; requestId: string; updates: Record<string, unknown> }
  | { type: "SETTINGS_PROJECTS_LIST"; requestId: string }
  | { type: "SETTINGS_PROJECT_ADD"; requestId: string; source: string; name?: string; dir?: string }
  | { type: "SETTINGS_PROJECT_EDIT"; requestId: string; project: string; name?: string; repo?: string }
  | { type: "SETTINGS_PROJECT_ARCHIVE"; requestId: string; name: string; archived: boolean }
  | { type: "SETTINGS_PROJECT_YAML_GET"; requestId: string; project: string }
  | { type: "SETTINGS_PROJECT_YAML_SAVE"; requestId: string; project: string; text: string; was: string | null }
  | { type: "SETTINGS_DOCTOR_RUN"; requestId: string; fresh?: boolean };

export type TaskChange =
  | { op: "create"; ticketSlug: string; title: string; body?: string }
  | { op: "rename"; taskId: string; title: string }
  | { op: "status"; taskId: string; action: ChromeTaskAction }
  | ({ op: "reply"; taskId: string; body: string } & ReplyImage);

export type PanelHubResult =
  | { type: "PROMPT_READ_RESULT"; requestId: string; ok: boolean; prompt?: BlockedPromptSnapshot; error?: string }
  | { type: "PROMPT_RESPOND_RESULT"; requestId: string; ok: boolean; status: BlockedRespondStatus; message?: string }
  | {
      type: "THREAD_DELIVER_RESULT";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      thread?: AnnotationThread;
      message?: string;
    }
  | { type: "TASK_CHANGE_RESULT"; requestId: string; ok: boolean; task?: ChromeTaskSummary; error?: string }
  | {
      type: "TASK_UNBLOCK_REPLY_RESULT";
      requestId: string;
      ok: boolean;
      task?: ChromeTaskSummary;
      delivery?: UnblockDelivery;
      message?: string;
      error?: string;
    }
  | { type: "LOOP_ACTION_RESULT"; requestId: string; ok: boolean; loop?: LoopSnapshot; error?: string }
  | ({ type: "TICKETS_LIST_RESULT"; requestId: string } & (({ ok: true } & ChromeTicketList) | { ok: false; error: string }))
  | ({ type: "TICKET_GET_RESULT"; requestId: string } & ({ ok: true; ticket: ChromeTicketDetail } | { ok: false; error: string }))
  | {
      type: "ANNOTATION_TRIAGE_RESULT";
      requestId: string;
      ok: boolean;
      status?: "sent" | "blocked" | "gone" | "error";
      annotation?: ChromeAnnotationSummary;
      task?: ChromeTaskSummary;
      error?: string;
    }
  | ({ type: "INSIGHTS_GET_RESULT"; requestId: string } & ({ ok: true; insights: ChromeInsightsSnapshot } | { ok: false; error: string }))
  | ({ type: "INSIGHTS_CONFIG_RESULT"; requestId: string } & ({ ok: true; settings: ChromeTelemetrySettings } | { ok: false; error: string }))
  | ({ type: "INSIGHTS_CLEAR_RESULT"; requestId: string } & ({ ok: true; deleted: number } | { ok: false; error: string }))
  | ({ type: "INSIGHTS_TICKET_RESULT"; requestId: string } & ({ ok: true; slug: string; timeline: ChromeTicketTimelineItem[] } | { ok: false; error: string }))
  | ({ type: "SESSION_ADOPT_DRAFT_RESULT"; requestId: string } & ({ ok: true; ticket: ChromeTicketSummary; runId: number; task?: ChromeTaskSummary; features?: HarnessFeatures } | { ok: false; error: string }))
  | ({ type: "SESSION_CONFIGURE_RESULT"; requestId: string } & ({ ok: true; runId: number; features: HarnessFeatures } | { ok: false; error: string; code?: string }))
  | ({ type: "SESSION_DETACH_RESULT"; requestId: string } & ({ ok: true; terminalKey: string | null } | { ok: false; error: string }))
  | {
      type: "SESSION_BRIEF_RESULT";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      briefText?: string;
      message?: string;
    }
  | ({ type: "TICKET_PROMOTE_RESULT"; requestId: string } & ({ ok: true; ticket: ChromeTicketSummary } | { ok: false; error: string }))
  | ({ type: "TICKET_WORKSPACE_CREATE_RESULT"; requestId: string } & ({ ok: true; workspace: ChromeWorkspaceEntry } | { ok: false; error: string }))
  | {
      type: "TICKET_START_RESULT";
      requestId: string;
      ok: boolean;
      slug: string;
      session?: ChromeSessionSummary;
      runId?: number;
      workspaceDir?: string;
      createdWorkspace?: boolean;
      error?: string;
      code?: string;
    }
  | ({ type: "BACKEND_SELECT_RESULT"; requestId: string } & ({ ok: true; terminalBackend: ChromeTerminalBackendInfo } | { ok: false; error: string }))
  | ({ type: "SETTINGS_CONFIG_GET_RESULT"; requestId: string } & ({ ok: true; state: ChromeUserConfigState } | { ok: false; error: string; code?: string }))
  | ({ type: "SETTINGS_CONFIG_SET_RESULT"; requestId: string } & (
      | { ok: true; state: ChromeUserConfigState; changed: string[] }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  | ({ type: "SETTINGS_PROJECTS_LIST_RESULT"; requestId: string } & (
      | { ok: true; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string }
    ))
  | ({ type: "SETTINGS_PROJECT_ADD_RESULT"; requestId: string } & (
      | { ok: true; project: { name: string; repo: string; cloned: boolean; hasConfig: boolean }; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  | ({ type: "SETTINGS_PROJECT_EDIT_RESULT"; requestId: string } & (
      | {
          ok: true;
          edit: {
            from: string;
            name: string;
            repo: string;
            renamed: boolean;
            repointed: boolean;
            yamlUpdated: boolean;
            yamlRefused: string | null;
            terminalsRelabeled: number;
          };
          projects: ChromeSettingsProject[];
        }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  | ({ type: "SETTINGS_PROJECT_ARCHIVE_RESULT"; requestId: string } & (
      | { ok: true; name: string; archived: boolean; already: boolean; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string }
    ))
  | ({ type: "SETTINGS_PROJECT_YAML_GET_RESULT"; requestId: string } & (
      | {
          ok: true;
          project: string;
          repo: string;
          exists: boolean;
          path: string;
          text: string;
          was: string | null;
          suggestedText?: string;
          parsed: ChromeProjectConfigSummary | null;
          parseError: string | null;
          refused: string | null;
        }
      | { ok: false; error: string; code?: string }
    ))
  | ({ type: "SETTINGS_PROJECT_YAML_SAVE_RESULT"; requestId: string } & (
      | {
          ok: true;
          project: string;
          changed: boolean;
          was: string;
          text: string;
          parsed: ChromeProjectConfigSummary | null;
          projects: ChromeSettingsProject[];
        }
      | { ok: false; error: string; code?: string; currentText?: string; currentWas?: string }
    ))
  | ({ type: "SETTINGS_DOCTOR_RUN_RESULT"; requestId: string } & (
      | { ok: true; doctor: ChromeDoctorSnapshot }
      | { ok: false; error: string; code?: string }
    ));

/** The result that answers request `R`. */
export type PanelHubResultFor<R extends PanelHubRequest> = Extract<PanelHubResult, { type: `${R["type"]}_RESULT` }>;

/** Messages sent from Side Panel → background over the runtime port. */
export type PanelToBgMessage =
  | PanelHubRequest
  | { type: "STATE_GET" }
  | { type: "BACKEND_REFRESH" }
  | { type: "BACKEND_DAEMON"; requestId: string; action: "start" | "restart" }
  | { type: "BACKEND_MACHINE_ADD"; requestId: string; target: string; name?: string; interactive?: boolean }
  | { type: "BACKEND_MACHINE_LOGIN"; requestId: string; name: string }
  | { type: "BACKEND_MACHINE_UPDATE"; requestId: string; name: string }
  | { type: "BACKEND_MACHINE_RENAME"; requestId: string; name: string; nextName: string }
  | { type: "BACKEND_MACHINE_REMOVE"; requestId: string; name: string }
  | {
      type: "TERMINAL_LAUNCH";
      requestId: string;
      machine: string | null;
      mode: "shell" | "agent";
      cwd?: string;
      harness?: HarnessId;
      name?: string;
      enableHarness?: boolean;
      features?: HarnessFeaturesPatch;
      tabId?: number;
      url?: string;
      title?: string;
    }
  | { type: "SETTINGS_SAVE"; settings: ExtensionSettings }
  | { type: "WAITING_ALERTS_SET"; enabled: boolean }
  | { type: "AUTO_RELOAD_SET"; enabled: boolean }
  /** Reload the extension from its folder, noting the hub build it is meant to load so a reload that kept the old one is told apart. */
  | { type: "EXTENSION_RELOAD" }
  /** Show a sample desktop alert now, so he can check the OS lets Chrome notify. */
  | { type: "WAITING_ALERTS_TEST" }
  /** `tabId`: the tab the panel is on, which keeps cuddy open when switching to per-tab. */
  | { type: "SIDE_PANEL_MODE_SET"; mode: SidePanelMode; tabId: number | null }
  | { type: "PICKER_TOGGLE"; active?: boolean }
  | { type: "SESSION_SELECT"; sessionKey: string | null }
  | { type: "SESSION_BIND"; tabId: number; sessionKey: string; url: string; title: string }
  | { type: "ORCHESTRATOR_START"; requestId: string; project: string; tabId?: number; url?: string; title?: string; preserveSelection?: boolean }
  | ({ type: "THREAD_REPLY"; requestId: string; threadId: string; body: string; sessionId?: string | null } & ReplyImage)
  | { type: "THREAD_RESOLVE"; requestId: string; threadId: string }
  | { type: "THREAD_REOPEN"; requestId: string; threadId: string }
  | { type: "THREAD_DELETE"; requestId: string; threadId: string }
  | { type: "THREAD_HIGHLIGHT_PAGE"; threadId: string }
  | { type: "THREAD_SELECT_PAGE"; threadId: string | null }
  | { type: "THREAD_HOVER_PAGE"; threadId: string | null }
  | { type: "THREAD_OPEN_PAGE"; url: string }
  /** Map a chat to a project (its terminal's address), or take it off one with `project: null`. */
  | { type: "SESSION_SET_PROJECT"; requestId: string; target: string; project: string | null }
  /** Send an annotation of the Side Panel itself to `sessionKey` as a tracked thread. */
  | { type: "PANEL_ANNOTATION_SEND"; requestId: string; sessionKey: string; draft: PanelAnnotationDraft }
  /** Open or close a tab to agents for the origin at `url` (the background re-checks it against the live tab). */
  | { type: "AGENT_ACCESS_SET"; tabId: number; url: string; allowed: boolean }
  /** Gather the open tabs into one Chrome tab group per (window, project), joining same-named groups. */
  | { type: "GROUP_PROJECT_TABS"; requestId: string };

/** Messages sent from background → Side Panel over the runtime port. */
export type BgToPanelMessage =
  | PanelHubResult
  | { type: "STATE_SNAPSHOT"; state: ExtensionStateSnapshot }
  | {
      type: "BACKEND_ACTION_RESULT";
      requestId: string;
      action: BackendActionKind;
      ok: boolean;
      detail?: string;
      hint?: string;
      needsInteractiveAuth?: boolean;
      authSessionKey?: string | null;
      authSession?: ChromeSessionSummary | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      error?: string;
    }
  | {
      type: "TERMINAL_LAUNCH_RESULT";
      requestId: string;
      ok: boolean;
      session?: ChromeSessionSummary | null;
      warning?: string;
      error?: string;
    }
  | {
      type: "ORCHESTRATOR_START_RESULT";
      requestId: string;
      ok: boolean;
      created?: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | {
      type: "THREAD_REPLY_RESULT";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      thread?: AnnotationThread | null;
      briefPath?: string | null;
      message?: string;
    }
  | {
      type: "THREAD_MUTATION_RESULT";
      requestId: string;
      ok: boolean;
      thread?: AnnotationThread | null;
      deletedId?: string;
      error?: string;
    }
  | { type: "SESSION_SET_PROJECT_RESULT"; requestId: string; ok: boolean; project?: string | null; error?: string }
  | { type: "PANEL_ANNOTATION_RESULT"; requestId: string; response: AnnotationSendResponse }
  | {
      type: "GROUP_PROJECT_TABS_RESULT";
      requestId: string;
      ok: boolean;
      groupedTabs: number;
      /** Chrome groups made or joined: one per (window, project). */
      groups: number;
      projects: number;
      error?: string;
    }
  | { type: "THREAD_FOCUS_PANEL"; threadId: string }
  /** A workspace tab was opened or brought forward from its Ticket page: show its tasks. */
  | { type: "SHOW_TASKS"; ticketSlug: string | null }
  | { type: "TOAST"; tone: "info" | "warn" | "error"; message: string };
