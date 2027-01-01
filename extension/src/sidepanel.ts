/**
 * Side Panel UI controller for the cuddy extension.
 *
 * - Ultra-slim 2-bar header (~66px): Row 1 (brand icon + searchable Herdr
 *   session picker + full-tab workspace ↗ (app.html) + connection + settings), Row 2
 *   (`Terminal` | `Tasks` | `Ticket` workspace tabs, the last one shown
 *   reopening with the panel, + zoom + `Annotate`).
 * - Full-bleed live xterm.js terminal with zero Compact view, zero Pins drawer,
 *   and zero bottom composer footer.
 * - The Tasks tab (tasks-view.ts, mounted below behind TasksViewDeps): a
 *   ticket's Now strip, loop, Pending triage, pins, tasks and agent plan, or
 *   every ticket's threads, with inline replies.
 * - One picked session that follows him across tabs (`resolveTabSessionKey`):
 *   a workspace's tab shows its own agent (or the one he picked on it), every
 *   other tab the session he picked last, so switching tabs never empties the
 *   picker or asks him to pick again.
 */
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import {
  defaultHarnessFeatures,
  hubHosts,
  isLocalOrLanHost,
  normalizePageKey,
  type BlockedPromptSnapshot,
  type ChromeProjectSummary,
  type ChromeSelectableBackend,
  type ChromeSessionSummary,
  type ChromeTerminalBackendInfo,
  type HarnessFeatureKey,
  type HarnessFeatures,
  type HarnessFeaturesPatch,
} from "../../src/core/chrome-protocol";
import type { HarnessId } from "../../src/core/harness-id";
import { machineIconKind, machineTitle } from "../../src/core/machine-icon";
import { stripMarkdownInline } from "../../src/core/markdown";
import { agentAccessNote } from "./agent-access";
import { renderAgentAccessStrip, toggleAgentAccessWithPermission } from "./agent-access-ui";
import { reloadKeptOldBuild } from "./auto-reload";
import { backendNote, backendSwitchHtml, chooseBackend, pressedBackend } from "./backend-choice";
import { createFileDrawer, type FileOpenRequest } from "./file-drawer";
import { fileLinkProvider, parseFileTarget } from "./file-links";
import { createHubFields } from "./hub-fields";
import { createFocusKeeper } from "./focus-keeper";
import {
  CLI_BRIEF_BLOCKED_NOTE,
  HARNESS_MODAL_CONTROLS,
  HIGHER_OVERLAY_SELECTOR,
  effectiveSessionFeatures,
  effectiveToolReadiness,
  formatCliSessionBrief,
  handleHarnessModalKeydown,
  harnessConfigStatusFor,
  harnessModalHtml,
  harnessModalModeFor,
  harnessModalModelFromSession,
  harnessPillHtml,
  harnessPillModel,
  isBackingDraftTicket,
  isSessionHarnessOn,
  panelTabVisibility,
  resolveHarnessModalSession,
  type HarnessModalBriefNote,
  type HarnessModalMode,
} from "./harness-modal";
import type {
  AnnotationSendResponse,
  BgToPanelMessage,
  ExtensionStateSnapshot,
  PanelAnnotationDraft,
  PanelHubRequest,
  PanelHubResultFor,
  PanelToBgMessage,
} from "./messages";
import { createPanelAnnotator, findPanelTarget, PANEL_LOCATE_FLASH_MS, type PanelAnnotationPage } from "./panel-annotator";
import { connectPanelPort } from "./panel-port";
import { fullTabAppUrl, isFullTabPageUrl } from "./app-route";
import { lineageBadgesHtml } from "./lineage-badge";
import { createSeaActions } from "./sea-actions";
import { interceptHubLinks, mountSeaNav, parseInternalHubLink, seaNavContextOf, type SeaRoute } from "./sea-nav";
import { machineIconHtml } from "./sea-view";
import { createShotLightbox, ThreadShotCache, type ShotHub } from "./thread-shots";
import {
  annotateHostGrant,
  decideLiveTermAttachAction,
  lanHostGrant,
  SCREENSHOT_PERMISSION_ORIGINS,
  shouldAutoReconnectTerminal,
  shouldSendTermResize,
  termReconnectDelayMs,
  termReconnectStatusTone,
  type HostGrant,
} from "./resilience";
import {
  blockedPromptSig,
  clampTermFontSize,
  clientOnWindows,
  DEFAULT_EXT_DIR_POSIX,
  DEFAULT_EXT_DIR_WINDOWS,
  extensionUpdateCommands,
  extensionWatchCommands,
  findMatchingSavedHub,
  findProjectOrchestrator,
  formatInstalledVersion,
  formatTabHost,
  formatUpdateRange,
  CAPABILITY_LABELS,
  CONNECTION_WORD,
  connectionTitle,
  formatMachineStateLabel,
  groupAndFilterSessions,
  guessProjectForTab,
  hostForUrl,
  hubOriginOf,
  isOrchestratorSession,
  isPlainShellSession,
  isRemoteSession,
  normalizeBodyTab,
  normalizeSavedHubs,
  promptOptionClass,
  promptRespondNotice,
  removeSavedHub,
  resolveTabSessionKey,
  restoreWorkspaceTab,
  sessionAddress,
  sessionBadgeKind,
  sessionMachineLabel,
  sessionSubtitle,
  sessionTitle,
  sessionTriggerTitle,
  shouldShowBlockedBanner,
  TERM_FONT_DEFAULT,
  TERM_FONT_MAX,
  TERM_FONT_MIN,
  upsertSavedHub,
  type BodyTab,
  type SavedHubProfile,
} from "./session-format";
import {
  encodeTerminalPaste,
  extractClipboardImage,
  extractDroppedImage,
  formatPastedFilePath,
  hasDraggedImageFile,
  resolvePasteImageMeta,
} from "./term-paste";
import { normalizeTermThemeId, resolveTermTheme, TERM_THEME_CHOICES, TERM_THEME_DEFAULT, type TermThemeId } from "./term-theme";
import {
  accumulateWheelSteps,
  computeMouseCell,
  createMouseModeStreamFilter,
  createProgramMouseState,
  encodeMouseClickSequence,
  encodeMouseWheelSequence,
  filterTerminalOutputChunk,
  isMouseTrackingActive,
  resetMouseModeStreamFilter,
  resetProgramMouseState,
  shouldForwardClick,
} from "./term-wheel";
import {
  annotatablePageUrl,
  QUEUED_SEND_BLOCKED_TITLE,
  queuedAnnotationsForSession,
  queuedReadyText,
  queuedSendBlocked,
  queuedThreadsForSession,
  summarizeThreadBadge,
  tasksScopeOf,
  threadOrigin,
} from "./thread-format";
import { mountTasksView } from "./tasks-view";
import { pendingTriageFor } from "./pending-triage";
import {
  createPageStorage,
  STORAGE_LAUNCH_ENABLE_HARNESS,
  STORAGE_PANEL_ANNOTATE,
  STORAGE_PANEL_PREFS,
  STORAGE_PANEL_TAB,
  STORAGE_READY,
  STORAGE_SAVED_HUBS,
  waitForStorageReady,
  type StorageReadiness,
} from "./storage-keys";

/** Slim scrollbar width shared between xterm.js 6's SmoothScrollableElement and FitAddon. */
const TERM_SCROLLBAR_WIDTH = 6;

const bg = connectPanelPort({ onMessage: (msg) => handleBgMessage(msg), onLost: () => clearPendingInFlightRequests() });
let pageUnloading = false;

// ── DOM references ──────────────────────────────────────────────────────────
const updateToggle = document.querySelector("[data-update-toggle]") as HTMLButtonElement;
const headerReloadBtn = document.querySelector("[data-header-reload-ext]") as HTMLButtonElement;
const openFullTabBtn = document.querySelector("[data-open-full-tab]") as HTMLButtonElement;
const connPill = document.querySelector("[data-conn-pill]") as HTMLButtonElement;
const connLabelEl = document.querySelector("[data-conn-label]") as HTMLSpanElement;
const settingsToggle = document.querySelector("[data-settings-toggle]") as HTMLButtonElement;
const settingsPaneEl = document.querySelector("[data-settings-pane]") as HTMLElement;
const settingsCloseBtn = document.querySelector("[data-settings-close]") as HTMLButtonElement;
const settingsConnBadge = document.querySelector("[data-settings-conn-badge]") as HTMLSpanElement;
const betaTagEl = document.querySelector("[data-beta-tag]") as HTMLSpanElement;
const buildMetaEl = document.querySelector("[data-build-meta]") as HTMLSpanElement;
const extIdRowEl = document.querySelector("[data-ext-id-row]") as HTMLDivElement;
const extIdEl = document.querySelector("[data-ext-id]") as HTMLSpanElement;
const shotPermBadgeEl = document.querySelector("[data-shot-perm-badge]") as HTMLSpanElement | null;
const enableScreenshotsBtn = document.querySelector("[data-enable-screenshots]") as HTMLButtonElement | null;
const shotPermHelpEl = document.querySelector("[data-shot-perm-help]") as HTMLParagraphElement | null;
const installStatusBtn = document.querySelector("[data-install-status]") as HTMLButtonElement;
const hostInput = document.querySelector("[data-host-input]") as HTMLInputElement;
const portInput = document.querySelector("[data-port-input]") as HTMLInputElement;
const tokenInput = document.querySelector("[data-token-input]") as HTMLInputElement;

const hubFields = createHubFields<HTMLInputElement>(() => document.activeElement);
const hubFieldsSaved = (host: string, port: number): void =>
  hubFields.saved([
    [hostInput, host],
    [portInput, String(port)],
  ]);
const settingsReloadBtn = document.querySelector("[data-settings-reload]") as HTMLButtonElement;
const settingsSave = document.querySelector("[data-settings-save]") as HTMLButtonElement;
const hubSaveToggleBtn = document.querySelector("[data-hub-save-toggle]") as HTMLButtonElement;
const hubSaveFormEl = document.querySelector("[data-hub-save-form]") as HTMLDivElement;
const hubNameInput = document.querySelector("[data-hub-name-input]") as HTMLInputElement;
const hubSaveConfirmBtn = document.querySelector("[data-hub-save-confirm]") as HTMLButtonElement;
const hubSaveCancelBtn = document.querySelector("[data-hub-save-cancel]") as HTMLButtonElement;
const hubsCountEl = document.querySelector("[data-hubs-count]") as HTMLSpanElement;
const savedHubsEmptyEl = document.querySelector("[data-saved-hubs-empty]") as HTMLParagraphElement;
const savedHubsListEl = document.querySelector("[data-saved-hubs-list]") as HTMLDivElement;
const updatesSectionEl = document.querySelector('[data-settings-section="updates"]') as HTMLElement;
const updateUpToDateEl = document.querySelector("[data-update-uptodate]") as HTMLParagraphElement;
const updatePanelEl = document.querySelector("[data-update-panel]") as HTMLDivElement;
const updateStaleEl = document.querySelector("[data-update-stale]") as HTMLParagraphElement;
const watchMacEl = document.querySelector("[data-watch-mac]") as HTMLElement;
const watchWinEl = document.querySelector("[data-watch-win]") as HTMLElement;
const copyWatchMacBtn = document.querySelector("[data-copy-watch-mac]") as HTMLButtonElement;
const copyWatchWinBtn = document.querySelector("[data-copy-watch-win]") as HTMLButtonElement;
const autoReloadToggle = document.querySelector("[data-auto-reload-toggle]") as HTMLInputElement;
const updateBuildsEl = document.querySelector("[data-update-builds]") as HTMLSpanElement;
const cmdMacEl = document.querySelector("[data-cmd-mac]") as HTMLElement;
const cmdWinEl = document.querySelector("[data-cmd-win]") as HTMLElement;
const extDirInput = document.querySelector("[data-ext-dir-input]") as HTMLInputElement | null;
const copyMacBtn = document.querySelector("[data-copy-mac]") as HTMLButtonElement;
const copyWinBtn = document.querySelector("[data-copy-win]") as HTMLButtonElement;
const downloadZipLink = document.querySelector("[data-download-zip]") as HTMLAnchorElement;
const reloadExtBtn = document.querySelector("[data-reload-ext]") as HTMLButtonElement;
const backendRefreshBtn = document.querySelector("[data-backend-refresh]") as HTMLButtonElement;
const backendEmptyEl = document.querySelector("[data-backend-empty]") as HTMLParagraphElement;
const backendBodyEl = document.querySelector("[data-backend-body]") as HTMLDivElement;
const backendLabelEl = document.querySelector("[data-backend-label]") as HTMLSpanElement;
const backendVersionEl = document.querySelector("[data-backend-version]") as HTMLSpanElement;
const backendIdEl = document.querySelector("[data-backend-id]") as HTMLSpanElement;
const backendCapsEl = document.querySelector("[data-backend-caps]") as HTMLDivElement;
const backendChoiceEl = document.querySelector("[data-backend-choice]") as HTMLDivElement;
const backendSwitchHostEl = document.querySelector("[data-backend-switch-host]") as HTMLDivElement;
const backendNoteEl = document.querySelector("[data-backend-note]") as HTMLParagraphElement;
const backendDaemonEl = document.querySelector("[data-backend-daemon]") as HTMLDivElement;
const daemonPillEl = document.querySelector("[data-daemon-pill]") as HTMLSpanElement;
const daemonStatusTextEl = document.querySelector("[data-daemon-status-text]") as HTMLSpanElement;
const daemonHostRowEl = document.querySelector("[data-daemon-host-row]") as HTMLDivElement;
const daemonHostEl = document.querySelector("[data-daemon-host]") as HTMLSpanElement;
const daemonDetailRowEl = document.querySelector("[data-daemon-detail-row]") as HTMLDivElement;
const daemonDetailEl = document.querySelector("[data-daemon-detail]") as HTMLSpanElement;
const daemonActionBtn = document.querySelector("[data-daemon-action-btn]") as HTMLButtonElement;
const daemonFeedbackEl = document.querySelector("[data-daemon-feedback]") as HTMLParagraphElement;
const backendMachinesEl = document.querySelector("[data-backend-machines]") as HTMLDivElement;
const machinesCountEl = document.querySelector("[data-machines-count]") as HTMLSpanElement;
const machineAddToggleBtn = document.querySelector("[data-machine-add-toggle]") as HTMLButtonElement;
const machineAddFormEl = document.querySelector("[data-machine-add-form]") as HTMLDivElement;
const machineTargetInput = document.querySelector("[data-machine-target-input]") as HTMLInputElement;
const machineNameInput = document.querySelector("[data-machine-name-input]") as HTMLInputElement;
const machineAddSubmitBtn = document.querySelector("[data-machine-add-submit]") as HTMLButtonElement;
const machineAddInteractiveBtn = document.querySelector("[data-machine-add-interactive]") as HTMLButtonElement;
const machineAddCancelBtn = document.querySelector("[data-machine-add-cancel]") as HTMLButtonElement;
const machineAddAuthBox = document.querySelector("[data-machine-add-auth-box]") as HTMLDivElement;
const machineAddAuthMsg = document.querySelector("[data-machine-add-auth-msg]") as HTMLParagraphElement;
const machineAddOpenTermBtn = document.querySelector("[data-machine-add-open-term]") as HTMLButtonElement;
const machinesFeedbackEl = document.querySelector("[data-machines-feedback]") as HTMLParagraphElement;
const machinesEmptyEl = document.querySelector("[data-machines-empty]") as HTMLParagraphElement;
const machinesListEl = document.querySelector("[data-machines-list]") as HTMLDivElement;
const banner = document.querySelector("[data-banner]") as HTMLDivElement;

const sessionPickerEl = document.querySelector("[data-session-picker]") as HTMLDivElement;
const sessionTrigger = document.querySelector("[data-session-trigger]") as HTMLButtonElement;
const sessionDot = document.querySelector("[data-session-dot]") as HTMLSpanElement;
const sessionOrchBadge = document.querySelector("[data-session-orch]") as HTMLSpanElement;
const sessionShellBadge = document.querySelector("[data-session-shell]") as HTMLSpanElement;
const sessionHostBadge = document.querySelector("[data-session-host]") as HTMLSpanElement;
const sessionNameEl = document.querySelector("[data-session-name]") as HTMLSpanElement;
const sessionMenu = document.querySelector("[data-session-menu]") as HTMLDivElement;
const sessionSearch = document.querySelector("[data-session-search]") as HTMLInputElement;
const sessionListEl = document.querySelector("[data-session-list]") as HTMLDivElement;
const menuFootEl = document.querySelector("[data-menu-foot]") as HTMLDivElement;
const menuFootActionsEl = document.querySelector("[data-menu-foot-actions]") as HTMLDivElement;
const menuTermToggleBtn = document.querySelector("[data-menu-term-toggle]") as HTMLButtonElement;
const menuTermFormEl = document.querySelector("[data-menu-term-form]") as HTMLDivElement;
const menuTermMachineEl = document.querySelector("[data-menu-term-machine]") as HTMLSelectElement;
const menuTermModeEl = document.querySelector("[data-menu-term-mode]") as HTMLSelectElement;
const menuTermHarnessWrapEl = document.querySelector("[data-menu-term-harness-wrap]") as HTMLLabelElement;
const menuTermHarnessEl = document.querySelector("[data-menu-term-harness]") as HTMLInputElement;
const menuTermGoBtn = document.querySelector("[data-menu-term-go]") as HTMLButtonElement;
const menuTermCancelBtn = document.querySelector("[data-menu-term-cancel]") as HTMLButtonElement;
const menuOrchToggleBtn = document.querySelector("[data-menu-orch-toggle]") as HTMLButtonElement;
const menuOrchFormEl = document.querySelector("[data-menu-orch-form]") as HTMLDivElement;
const menuOrchSelectEl = document.querySelector("[data-menu-orch-select]") as HTMLSelectElement;
const menuOrchGoBtn = document.querySelector("[data-menu-orch-go]") as HTMLButtonElement;
const menuOrchCancelBtn = document.querySelector("[data-menu-orch-cancel]") as HTMLButtonElement;
const agentAccessEl = document.querySelector("[data-agent-access]") as HTMLDivElement;
const agentAccessNoteEl = document.querySelector("[data-agent-access-note]") as HTMLParagraphElement;
const blockedBannerEl = document.querySelector("[data-blocked-banner]") as HTMLElement;
const blockedTitleEl = document.querySelector("[data-blocked-title]") as HTMLSpanElement;
const blockedToggleBtn = document.querySelector("[data-blocked-toggle]") as HTMLButtonElement;
const blockedBodyEl = document.querySelector("[data-blocked-body]") as HTMLDivElement;
const blockedRefreshBtn = document.querySelector("[data-blocked-refresh]") as HTMLButtonElement;
const blockedTerminalBtn = document.querySelector("[data-blocked-terminal]") as HTMLButtonElement;
const blockedExcerptEl = document.querySelector("[data-blocked-excerpt]") as HTMLPreElement;
const blockedNoteEl = document.querySelector("[data-blocked-note]") as HTMLParagraphElement;
const blockedOptionsEl = document.querySelector("[data-blocked-options]") as HTMLDivElement;
const blockedTextForm = document.querySelector("[data-blocked-text]") as HTMLFormElement;
const blockedTextInput = document.querySelector("[data-blocked-text-input]") as HTMLInputElement;
const blockedTextSendBtn = document.querySelector("[data-blocked-text-send]") as HTMLButtonElement;
const queuedReadyEl = document.querySelector("[data-queued-ready]") as HTMLDivElement;
const queuedReadyTextEl = document.querySelector("[data-queued-ready-text]") as HTMLSpanElement;
const queuedReadySendBtn = document.querySelector("[data-queued-ready-send]") as HTMLButtonElement;
const queuedReadyDismissBtn = document.querySelector("[data-queued-ready-dismiss]") as HTMLButtonElement;

const workspaceTabBtns = Array.from(document.querySelectorAll("[data-workspace-tab]")) as HTMLButtonElement[];
const threadsTabBtn = workspaceTabBtns.find((b) => b.dataset.workspaceTab === "threads") as HTMLButtonElement;
const threadCountEl = document.querySelector("[data-thread-count]") as HTMLSpanElement;
const threadsAnsweredDot = document.querySelector("[data-threads-answered-dot]") as HTMLSpanElement;
const harnessPillHostEl = document.querySelector("[data-harness-pill-host]") as HTMLSpanElement;
const harnessModalHostEl = document.querySelector("[data-harness-modal-host]") as HTMLDivElement;
const zoomGroupEl = document.querySelector("[data-zoom-group]") as HTMLDivElement;
const zoomOutBtn = document.querySelector("[data-zoom-out]") as HTMLButtonElement;
const zoomResetBtn = document.querySelector("[data-zoom-reset]") as HTMLButtonElement;
const zoomInBtn = document.querySelector("[data-zoom-in]") as HTMLButtonElement;
const pickerBtn = document.querySelector("[data-picker-btn]") as HTMLButtonElement;
const pickerLabel = document.querySelector("[data-picker-label]") as HTMLSpanElement;

const terminalPane = document.querySelector("[data-terminal-pane]") as HTMLElement;
const herdrEmpty = document.querySelector("[data-herdr-empty]") as HTMLDivElement;
const herdrEmptyMsg = document.querySelector("[data-herdr-empty-msg]") as HTMLParagraphElement;
const orchLaunchEl = document.querySelector("[data-orch-launch]") as HTMLDivElement;
const orchProjectSelect = document.querySelector("[data-orch-project]") as HTMLSelectElement;
const orchStartBtn = document.querySelector("[data-orch-start]") as HTMLButtonElement;
const termWrap = document.querySelector("[data-term-wrap]") as HTMLDivElement;
const termStatusEl = document.querySelector("[data-term-status]") as HTMLDivElement;
const termBox = document.querySelector("[data-term-box]") as HTMLDivElement;
const workspaceEl = document.querySelector("[data-workspace]") as HTMLElement;
const termUploadPillEl = document.querySelector("[data-term-upload-pill]") as HTMLDivElement;
const termDropOverlayEl = document.querySelector("[data-term-drop-overlay]") as HTMLDivElement;

const threadsPaneEl = document.querySelector("[data-threads-pane]") as HTMLElement;
const threadStatusBtns = Array.from(document.querySelectorAll("[data-thread-status]")) as HTMLButtonElement[];
const threadScopeGroup = document.querySelector("[data-thread-scope-group]") as HTMLDivElement;
const threadScopeBtns = Array.from(document.querySelectorAll("[data-thread-scope]")) as HTMLButtonElement[];
const threadViewBtns = Array.from(document.querySelectorAll("[data-thread-view]")) as HTMLButtonElement[];
const threadActiveNEl = document.querySelector("[data-thread-active-n]") as HTMLSpanElement;
const threadResolvedNEl = document.querySelector("[data-thread-resolved-n]") as HTMLSpanElement;
const threadsEmptyEl = document.querySelector("[data-threads-empty]") as HTMLDivElement;
const threadsListEl = document.querySelector("[data-threads-list]") as HTMLDivElement;
const threadViewGroup = document.querySelector("[data-thread-view-group]") as HTMLDivElement;
const wsBannerEl = document.querySelector("[data-ws-banner]") as HTMLDivElement;
const ticketBarEl = document.querySelector("[data-ticket-bar]") as HTMLDivElement;
const nowStripEl = document.querySelector("[data-now-strip]") as HTMLDivElement;
const loopStripEl = document.querySelector("[data-loop-strip]") as HTMLDivElement;

const ticketPaneEl = document.querySelector("[data-ticket-pane]") as HTMLElement;
const ticketRootEl = document.querySelector("[data-sea-root]") as HTMLDivElement;
const ticketTabBtn = workspaceTabBtns.find((b) => b.dataset.workspaceTab === "ticket") as HTMLButtonElement;
const panelInspectBtn = document.querySelector("[data-panel-inspect]") as HTMLButtonElement;
const waitingAlertsToggle = document.querySelector("[data-waiting-alerts-toggle]") as HTMLInputElement;
const termThemeSelect = document.querySelector("[data-term-theme-select]") as HTMLSelectElement;
const waitingAlertsTestBtn = document.querySelector("[data-waiting-alerts-test]") as HTMLButtonElement;
const panelAnnotateToggle = document.querySelector("[data-panel-annotate-toggle]") as HTMLInputElement;
const sidePanelModeBtns = Array.from(document.querySelectorAll("[data-side-panel-mode]")) as HTMLButtonElement[];
const panelAnnotateActions = document.querySelector("[data-panel-annotate-actions]") as HTMLDivElement;
const panelAnnotateStartBtn = document.querySelector("[data-panel-annotate-start]") as HTMLButtonElement;

const toastEl = document.querySelector("[data-toast]") as HTMLDivElement;

type WorkspaceTab = BodyTab | "settings";

let state: ExtensionStateSnapshot | null = null;
let chosenSessionKey: string | null = null;
let lastActiveTabId: number | null = null;
let lastActivePageKey = "";
let lastObservedOrigin = "";
let workspaceTab: WorkspaceTab = "terminal";
let previousWorkspaceTab: BodyTab = "terminal";
let ticketTabRootSlug: string | null = null;
/** The body tab he last picked, saved in his panel prefs: a reopened panel shows it again (restoreWorkspaceTab). */
let preferredBodyTab: BodyTab = "terminal";
/** "pending" from reading his saved tab until the panel can show it; "done" once shown, or once he picked a tab himself. */
let tabRestore: "unread" | "pending" | "done" = "unread";
let autoOpenedSettingsForConn: string | null = null;
let savedHubs: SavedHubProfile[] = [];
let hubSaveFormOpen = false;
let termFontSize = TERM_FONT_DEFAULT;
let termThemeId: TermThemeId = TERM_THEME_DEFAULT;
const isWindowsClient = clientOnWindows();
let extInstallDir = isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX;

// Searchable session menu state
let menuOpen = false;
let menuQuery = "";
/** The highlighted row's session, kept by key as rows re-sort by urgency under him; null: the first row. */
let menuActiveKey: string | null = null;
let flatMenuSessions: ChromeSessionSummary[] = [];
let menuFooterMode: "none" | "term" | "orch" = "none";

// 1-click orchestrator & new-terminal launcher state
let pendingOrchStart: { requestId: string; project: string } | null = null;
let selectedOrchProject: string | null = null;
let lastOrchTabOrigin = "";
let pendingTermLaunch: { requestId: string; machine: string | null; mode: string } | null = null;
let selectedLaunchMachine = "";
let selectedLaunchMode: "shell" | HarnessId = "shell";
let launchEnableHarness = false;

// Per-terminal Harness Configuration popover state
interface HarnessModalState {
  openSeq: number;
  mode: HarnessModalMode;
  sessionKey: string;
  sessionSnapshot: ChromeSessionSummary;
  pendingFeatures: HarnessFeatures;
  dirtyFeatures: Partial<Record<HarnessFeatureKey, true>>;
  savingFeature: HarnessFeatureKey | null;
  savingRequestId: string | null;
  browserBusy: boolean;
  firstTaskDraft: string;
  briefOnAttach: boolean | null;
  busy: boolean;
  briefSending: boolean;
  briefNote: HarnessModalBriefNote | null;
  briefText: string | null;
  promoteOpen: boolean;
  promoteProject: string | null;
  promoteBusy: boolean;
  error: string | null;
  returnFocusTo: HTMLElement | null;
}
let harnessModal: HarnessModalState | null = null;
let harnessModalSeq = 0;
let lastHarnessPillMarkup = "";
let lastHarnessModalSig = "";
const harnessModalFocus = createFocusKeeper(HARNESS_MODAL_CONTROLS);

function isHarnessModalBusy(m: HarnessModalState): boolean {
  return m.busy || m.promoteBusy || m.savingFeature !== null || m.browserBusy;
}

function effectiveBriefOnAttach(
  m: Pick<HarnessModalState, "briefOnAttach">,
  session: Pick<ChromeSessionSummary, "toolReadiness" | "kind" | "harness">,
): boolean {
  return m.briefOnAttach ?? (effectiveToolReadiness(session) === "cli");
}

function sameSessionFeatures(a: HarnessFeatures | undefined, b: HarnessFeatures | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.tasks === b.tasks && a.loop === b.loop && a.telemetry === b.telemetry;
}

function sameModalSession(a: ChromeSessionSummary, b: ChromeSessionSummary): boolean {
  return (
    a.key === b.key ||
    (a.terminalAddress !== null &&
      b.terminalAddress !== null &&
      a.backend === b.backend &&
      a.terminalAddress === b.terminalAddress)
  );
}

function resolveActiveHarnessModalSession(m: HarnessModalState, sessions: readonly ChromeSessionSummary[]) {
  return resolveHarnessModalSession(
    {
      mode: m.mode,
      sessionKey: m.sessionKey,
      sessionSnapshot: m.sessionSnapshot,
      busy: isHarnessModalBusy(m) || m.briefSending,
    },
    sessions,
  );
}

// Settings: Host & Daemon control state
let pendingBackendAction: { requestId: string; kind: string; label: string; target?: string; name?: string } | null = null;
let daemonFeedback: { tone: "info" | "warn" | "error"; text: string } | null = null;
let machinesFeedback: { tone: "info" | "warn" | "error"; text: string } | null = null;
let machineAddOpen = false;
let machineAddNeedsAuth: { target: string; name?: string; message: string } | null = null;
let renamingMachine: string | null = null;
let renameDraft = "";
let confirmRemoveMachine: string | null = null;
let lastMachinesRenderKey = "";
let screenshotPermissionGranted: boolean | null = null;
let screenshotPermissionDeclined = false;

let toastTimer: ReturnType<typeof setTimeout> | null = null;

// Developer: the panel annotating itself (Settings → Annotate panel), and its sends awaiting the hub.
let panelAnnotateEnabled = false;
const pendingPanelAnnotations = new Map<string, (res: AnnotationSendResponse) => void>();

// Blocked Prompt Banner: the prompt the active session waits on (keyed by blockedPromptSig), and his answer in flight.
// `answered` holds its buttons until the session moves on (or he refreshes), so one prompt is never answered twice.
let blockedPrompt: {
  sig: string;
  sessionKey: string;
  prompt: BlockedPromptSnapshot | null;
  error: string | null;
  loading: boolean;
  answered: boolean;
  stillWaiting?: boolean;
} | null = null;
let promptAnswerInFlight = false;
let blockedBannerExpanded = false;
let blockedAnswerCheckTimer: ReturnType<typeof setTimeout> | null = null;
let lastBlockedBannerSig = "";
// The session whose prompt he just answered from the banner: its queued comments are offered for sending.
let answeredSessionKey: string | null = null;

// Live terminal controller state
const TERM_PASTE_CHUNK_BYTES = 16 << 10;
const TERM_COLOUR_QUERIES = [4, 10, 11, 12] as const;

type TermGrid = { cols: number; rows: number };

let termReconnectAttempt = 0;
let termReconnectSessionKey: string | null = null;
let termReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lastTermStatusSig = "";
let termStatusRefitRaf: number | null = null;
let termUploadInFlight = 0;
let termDragDepth = 0;

let liveTerm: {
  sessionKey: string;
  target: string;
  label: string;
  term: Terminal;
  fit: FitAddon;
  ws: WebSocket;
  stream: number;
  mine: TermGrid | null;
  grid: TermGrid | null;
  pendingResize: TermGrid | null;
  pendingResizeTimer: ReturnType<typeof setTimeout> | null;
  paused: boolean;
  detached: boolean;
  autoReconnectBlocked: boolean;
  canReconnect: boolean;
  statusMessage: string | null;
  statusTone: "info" | "warn" | "error";
  pendingCredit: number;
  creditTimer: ReturnType<typeof setTimeout> | null;
  fitTimer: ReturnType<typeof setTimeout> | null;
  observer: ResizeObserver;
} | null = null;

const enc = new TextEncoder();

function clearPendingInFlightRequests(): void {
  let cleared = false;
  tasksView.connectionLost();
  if (pendingOrchStart !== null) {
    pendingOrchStart = null;
    cleared = true;
  }
  if (pendingTermLaunch !== null) {
    pendingTermLaunch = null;
    cleared = true;
  }
  if (pendingBackendAction !== null) {
    pendingBackendAction = null;
    cleared = true;
  }
  if (harnessModal && (isHarnessModalBusy(harnessModal) || harnessModal.briefSending)) {
    const hadAction = Boolean(harnessModal.busy || harnessModal.promoteBusy || harnessModal.savingFeature);
    harnessModal = {
      ...harnessModal,
      busy: false,
      promoteBusy: false,
      savingFeature: null,
      savingRequestId: null,
      browserBusy: false,
      briefSending: false,
      error: hadAction ? "Lost the extension's background worker — try again." : harnessModal.error,
      briefNote: harnessModal.briefSending
        ? { tone: "error", text: "Lost the extension's background worker — try again." }
        : harnessModal.briefNote,
    };
    cleared = true;
  }
  if (seaActions.connectionLost()) cleared = true;
  for (const [id, resolve] of pendingPanelAnnotations) {
    pendingPanelAnnotations.delete(id);
    resolve({ ok: false, status: "error", message: "Lost the extension's background worker — try again." });
  }
  if (cleared) {
    lastMachinesRenderKey = "";
    render();
  }
}

function post(msg: PanelToBgMessage): void {
  bg.post(msg);
}

function showToast(tone: "info" | "warn" | "error", message: string): void {
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 5_000);
}

function selectedSession(): ChromeSessionSummary | null {
  if (!state || !chosenSessionKey) return null;
  return state.sessions.find((s) => s.key === chosenSessionKey) ?? null;
}

// ── Persisted UI preferences (terminal font zoom, color theme and body tab) ─

/**
 * The panel's chrome.storage reads and writes. Nothing is read until the
 * worker says it could read its own settings (storage-keys.ts), and nothing is
 * written until the panel has read them: a panel that saved one hub over a list
 * it never read would delete the rest. While the worker's read fails, the
 * banner says so and nothing is written.
 */
const storageReady = waitForStorageReady(askStorageReady, { onFailed: showStorageFailed, onReady: hideStorageFailed });
const panelStorage = createPageStorage(chrome.storage.local, storageReady);

function askStorageReady(): Promise<StorageReadiness | undefined> {
  return new Promise((resolve) =>
    chrome.runtime.sendMessage({ type: STORAGE_READY }, (reply) => {
      void chrome.runtime.lastError;
      resolve(reply as StorageReadiness | undefined);
    }),
  );
}

function showStorageFailed(failed: { error: string }): void {
  banner.textContent = `Couldn't read this extension's stored settings (${failed.error}). Nothing is saved until it works; trying again…`;
  banner.dataset.storage = "failed";
  banner.hidden = false;
}

function hideStorageFailed(): void {
  if (banner.dataset.storage !== "failed") return;
  delete banner.dataset.storage;
  banner.hidden = true;
}

function writeLocal(items: () => Record<string, unknown>): void {
  void panelStorage.write(items).catch(() => {});
}

function loadPanelPrefs(): void {
  void panelStorage
    .load([STORAGE_PANEL_PREFS, STORAGE_PANEL_TAB, STORAGE_SAVED_HUBS, STORAGE_PANEL_ANNOTATE, STORAGE_LAUNCH_ENABLE_HARNESS], (stored) => {
      const prefs = stored[STORAGE_PANEL_PREFS] as
        | { termFontSize?: unknown; termTheme?: unknown; threadViewMode?: unknown; extInstallDir?: unknown; workspaceTab?: unknown }
        | undefined;
      if (prefs?.termFontSize !== undefined) {
        applyTermFontSize(clampTermFontSize(prefs.termFontSize), false);
      }
      applyTermTheme(normalizeTermThemeId(prefs?.termTheme), false);
      if (prefs?.threadViewMode === "ticket" || prefs?.threadViewMode === "list") tasksView.setViewMode(prefs.threadViewMode);
      if (typeof prefs?.extInstallDir === "string" && prefs.extInstallDir.trim()) {
        extInstallDir = prefs.extInstallDir.trim();
      }
      if (tabRestore === "unread") {
        preferredBodyTab = normalizeBodyTab(stored[STORAGE_PANEL_TAB] ?? prefs?.workspaceTab);
        tabRestore = "pending";
      }
      savedHubs = normalizeSavedHubs(stored[STORAGE_SAVED_HUBS]);
      panelAnnotateEnabled = stored[STORAGE_PANEL_ANNOTATE] === true;
      launchEnableHarness = stored[STORAGE_LAUNCH_ENABLE_HARNESS] === true;
    })
    .catch((err) => showToast("error", `Couldn't read the panel's saved settings: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => render());
}

function savePanelPrefs(): void {
  writeLocal(() => ({
    [STORAGE_PANEL_PREFS]: { termFontSize, termTheme: termThemeId, threadViewMode: tasksView.viewMode(), extInstallDir },
  }));
}

/** Persist the last active body tab under its own key so tab switches in one panel never clobber another panel's font/theme prefs. */
function saveWorkspaceTabPref(): void {
  writeLocal(() => ({ [STORAGE_PANEL_TAB]: preferredBodyTab }));
}

function saveHubsToStorage(): void {
  writeLocal(() => ({ [STORAGE_SAVED_HUBS]: savedHubs }));
}

function sameGrid(a: TermGrid | null, b: TermGrid | null): boolean {
  return Boolean(a && b && a.cols === b.cols && a.rows === b.rows);
}

function sendTermJson(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function sendTerminalInput(ws: WebSocket, stream: number, data: string): void {
  if (!stream || ws.readyState !== WebSocket.OPEN || !data) return;
  const bytes = enc.encode(data);
  // Chunk large pastes so every frame stays well under the terminal socket's payload cap.
  for (let offset = 0; offset < bytes.length; offset += TERM_PASTE_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + TERM_PASTE_CHUNK_BYTES);
    const frame = new Uint8Array(4 + slice.length);
    new DataView(frame.buffer).setUint32(0, stream, true);
    frame.set(slice, 4);
    ws.send(frame);
  }
}

function measureMine(): TermGrid | null {
  if (!liveTerm || workspaceTab !== "terminal") return null;
  if (termBox.clientWidth < 20 || termBox.clientHeight < 20) return null;
  const d = liveTerm.fit.proposeDimensions();
  if (!d || !Number.isInteger(d.cols) || !Number.isInteger(d.rows) || d.cols < 2 || d.rows < 2) return null;
  let cols = d.cols;
  let rows = d.rows;
  // Cross-check against fractional CSS layout metrics so zoomed/HiDPI viewports never clip the last row.
  const xtermEl = liveTerm.term.element;
  const screen = xtermEl?.querySelector(".xterm-screen") as HTMLElement | null;
  if (xtermEl && screen && liveTerm.term.cols > 0 && liveTerm.term.rows > 0) {
    const boxRect = termBox.getBoundingClientRect();
    const xtStyle = getComputedStyle(xtermEl);
    const padY = (parseFloat(xtStyle.paddingTop) || 0) + (parseFloat(xtStyle.paddingBottom) || 0);
    const padX = (parseFloat(xtStyle.paddingLeft) || 0) + (parseFloat(xtStyle.paddingRight) || 0);
    const innerH = boxRect.height - padY;
    const innerW = boxRect.width - padX - TERM_SCROLLBAR_WIDTH;
    const screenRect = screen.getBoundingClientRect();
    const cellH = screenRect.height / liveTerm.term.rows;
    const cellW = screenRect.width / liveTerm.term.cols;
    if (cellH > 0 && rows * cellH > innerH + 0.01) {
      rows = Math.max(2, Math.floor(innerH / cellH));
    }
    if (cellW > 0 && cols * cellW > innerW + 0.01) {
      cols = Math.max(2, Math.floor(innerW / cellW));
    }
  }
  return { cols, rows };
}

function scheduleStatusRefit(): void {
  if (termStatusRefitRaf !== null) return;
  termStatusRefitRaf = requestAnimationFrame(() => {
    termStatusRefitRaf = null;
    refitLiveTerminal(false);
  });
}

function refitAfterFonts(): void {
  if (!liveTerm || workspaceTab !== "terminal") return;
  const t = liveTerm.term;
  t.clearTextureAtlas();
  const curFont = t.options.fontFamily;
  if (curFont) {
    // Re-trigger xterm's CharSizeService.measure() once webfonts finish loading.
    t.options.fontFamily = `${curFont}, monospace`;
    t.options.fontFamily = curFont;
  }
  scheduleStatusRefit();
}

/**
 * Slim inline status strip — hidden (0px) when the terminal is live and
 * attached normally, shown only for connecting/waiting/refused/disconnected
 * or another-viewer grid mismatch.
 */
function updateTermStatus(): void {
  const wasHidden = termStatusEl.hidden;
  const prevHeight = wasHidden ? 0 : termStatusEl.offsetHeight;
  const finish = (allowRefit: boolean): void => {
    const nowHidden = termStatusEl.hidden;
    const nowHeight = nowHidden ? 0 : termStatusEl.offsetHeight;
    if (allowRefit && liveTerm && workspaceTab === "terminal" && (nowHidden !== wasHidden || nowHeight !== prevHeight)) {
      scheduleStatusRefit();
    }
  };

  const session = selectedSession();
  if (!session) {
    if (lastTermStatusSig !== "hidden") {
      lastTermStatusSig = "hidden";
      termStatusEl.hidden = true;
      termStatusEl.innerHTML = "";
    }
    finish(false);
    return;
  }

  if (!session.controllable) {
    const sig = "uncontrollable";
    if (lastTermStatusSig !== sig) {
      lastTermStatusSig = sig;
      termStatusEl.hidden = false;
      termStatusEl.dataset.tone = "warn";
      termStatusEl.textContent = "This session does not support live terminal attach.";
    }
    finish(false);
    return;
  }

  if (liveTerm) {
    const theirs = Boolean(
      liveTerm.mine &&
        liveTerm.grid &&
        !sameGrid(liveTerm.grid, liveTerm.mine) &&
        !sameGrid(liveTerm.pendingResize, liveTerm.mine),
    );
    const theirsAttr = String(theirs);
    if (termBox.dataset.theirs !== theirsAttr) {
      termBox.dataset.theirs = theirsAttr;
    }

    if (liveTerm.statusMessage) {
      const sig = `msg:${liveTerm.statusTone}:${liveTerm.canReconnect ? 1 : 0}:${liveTerm.statusMessage}`;
      if (lastTermStatusSig !== sig) {
        lastTermStatusSig = sig;
        termStatusEl.hidden = false;
        termStatusEl.dataset.tone = liveTerm.statusTone;
        termStatusEl.innerHTML = "";
        const txt = document.createElement("span");
        txt.textContent = liveTerm.statusMessage;
        termStatusEl.appendChild(txt);
        if (liveTerm.canReconnect) {
          const reconnectBtn = document.createElement("button");
          reconnectBtn.type = "button";
          reconnectBtn.className = "term-status-btn";
          reconnectBtn.dataset.termReconnect = "true";
          reconnectBtn.textContent = "Reconnect";
          reconnectBtn.addEventListener("click", () => {
            const targetSess = selectedSession();
            if (targetSess && targetSess.controllable && state?.connection === "connected") {
              attachLiveTerminal(targetSess, { force: true, preserveBackoff: false });
              liveTerm?.term.focus();
            }
          });
          termStatusEl.appendChild(reconnectBtn);
        }
      }
      finish(true);
      return;
    }

    if (theirs && liveTerm.grid) {
      const sig = `theirs:${liveTerm.grid.cols}x${liveTerm.grid.rows}`;
      if (lastTermStatusSig !== sig) {
        lastTermStatusSig = sig;
        termStatusEl.hidden = false;
        termStatusEl.dataset.tone = "warn";
        termStatusEl.innerHTML = "";
        const txt = document.createElement("span");
        txt.textContent = `Another viewer holds ${liveTerm.grid.cols}×${liveTerm.grid.rows}`;
        const fitBtn = document.createElement("button");
        fitBtn.type = "button";
        fitBtn.className = "term-status-btn";
        fitBtn.textContent = "Fit here";
        fitBtn.addEventListener("click", () => {
          takeTermSize();
          liveTerm?.term.focus();
        });
        termStatusEl.append(txt, fitBtn);
      }
      finish(false);
      return;
    }
  } else if (termBox.dataset.theirs !== "false") {
    termBox.dataset.theirs = "false";
  }

  // A blocked session's prompt shows in the Blocked Prompt Banner above every tab, not here.
  if (lastTermStatusSig !== "hidden") {
    lastTermStatusSig = "hidden";
    termStatusEl.hidden = true;
    termStatusEl.innerHTML = "";
  }
  finish(true);
}

function clearPendingTermResize(): void {
  if (!liveTerm) return;
  if (liveTerm.pendingResizeTimer) {
    clearTimeout(liveTerm.pendingResizeTimer);
    liveTerm.pendingResizeTimer = null;
  }
  liveTerm.pendingResize = null;
}

/**
 * Draw at Herdr's real PTY grid so ANSI cursor-up redraws (spinners, TUIs)
 * never mis-wrap and stream duplicate lines when another viewer holds a wider grid.
 */
function followTermGrid(cols: number, rows: number): void {
  if (!liveTerm || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return;
  liveTerm.grid = { cols, rows };
  if (liveTerm.term.cols !== cols || liveTerm.term.rows !== rows) {
    liveTerm.term.resize(cols, rows);
  }
  updateTermStatus();
}

/**
 * Claim this Side Panel's fitted grid from Herdr (focus + resize).
 * Does NOT resize the local xterm grid ahead of Herdr's `{ kind: "size" }` event
 * so in-flight PTY bytes formatted for the previous column width never wrap into
 * the wrong grid, and never sends a redundant `resize` (`SIGWINCH`) when the grid
 * already matches or an identical resize is already in flight.
 */
function takeTermSize(): void {
  if (!liveTerm) return;
  // Clear any "Another viewer holds..." strip & overflow before measuring so we claim our true full height.
  if (termBox.dataset.theirs === "true") {
    termBox.dataset.theirs = "false";
    if (lastTermStatusSig.startsWith("theirs:")) {
      lastTermStatusSig = "";
      termStatusEl.hidden = true;
      termStatusEl.innerHTML = "";
    }
  }
  const next = measureMine();
  if (!next) return;
  liveTerm.mine = next;
  const targetTerm = liveTerm;
  if (!shouldSendTermResize(targetTerm.grid, next, targetTerm.pendingResize)) {
    if (targetTerm.grid && sameGrid(targetTerm.grid, next)) {
      clearPendingTermResize();
    }
    if (targetTerm.ws.readyState === WebSocket.OPEN) {
      sendTermJson(targetTerm.ws, { type: "focus", focused: true });
    }
    updateTermStatus();
    return;
  }
  clearPendingTermResize();
  targetTerm.pendingResize = next;
  targetTerm.pendingResizeTimer = setTimeout(() => {
    if (liveTerm !== targetTerm) return;
    targetTerm.pendingResizeTimer = null;
    targetTerm.pendingResize = null;
    updateTermStatus();
  }, 800);
  if (targetTerm.ws.readyState === WebSocket.OPEN) {
    sendTermJson(targetTerm.ws, { type: "focus", focused: true });
    sendTermJson(targetTerm.ws, { type: "resize", cols: next.cols, rows: next.rows });
  }
  updateTermStatus();
}

function refitLiveTerminal(forceTake = false): void {
  if (!liveTerm || workspaceTab !== "terminal") return;
  const prevMine = liveTerm.mine;
  const next = measureMine();
  if (!next) return;
  const owned = !liveTerm.grid || sameGrid(liveTerm.grid, prevMine) || sameGrid(liveTerm.pendingResize, prevMine);
  if (!forceTake && !owned && lastTermStatusSig.startsWith("theirs:") && sameGrid(next, liveTerm.grid)) {
    return;
  }
  liveTerm.mine = next;
  if ((forceTake || owned) && liveTerm.stream && !liveTerm.paused) {
    if (shouldSendTermResize(liveTerm.grid, next, liveTerm.pendingResize)) {
      takeTermSize();
    } else {
      updateTermStatus();
    }
  } else {
    updateTermStatus();
  }
}

function applyTermFontSize(nextSize: number, persist = true): void {
  termFontSize = clampTermFontSize(nextSize);
  zoomResetBtn.textContent = String(termFontSize);
  zoomResetBtn.title = `Font size ${termFontSize}px (click to reset to ${TERM_FONT_DEFAULT}px)`;
  zoomOutBtn.disabled = termFontSize <= TERM_FONT_MIN;
  zoomInBtn.disabled = termFontSize >= TERM_FONT_MAX;
  if (liveTerm) {
    liveTerm.term.options.fontSize = termFontSize;
    refitLiveTerminal(true);
    requestAnimationFrame(() => refitLiveTerminal(true));
  }
  if (persist) savePanelPrefs();
}

/**
 * Recolor the terminal in place: xterm redraws on a new `options.theme`, so
 * the session stays attached. The hub learns the new colors (its answer to a
 * program asking the terminal's colors) on the next attach.
 */
function applyTermTheme(next: TermThemeId, persist = true): void {
  termThemeId = next;
  const resolved = resolveTermTheme(next);
  termWrap.style.setProperty("--term-bg", resolved.background);
  termWrap.dataset.termLight = String(resolved.isLight);
  if (termThemeSelect.value !== next) termThemeSelect.value = next;
  if (liveTerm) {
    liveTerm.term.options.theme = resolved.theme;
    liveTerm.term.options.minimumContrastRatio = resolved.minimumContrastRatio;
  }
  if (persist) savePanelPrefs();
}

function setWorkspaceTab(
  next: WorkspaceTab,
  opts?: { focusSection?: "bridge" | "updates" | "backend" },
): void {
  const changing = workspaceTab !== next;
  if (next === "settings") {
    if (workspaceTab !== "settings") previousWorkspaceTab = workspaceTab;
  } else {
    previousWorkspaceTab = next;
    tabRestore = "done";
    if (preferredBodyTab !== next) {
      preferredBodyTab = next;
      saveWorkspaceTabPref();
    }
  }
  workspaceTab = next;
  tasksView.setShown(next === "threads");
  if (next === "settings" && changing && state?.connection === "connected") {
    post({ type: "BACKEND_REFRESH" });
  }
  render();
  if (next === "terminal" && liveTerm) {
    requestAnimationFrame(() => refitLiveTerminal(false));
  }
  if (next === "settings" && opts?.focusSection === "updates") {
    requestAnimationFrame(() => {
      updatesSectionEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
      updatesSectionEl.focus();
    });
  }
}

function toggleSettings(focusSection?: "bridge" | "updates" | "backend"): void {
  if (focusSection) {
    setWorkspaceTab("settings", { focusSection });
    return;
  }
  if (workspaceTab === "settings") {
    setWorkspaceTab(previousWorkspaceTab);
  } else {
    setWorkspaceTab("settings");
  }
}

// ── Live Herdr terminal (token-authed /chrome/terminal/<target>) ───────────

function clearTermReconnectTimer(): void {
  if (termReconnectTimer) {
    clearTimeout(termReconnectTimer);
    termReconnectTimer = null;
  }
}

function resetTermReconnectBackoff(sessionKey: string | null = null): void {
  clearTermReconnectTimer();
  termReconnectAttempt = 0;
  termReconnectSessionKey = sessionKey;
}

function scheduleTermReconnect(session: ChromeSessionSummary): void {
  if (pageUnloading || termReconnectTimer) return;
  const current = selectedSession();
  if (
    !shouldAutoReconnectTerminal({
      detached: liveTerm?.detached ?? false,
      autoReconnectBlocked: liveTerm?.autoReconnectBlocked ?? false,
      connection: state?.connection,
      selectedSessionKey: current?.key ?? null,
      selectedSessionControllable: Boolean(current?.controllable),
      termSessionKey: session.key,
    })
  ) {
    return;
  }
  if (termReconnectSessionKey !== session.key) {
    termReconnectSessionKey = session.key;
    termReconnectAttempt = 0;
  }
  const delay = termReconnectDelayMs(termReconnectAttempt);
  termReconnectAttempt += 1;
  termReconnectTimer = setTimeout(() => {
    termReconnectTimer = null;
    const latest = selectedSession();
    if (
      !pageUnloading &&
      state?.connection === "connected" &&
      latest &&
      latest.key === session.key &&
      latest.controllable
    ) {
      attachLiveTerminal(latest, { force: true, preserveBackoff: true });
    }
  }, delay);
}

function detachLiveTerminal(opts?: { preserveBackoff?: boolean }): void {
  clearTermReconnectTimer();
  if (termStatusRefitRaf !== null) {
    cancelAnimationFrame(termStatusRefitRaf);
    termStatusRefitRaf = null;
  }
  termDragDepth = 0;
  termUploadInFlight = 0;
  termUploadPillEl.hidden = true;
  termDropOverlayEl.hidden = true;
  if (!opts?.preserveBackoff) {
    termReconnectAttempt = 0;
    termReconnectSessionKey = null;
  }
  lastTermStatusSig = "";
  if (!liveTerm) return;
  const t = liveTerm;
  t.detached = true;
  liveTerm = null;
  if (t.creditTimer) clearTimeout(t.creditTimer);
  if (t.fitTimer) clearTimeout(t.fitTimer);
  if (t.pendingResizeTimer) clearTimeout(t.pendingResizeTimer);
  t.observer.disconnect();
  try {
    t.ws.close(1000, "panel detached");
  } catch {
    // Ignore.
  }
  t.term.dispose();
  termBox.innerHTML = "";
  termBox.dataset.theirs = "false";
}

function setTermDropOverlayVisible(visible: boolean): void {
  termDropOverlayEl.hidden = !visible;
}

/**
 * Upload a pasted or dropped image to `/chrome/terminal/<target>/paste-image`
 * (which lands the file on the terminal's machine via `hc put`), then write
 * the landed file path straight into the live terminal's binary input stream.
 */
async function uploadAndInsertTerminalImage(file: File): Promise<void> {
  if (!state || state.connection !== "connected" || !state.settings.token) {
    showToast("warn", "Connect to cuddy serve before pasting an image into the terminal.");
    return;
  }
  if (!liveTerm || !liveTerm.stream || liveTerm.paused || liveTerm.ws.readyState !== WebSocket.OPEN) {
    showToast("warn", "Attach to a live terminal before pasting an image.");
    return;
  }
  const meta = resolvePasteImageMeta(file);
  if (!meta.ok) {
    showToast("error", meta.message);
    return;
  }

  const targetTerm = liveTerm;
  const targetWs = liveTerm.ws;
  const targetStream = liveTerm.stream;
  const { host, port, token } = state.settings;
  const url = `http://${hostForUrl(host)}:${port}/chrome/terminal/${encodeURIComponent(targetTerm.target)}/paste-image`;

  termUploadInFlight += 1;
  termUploadPillEl.textContent = "Uploading image…";
  termUploadPillEl.hidden = false;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": meta.mimeType,
        "X-Filename": encodeURIComponent(meta.filename),
      },
      body: file,
    });
    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean;
      path?: string;
      message?: string;
      error?: { message?: string };
    } | null;

    if (!res.ok || !payload?.ok || typeof payload.path !== "string" || !payload.path.trim()) {
      const msg =
        payload?.error?.message ||
        payload?.message ||
        (res.status === 413
          ? "Image is too large (max 8 MB)."
          : res.status === 415
            ? "Unsupported image type."
            : `Image upload failed (HTTP ${res.status}).`);
      showToast("error", msg);
      return;
    }

    if (
      liveTerm !== targetTerm ||
      liveTerm.ws !== targetWs ||
      liveTerm.stream !== targetStream ||
      liveTerm.detached ||
      liveTerm.paused ||
      targetWs.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    const formatted = formatPastedFilePath(payload.path, { trailingSpace: true });
    if (!formatted) return;
    const wireText = encodeTerminalPaste(formatted, Boolean(targetTerm.term.modes.bracketedPasteMode));
    sendTerminalInput(targetWs, targetStream, wireText);
    targetTerm.term.focus();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showToast("error", `Could not upload image: ${detail}`);
  } finally {
    termUploadInFlight = Math.max(0, termUploadInFlight - 1);
    if (termUploadInFlight === 0) {
      termUploadPillEl.hidden = true;
    }
  }
}

const threadShotCache = new ThreadShotCache();
const shotLightbox = createShotLightbox(document.body);
// Registered in capture phase right after shotLightbox (z-index 1000) and before
// createFileDrawer (z-index 40) so Harness Modal (z-index 80) and Session Menu
// (z-index 60) own Escape over the File Drawer without requiring focus inside search.
document.addEventListener(
  "keydown",
  (e) => {
    if (harnessModal) {
      const dialog = harnessModalHostEl.querySelector<HTMLElement>("[data-harness-dialog]");
      handleHarnessModalKeydown(e, {
        dialog,
        busy: isHarnessModalBusy(harnessModal),
        doc: document,
        close: () => {
          if (harnessModal?.promoteOpen) {
            harnessModal = { ...harnessModal, promoteOpen: false, error: null };
            harnessModalFocus.aim("[data-harness-turn-into-ticket]");
            renderHarnessModal();
          } else {
            closeHarnessModal(true);
          }
        },
      });
      return;
    }
    if (menuOpen && e.key === "Escape" && !e.defaultPrevented && !document.querySelector(HIGHER_OVERLAY_SELECTOR)) {
      e.preventDefault();
      e.stopPropagation();
      closeSessionMenu(true);
    }
  },
  { capture: true },
);
window.addEventListener("pagehide", () => threadShotCache.reset());

// The Tasks tab (tasks-view.ts): its own filters, drafts and requests; it reaches the background only through the panel's client.
const tasksView = mountTasksView({
  client: { post, ask: askHub },
  els: {
    list: threadsListEl,
    empty: threadsEmptyEl,
    banner: wsBannerEl,
    ticketBar: ticketBarEl,
    nowStrip: nowStripEl,
    loopStrip: loopStripEl,
    statusBtns: threadStatusBtns,
    scopeGroup: threadScopeGroup,
    scopeBtns: threadScopeBtns,
    viewGroup: threadViewGroup,
    viewBtns: threadViewBtns,
    activeCount: threadActiveNEl,
    resolvedCount: threadResolvedNEl,
  },
  state: () => state,
  selectedSession,
  shown: () => workspaceTab === "threads",
  showTab: () => setWorkspaceTab("threads"),
  requestRender: () => render(),
  toast: showToast,
  shots: { hub: shotHub, cache: threadShotCache, open: shotLightbox.open },
  ticketUrl: ticketPageUrl,
  openFile: openFileLocation,
  locateInPanel,
  onViewModeChange: () => savePanelPrefs(),
});

/** The panel views a panel annotation's page can name (panelPageUrl), as setWorkspaceTab takes them. */
const PANEL_VIEWS: readonly WorkspaceTab[] = ["terminal", "threads", "ticket", "settings"];

/**
 * A Side Panel annotation's Locate in panel: the view it was on shown, then
 * its element scrolled to and outlined for a moment, or a toast saying it
 * isn't there to show (another state of the panel, or gone since).
 */
function locateInPanel(page: PanelAnnotationPage, selector: string): void {
  const view = PANEL_VIEWS.find((v) => v === page.view);
  if (view && view !== workspaceTab) setWorkspaceTab(view);
  // Once the view it switched to has laid out.
  requestAnimationFrame(() => {
    const el = findPanelTarget(document, selector);
    if (!el) {
      showToast("warn", "That element isn't visible in the panel right now");
      return;
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("panel-locate-flash");
    void el.getBoundingClientRect(); // Restart the outline when it is located again mid-flash (works for HTML and SVG).
    el.classList.add("panel-locate-flash");
    setTimeout(() => el.classList.remove("panel-locate-flash"), PANEL_LOCATE_FLASH_MS);
  });
}

window.addEventListener("pagehide", () => tasksView.destroy());
const fileDrawer = createFileDrawer(workspaceEl, { hub: shotHub });

/** Open a mentioned file location in the drawer, its relative path resolved against `session`'s folder. */
function openFileLocation(loc: Omit<FileOpenRequest, "session">, session: string | null): void {
  fileDrawer.open({ ...loc, session });
}

/** The connected hub thread screenshots are fetched from, or null while not connected. */
function shotHub(): ShotHub | null {
  if (!state || state.connection !== "connected" || !state.settings.token) return null;
  return { base: `http://${hostForUrl(state.settings.host)}:${state.settings.port}`, token: state.settings.token };
}

/** A page on the connected hub, e.g. `/chart?project=cuddy`. */
function hubUrl(path: string): string {
  const host = state?.settings.host ?? "127.0.0.1";
  const portNum = state?.settings.port ?? 8558;
  return `http://${hostForUrl(host)}:${portNum}${path.startsWith("/") ? path : `/${path}`}`;
}

function ticketPageUrl(slug: string): string {
  return hubUrl(`/t/${encodeURIComponent(slug)}`);
}

/** Parse a host input (accepts `192.168.0.10`, `192.168.0.10:8558`, `fd00::1`, or `http://192.168.0.10:8558`). */
function parseHostInput(rawHost: string, rawPort: number): { host: string; port: number } | null {
  const trimmed = rawHost.trim();
  if (!trimmed) return { host: "127.0.0.1", port: rawPort };
  try {
    const looksLikeBareIpv6 = !trimmed.includes("://") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${looksLikeBareIpv6 ? `[${trimmed}]` : trimmed}`;
    const u = new URL(withScheme);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!isLocalOrLanHost(host)) return null;
    const parsedPort = u.port ? Number(u.port) : rawPort;
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : rawPort;
    return { host, port };
  } catch {
    return null;
  }
}

/** Check whether a least-privilege host permission (a local/LAN host's, a preview domain's, or one page's origin) is already granted. */
async function hasHostPermission(grant: HostGrant): Promise<boolean> {
  if (!chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [grant.preferred] });
  } catch {
    return true;
  }
}

/** Request a least-privilege host permission (a local/LAN host's, a preview domain's, or one page's origin) inside a user click gesture. */
async function ensureHostPermission(grant: HostGrant): Promise<boolean> {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  try {
    if (await chrome.permissions.contains({ origins: [grant.preferred] })) return true;
    return await chrome.permissions.request({ origins: grant.origins });
  } catch {
    return true;
  }
}

/** Check whether Chrome's optional screenshot capture permission (`<all_urls>`) is currently granted. */
async function hasScreenshotPermission(): Promise<boolean> {
  if (!chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] });
  } catch {
    return true;
  }
}

/**
 * Request optional `<all_urls>` permission inside an explicit user gesture so
 * `chrome.tabs.captureVisibleTab()` succeeds permanently across reloads,
 * navigations, and `browser_snapshot`. Every actual capture & DOM access in
 * `background.ts` continues to hard-enforce a workspace tab (`isWorkspaceTabUrl`)
 * or the user's per-tab agent grant, except his own annotation Send and thread
 * reply, which capture the web page he is on in that moment.
 */
async function ensureScreenshotPermission(): Promise<boolean> {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) {
    screenshotPermissionGranted = true;
    renderScreenshotPermissionStatus();
    return true;
  }
  try {
    if (await chrome.permissions.contains({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] })) {
      screenshotPermissionGranted = true;
      screenshotPermissionDeclined = false;
      renderScreenshotPermissionStatus();
      return true;
    }
    const granted = await chrome.permissions.request({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] });
    screenshotPermissionGranted = granted;
    if (granted) screenshotPermissionDeclined = false;
    renderScreenshotPermissionStatus();
    return granted;
  } catch {
    return false;
  }
}

function renderScreenshotPermissionStatus(): void {
  if (!shotPermBadgeEl || !enableScreenshotsBtn || !shotPermHelpEl) return;
  if (screenshotPermissionGranted === null) {
    shotPermBadgeEl.textContent = "Checking…";
    shotPermBadgeEl.dataset.state = "connecting";
    enableScreenshotsBtn.hidden = true;
    shotPermHelpEl.hidden = true;
    return;
  }
  if (screenshotPermissionGranted) {
    shotPermBadgeEl.textContent = "Enabled";
    shotPermBadgeEl.dataset.state = "connected";
    enableScreenshotsBtn.hidden = true;
    shotPermHelpEl.hidden = true;
    return;
  }
  shotPermBadgeEl.textContent = "Needs access";
  shotPermBadgeEl.dataset.state = "connecting";
  enableScreenshotsBtn.hidden = false;
  shotPermHelpEl.hidden = false;
}

async function refreshScreenshotPermissionStatus(): Promise<void> {
  screenshotPermissionGranted = await hasScreenshotPermission();
  if (screenshotPermissionGranted) {
    screenshotPermissionDeclined = false;
  }
  renderScreenshotPermissionStatus();
}

/** Filter out xterm focus & mouse reports so they never reach the agent as typed keys. */
function isSyntheticTermReport(d: string): boolean {
  return d === "\x1b[I" || d === "\x1b[O" || /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(d) || /^\x1b\[M[\s\S]{3}$/.test(d);
}

function settableColour(spec: string): boolean {
  return spec !== "" && !spec.includes("?") && !/[\u0000-\u001f\u007f-\u009f]/.test(spec);
}

function colourSetSequences(ident: number, parts: string[]): string {
  let out = "";
  if (ident === 4) {
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (/^\d{1,3}$/.test(parts[i]) && Number(parts[i]) <= 255 && settableColour(parts[i + 1])) {
        out += `\x1b]4;${parts[i]};${parts[i + 1]}\x1b\\`;
      }
    }
  } else {
    for (let k = 0; k < parts.length && ident + k <= 12; k++) {
      if (settableColour(parts[k])) out += `\x1b]${ident + k};${parts[k]}\x1b\\`;
    }
  }
  return out;
}

function attachLiveTerminal(
  session: ChromeSessionSummary,
  opts?: { force?: boolean; preserveBackoff?: boolean },
): void {
  if (!state || !state.settings.token) return;
  // When only the cuddy session key transitioned on the same live terminal (e.g. `hc:t5` <-> `run:<id>`
  // on Enable/Disable harness), keep the open WebSocket and xterm buffer intact without reconnecting.
  if (
    !opts?.force &&
    liveTerm &&
    session.terminalAddress !== null &&
    liveTerm.target === session.target &&
    liveTerm.sessionKey !== session.key &&
    (liveTerm.ws.readyState === WebSocket.OPEN || liveTerm.ws.readyState === WebSocket.CONNECTING)
  ) {
    liveTerm.sessionKey = session.key;
    if (termReconnectSessionKey && termReconnectSessionKey !== session.key) {
      termReconnectSessionKey = session.key;
    }
    return;
  }
  const action = decideLiveTermAttachAction({
    existing: liveTerm
      ? {
          sessionKey: liveTerm.sessionKey,
          target: liveTerm.target,
          readyState: liveTerm.ws.readyState,
          autoReconnectBlocked: liveTerm.autoReconnectBlocked,
        }
      : null,
    nextSessionKey: session.key,
    nextTarget: session.target,
    force: opts?.force,
  });
  if (action === "reuse" || action === "skip_blocked") return;

  const sameSession = Boolean(liveTerm && liveTerm.sessionKey === session.key && liveTerm.target === session.target);
  const preserveBackoff = sameSession && opts?.preserveBackoff !== false;
  detachLiveTerminal({ preserveBackoff });
  if (!preserveBackoff) {
    termReconnectSessionKey = session.key;
    termReconnectAttempt = 0;
  }

  const label = sessionAddress(session) ?? session.target;
  const colors = resolveTermTheme(termThemeId);
  const term = new Terminal({
    // OSC 8 hyperlinks: a `file://` one opens the file drawer, a web one a new browser tab.
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (event, uri) => {
        if (!event.isTrusted) return;
        const file = uri.startsWith("file://") ? parseFileTarget(uri) : null;
        if (file) openFileLocation(file, liveTerm?.sessionKey ?? session.key);
        else if (/^https?:\/\//i.test(uri)) {
          const route = parseInternalHubLink(uri, hubOrigin());
          if (route) openInTicketPane(route);
          else window.open(uri, "_blank", "noopener");
        }
      },
    },
    fontFamily: '"Courier Prime", ui-monospace, Menlo, Consolas, monospace',
    fontSize: termFontSize,
    lineHeight: 1.15,
    theme: colors.theme,
    minimumContrastRatio: colors.minimumContrastRatio,
    cursorBlink: true,
    scrollback: 2_000,
    allowProposedApi: true,
    altClickMovesCursor: false,
    overviewRuler: { width: TERM_SCROLLBAR_WIDTH },
  });
  const fit = new FitAddon();
  const unicode11 = new Unicode11Addon();
  term.loadAddon(fit);
  term.loadAddon(unicode11);
  term.unicode.activeVersion = "11";
  term.open(termBox);
  term.registerLinkProvider(fileLinkProvider(term, (link) => openFileLocation(link, liveTerm?.sessionKey ?? session.key)));

  // Track the program's requested DEC mouse modes (e.g. Claude Code's ?1000h/?1002h/?1003h + ?1006h)
  // via an in-order pre-write byte filter so drag-to-select works, wheel ticks never turn into
  // Up/Down arrow keys on alternate-screen TUIs, and mixed sequences (such as ?1000;2026h
  // Synchronized Output) execute at their exact byte position without out-of-order re-injection.
  const programMouseState = createProgramMouseState();
  const mouseStreamFilter = createMouseModeStreamFilter();
  const wheelAcc = { remainder: 0 };

  // Swallow terminal attribute/color queries (Herdr Core answers them itself).
  for (const q of [
    { final: "c" },
    { prefix: ">", final: "c" },
    { prefix: "=", final: "c" },
    { final: "n" },
    { prefix: "?", final: "n" },
    { intermediates: "$", final: "p" },
    { prefix: "?", intermediates: "$", final: "p" },
    { prefix: ">", final: "q" },
  ]) {
    term.parser.registerCsiHandler(q, () => true);
  }
  // Observe soft terminal reset (DECSTR `CSI ! p`) to clear tracked mouse state cleanly without swallowing it.
  term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
    resetProgramMouseState(programMouseState);
    wheelAcc.remainder = 0;
    return false;
  });
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
  for (const ident of TERM_COLOUR_QUERIES) {
    term.parser.registerOscHandler(ident, (data) => {
      const parts = data.split(";");
      if (!parts.includes("?")) return false;
      const sets = colourSetSequences(ident, parts);
      if (sets) term.write(sets);
      return true;
    });
  }

  term.attachCustomWheelEventHandler((ev: WheelEvent) => {
    // Normal buffer (bash, Antigravity, plain shells): let xterm scroll its native scrollback.
    if (term.buffer.active.type === "normal") return true;

    // Alternate buffer (Claude Code, vim, less, etc.): never let xterm convert wheel into Up/Down arrow keys.
    if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    // When another viewer holds a larger grid and `.term-box` itself scrolls, let `.term-box` scroll instead.
    if (termBox.dataset.theirs === "true" && termBox.scrollHeight > termBox.clientHeight + 1) {
      return false;
    }

    ev.preventDefault();
    if (!ev.isTrusted || !isMouseTrackingActive(programMouseState)) {
      return false;
    }

    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    const screenRect = screen?.getBoundingClientRect() ?? termBox.getBoundingClientRect();
    const cellHeight = term.rows > 0 && screenRect.height > 0 ? screenRect.height / term.rows : 16;
    const wheel = accumulateWheelSteps(wheelAcc, ev, { cellHeight, rows: term.rows });
    if (!wheel) return false;

    const { col, row } = computeMouseCell(ev.clientX, ev.clientY, screenRect, term.cols, term.rows);
    const seq = encodeMouseWheelSequence({
      direction: wheel.direction,
      col,
      row,
      sgr: programMouseState.sgr,
      shift: ev.shiftKey,
      alt: ev.altKey,
      ctrl: ev.ctrlKey,
    });
    sendTerminalInput(ws, liveTerm.stream, seq.repeat(wheel.steps));
    return false;
  });

  // xterm never sees the program's mouse tracking (so drag-to-select works), so it reports no clicks either:
  // a plain left click is reported here, or Claude Code's clickable controls ("Jump to bottom") do nothing.
  // Listeners sit on xterm's own element, so they go with this terminal when it is disposed.
  const termEl = term.element;
  let pressAt: { x: number; y: number } | null = null;
  termEl?.addEventListener("mousedown", (ev) => {
    pressAt = ev.button === 0 ? { x: ev.clientX, y: ev.clientY } : null;
  });
  termEl?.addEventListener("mouseup", (ev) => {
    const press = pressAt;
    pressAt = null;
    if (!press || !liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused || ws.readyState !== WebSocket.OPEN) return;
    const screen = termEl.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return;
    const rect = screen.getBoundingClientRect();
    const forward = shouldForwardClick({
      button: ev.button,
      trusted: ev.isTrusted,
      shiftKey: ev.shiftKey,
      trackingActive: isMouseTrackingActive(programMouseState),
      insideScreen: press.x >= rect.left && press.x < rect.right && press.y >= rect.top && press.y < rect.bottom,
      movedPx: Math.hypot(ev.clientX - press.x, ev.clientY - press.y),
      hasSelection: term.hasSelection(),
      // xterm marks the element it hovers a link on; a click there opens the file, not the program.
      onLink: termEl.classList.contains("xterm-cursor-pointer") || termEl.querySelector(".xterm-cursor-pointer") !== null,
    });
    if (!forward) return;
    const { col, row } = computeMouseCell(press.x, press.y, rect, term.cols, term.rows);
    sendTerminalInput(ws, liveTerm.stream, encodeMouseClickSequence({ col, row, sgr: programMouseState.sgr, alt: ev.altKey, ctrl: ev.ctrlKey }));
  });

  const proposed =
    workspaceTab === "terminal" && termBox.clientWidth >= 20 && termBox.clientHeight >= 20
      ? fit.proposeDimensions()
      : null;
  const initialMine: TermGrid =
    proposed &&
    Number.isInteger(proposed.cols) &&
    Number.isInteger(proposed.rows) &&
    proposed.cols >= 2 &&
    proposed.rows >= 2
      ? { cols: proposed.cols, rows: proposed.rows }
      : { cols: 60, rows: 24 };
  term.resize(initialMine.cols, initialMine.rows);

  const wsUrl = `ws://${hostForUrl(state.settings.host)}:${state.settings.port}/chrome/terminal/${encodeURIComponent(session.target)}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  const observer = new ResizeObserver(() => {
    if (!liveTerm || liveTerm.ws !== ws) return;
    if (liveTerm.fitTimer) clearTimeout(liveTerm.fitTimer);
    liveTerm.fitTimer = setTimeout(() => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      liveTerm.fitTimer = null;
      refitLiveTerminal(false);
    }, 60);
  });
  observer.observe(termBox);

  liveTerm = {
    sessionKey: session.key,
    target: session.target,
    label,
    term,
    fit,
    ws,
    stream: 0,
    mine: { cols: initialMine.cols, rows: initialMine.rows },
    grid: null,
    pendingResize: null,
    pendingResizeTimer: null,
    paused: true,
    detached: false,
    autoReconnectBlocked: false,
    canReconnect: false,
    statusMessage: `Connecting to ${label}…`,
    statusTone: "info",
    pendingCredit: 0,
    creditTimer: null,
    fitTimer: null,
    observer,
  };
  term.options.disableStdin = true;
  updateTermStatus();

  const ta = term.textarea;
  if (ta) {
    // Disable browser autocorrect/autocapitalize/autocomplete/spellcheck so Chrome never rewrites typed terminal input.
    ta.setAttribute("autocorrect", "off");
    ta.setAttribute("autocapitalize", "off");
    ta.setAttribute("autocomplete", "off");
    ta.setAttribute("spellcheck", "false");
    ta.addEventListener("focus", () => {
      if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused) return;
      sendTermJson(ws, { type: "focus", focused: true });
      const desired = measureMine();
      if (desired) liveTerm.mine = desired;
      if (shouldSendTermResize(liveTerm.grid, liveTerm.mine, liveTerm.pendingResize)) {
        takeTermSize();
      }
    });
    ta.addEventListener("blur", () => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      sendTermJson(ws, { type: "focus", focused: false });
    });
  }

  const ack = (stream: number, bytes: number) => {
    if (!liveTerm || liveTerm.ws !== ws || liveTerm.stream !== stream) return;
    liveTerm.pendingCredit += bytes;
    if (liveTerm.creditTimer) return;
    liveTerm.creditTimer = setTimeout(() => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      liveTerm.creditTimer = null;
      if (liveTerm.pendingCredit > 0) {
        sendTermJson(ws, { type: "credit", stream: liveTerm.stream, bytes: liveTerm.pendingCredit });
      }
      liveTerm.pendingCredit = 0;
    }, 10);
  };

  ws.addEventListener("open", () => {
    if (!liveTerm || liveTerm.ws !== ws || !state) return;
    const measured = measureMine() ?? initialMine;
    liveTerm.mine = measured;
    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    const cell =
      screen && term.cols && term.rows
        ? [Math.round(screen.clientWidth / term.cols), Math.round(screen.clientHeight / term.rows)]
        : null;
    const shown = resolveTermTheme(termThemeId);
    sendTermJson(ws, {
      type: "hold",
      token: state.settings.token,
      cols: measured.cols,
      rows: measured.rows,
      display: {
        fg: shown.foreground,
        bg: shown.background,
        cursor: shown.cursor,
        cell: cell && cell[0] > 0 && cell[1] > 0 ? cell : null,
      },
    });
  });

  ws.addEventListener("message", (ev) => {
    if (!liveTerm || liveTerm.ws !== ws) return;
    if (typeof ev.data !== "string") {
      const u8 = new Uint8Array(ev.data as ArrayBuffer);
      const st = liveTerm.stream;
      const filtered = filterTerminalOutputChunk(mouseStreamFilter, programMouseState, u8);
      if (filtered.length > 0) {
        term.write(filtered, () => ack(st, u8.length));
      } else {
        ack(st, u8.length);
      }
      return;
    }
    try {
      const m = JSON.parse(ev.data) as { kind: string; stream?: number; cols?: number; rows?: number; why?: string };
      if (m.kind === "attached" && typeof m.stream === "number") {
        // Fresh paint follows on the new stream; reset stale buffer & tracked mouse modes if reattaching.
        if (liveTerm.stream) {
          resetProgramMouseState(programMouseState);
          resetMouseModeStreamFilter(mouseStreamFilter);
          wheelAcc.remainder = 0;
          term.reset();
        }
        resetTermReconnectBackoff(liveTerm.sessionKey);
        clearPendingTermResize();
        liveTerm.stream = m.stream;
        liveTerm.pendingCredit = 0;
        liveTerm.paused = false;
        liveTerm.autoReconnectBlocked = false;
        liveTerm.canReconnect = false;
        liveTerm.statusMessage = null;
        liveTerm.grid = null;
        term.options.disableStdin = false;
        // Hide the "Connecting…" status strip BEFORE measuring so we get our exact full height.
        updateTermStatus();
        const measured = measureMine();
        if (measured) liveTerm.mine = measured;
        // Match Herdr's reported PTY grid FIRST so the immediate initial paint renders at its exact columns/rows.
        if (typeof m.cols === "number" && typeof m.rows === "number" && m.cols >= 2 && m.rows >= 2) {
          liveTerm.grid = { cols: m.cols, rows: m.rows };
          if (term.cols !== m.cols || term.rows !== m.rows) {
            term.resize(m.cols, m.rows);
          }
        }
        // Claim our fitted grid if it differs (waiting for Herdr's `{ kind: "size" }` to resize local xterm in lockstep).
        if (shouldSendTermResize(liveTerm.grid, liveTerm.mine, null)) {
          takeTermSize();
        } else {
          if (ws.readyState === WebSocket.OPEN) {
            sendTermJson(ws, { type: "focus", focused: true });
          }
          updateTermStatus();
        }
      } else if (m.kind === "size" && typeof m.cols === "number" && typeof m.rows === "number") {
        clearPendingTermResize();
        followTermGrid(m.cols, m.rows);
      } else if (m.kind === "waiting") {
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.canReconnect = false;
        liveTerm.statusMessage =
          m.why === "lost"
            ? "Program lost — Herdr is starting a new shell…"
            : "Herdr went away — reconnecting…";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      } else if (m.kind === "dropped") {
        liveTerm.canReconnect = false;
        liveTerm.statusMessage = "Keys dropped while terminal changed — type again.";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      } else if (m.kind === "refused") {
        clearTermReconnectTimer();
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.autoReconnectBlocked = true;
        liveTerm.canReconnect = true;
        liveTerm.statusMessage = `Refused: ${m.why ?? "couldn't attach"}`;
        liveTerm.statusTone = "error";
        updateTermStatus();
      } else if (m.kind === "ended") {
        clearTermReconnectTimer();
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.autoReconnectBlocked = true;
        liveTerm.canReconnect = true;
        liveTerm.statusMessage = "Session ended.";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      }
    } catch {
      // Ignore malformed JSON.
    }
  });

  ws.addEventListener("close", () => {
    if (!liveTerm || liveTerm.ws !== ws || liveTerm.detached) return;
    liveTerm.paused = true;
    term.options.disableStdin = true;
    liveTerm.canReconnect = true;
    if (liveTerm.autoReconnectBlocked) {
      updateTermStatus();
      return;
    }
    if (termReconnectSessionKey !== liveTerm.sessionKey) {
      termReconnectSessionKey = liveTerm.sessionKey;
      termReconnectAttempt = 0;
    }
    liveTerm.statusMessage = "Terminal disconnected — reconnecting…";
    liveTerm.statusTone = termReconnectStatusTone(termReconnectAttempt);
    scheduleTermReconnect({ ...session, key: liveTerm.sessionKey });
    updateTermStatus();
  });

  term.onData((data) => {
    if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused || ws.readyState !== WebSocket.OPEN) return;
    if (isSyntheticTermReport(data)) return;
    sendTerminalInput(ws, liveTerm.stream, data);
  });
}

// ── Searchable Herdr session picker ─────────────────────────────────────────

function openSessionMenu(): void {
  if (menuOpen) return;
  if (harnessModal && isHarnessModalBusy(harnessModal)) return;
  closeHarnessModal(false);
  menuOpen = true;
  menuQuery = "";
  menuActiveKey = null;
  menuFooterMode = "none";
  sessionSearch.value = "";
  sessionMenu.hidden = false;
  sessionTrigger.setAttribute("aria-expanded", "true");
  renderSessionMenu();
  requestAnimationFrame(() => sessionSearch.focus());
}

function closeSessionMenu(restoreFocus = false): void {
  if (!menuOpen) return;
  menuOpen = false;
  menuFooterMode = "none";
  sessionMenu.hidden = true;
  sessionTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) sessionTrigger.focus();
}

function syncProjectSelectOptions(
  selectEl: HTMLSelectElement,
  projects: readonly ChromeProjectSummary[],
  desired: string | null,
): string {
  const names = projects.map((p) => p.name);
  const existing = Array.from(selectEl.options).map((o) => o.value);
  const changed = names.length !== existing.length || names.some((n, i) => n !== existing[i]);
  if (changed) {
    selectEl.innerHTML = "";
    for (const p of projects) {
      const opt = document.createElement("option");
      opt.value = p.name;
      opt.textContent = p.name;
      selectEl.appendChild(opt);
    }
  }
  const resolved = desired && names.includes(desired) ? desired : (names[0] ?? "");
  if (resolved && selectEl.value !== resolved && document.activeElement !== selectEl) {
    selectEl.value = resolved;
  }
  return selectEl.value || resolved;
}

function requestStartOrchestrator(project: string): void {
  const clean = project.trim();
  if (!state || state.connection !== "connected" || !clean || pendingOrchStart !== null) return;
  const requestId = `orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingOrchStart = { requestId, project: clean };
  selectedOrchProject = clean;
  closeSessionMenu(false);
  render();
  const bindTab = state.activeTab && state.activeTabAllowed ? state.activeTab : null;
  post({
    type: "ORCHESTRATOR_START",
    requestId,
    project: clean,
    ...(bindTab ? { tabId: bindTab.tabId, url: bindTab.url, title: bindTab.title } : {}),
  });
}

function requestLaunchTerminal(machine: string | null, choice: "shell" | HarnessId): void {
  if (!state || state.connection !== "connected" || pendingTermLaunch !== null) return;
  const requestId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const mode: "shell" | "agent" = choice === "shell" ? "shell" : "agent";
  const enableHarness = mode === "agent" && menuTermHarnessEl.checked;
  pendingTermLaunch = { requestId, machine, mode: choice };
  closeSessionMenu(false);
  render();
  const bindTab = state.activeTab && state.activeTabAllowed ? state.activeTab : null;
  post({
    type: "TERMINAL_LAUNCH",
    requestId,
    machine,
    mode,
    ...(mode === "agent" ? { harness: choice as HarnessId } : {}),
    ...(enableHarness ? { enableHarness: true } : {}),
    ...(bindTab ? { tabId: bindTab.tabId, url: bindTab.url, title: bindTab.title } : {}),
  });
}

function syncLaunchMachineOptions(): void {
  const tb = state?.terminalBackend ?? null;
  const homeHost = tb?.daemon?.homeHost?.trim() || "Home";
  const remoteMachines = tb?.capabilities.machines
    ? (tb.machines ?? []).filter((m) => !m.home)
    : [];

  const desired: { value: string; label: string; disabled: boolean }[] = [
    { value: "", label: `Home (${homeHost})`, disabled: false },
    ...remoteMachines.map((m) => ({
      value: m.name,
      label: m.state === "connected" ? m.name : `${m.name} (${formatMachineStateLabel(m.state)})`,
      disabled: m.state !== "connected",
    })),
  ];

  const existing = Array.from(menuTermMachineEl.options).map((o) => `${o.value}|${o.textContent}|${o.disabled}`);
  const nextSig = desired.map((d) => `${d.value}|${d.label}|${d.disabled}`);
  if (existing.length !== nextSig.length || existing.some((v, i) => v !== nextSig[i])) {
    menuTermMachineEl.innerHTML = "";
    for (const d of desired) {
      const opt = document.createElement("option");
      opt.value = d.value;
      opt.textContent = d.label;
      opt.disabled = d.disabled;
      menuTermMachineEl.appendChild(opt);
    }
  }

  const stillValid = desired.some((d) => d.value === selectedLaunchMachine && !d.disabled);
  if (!stillValid) selectedLaunchMachine = "";
  if (document.activeElement !== menuTermMachineEl) {
    menuTermMachineEl.value = selectedLaunchMachine;
  }
}

function renderMenuFooter(): void {
  if (!state) return;
  const connected = state.connection === "connected";
  const projects = state.projects ?? [];
  const canLaunchTerm = connected && (state.terminalBackend ? Boolean(state.terminalBackend.capabilities.attach) : true);
  const canLaunchOrch = connected && projects.length > 0;

  menuFootEl.hidden = !canLaunchTerm && !canLaunchOrch;
  if (!canLaunchTerm && !canLaunchOrch) return;

  if (menuFooterMode === "term" && !canLaunchTerm) menuFooterMode = "none";
  if (menuFooterMode === "orch" && !canLaunchOrch) menuFooterMode = "none";

  menuFootActionsEl.hidden = menuFooterMode !== "none";
  menuTermToggleBtn.hidden = !canLaunchTerm;
  menuOrchToggleBtn.hidden = !canLaunchOrch;
  menuTermFormEl.hidden = menuFooterMode !== "term";
  menuOrchFormEl.hidden = menuFooterMode !== "orch";

  if (menuFooterMode === "term") {
    syncLaunchMachineOptions();
    if (document.activeElement !== menuTermModeEl) {
      menuTermModeEl.value = selectedLaunchMode;
    }
    const busy = pendingTermLaunch !== null;
    const isAgentMode = selectedLaunchMode !== "shell";
    menuTermHarnessWrapEl.hidden = !isAgentMode;
    if (document.activeElement !== menuTermHarnessEl) {
      menuTermHarnessEl.checked = launchEnableHarness;
    }
    menuTermHarnessEl.disabled = busy;
    menuTermMachineEl.disabled = busy;
    menuTermModeEl.disabled = busy;
    menuTermGoBtn.disabled = busy;
    menuTermGoBtn.textContent = busy ? "Launching…" : "Launch";
    return;
  }

  if (menuFooterMode === "orch") {
    const chosen = syncProjectSelectOptions(menuOrchSelectEl, projects, selectedOrchProject);
    const liveOrch = findProjectOrchestrator(state.sessions, chosen);
    const busy = pendingOrchStart !== null;
    menuOrchSelectEl.disabled = busy;
    menuOrchGoBtn.disabled = busy || !chosen;
    menuOrchGoBtn.textContent = busy ? "Starting…" : liveOrch ? "Attach" : "Start";
  }
}

/**
 * His pick: it follows him to every tab with no session of its own, and a
 * workspace tab keeps it as its own (the background binds it on the hub).
 * Mirrored into the state at once, so the next render shows it before the
 * background's snapshot comes back.
 */
function chooseSession(key: string): void {
  if (harnessModal && !isHarnessModalBusy(harnessModal) && !harnessModal.briefSending) {
    closeHarnessModal(false);
  }
  chosenSessionKey = key;
  closeSessionMenu(false);
  if (!state) return;
  state.selectedSessionKey = key;
  const tab = state.activeTab;
  if (tab && state.activeTabAllowed) {
    state.tabSessions = { ...(state.tabSessions ?? {}), [tab.tabId]: key };
    state.preferredSessions = { ...state.preferredSessions, [new URL(tab.url).origin]: key };
    state.bindings = [
      ...state.bindings.filter((b) => b.tabId !== tab.tabId),
      { tabId: tab.tabId, sessionKey: key, boundBy: "user", boundAt: Date.now(), url: tab.url, title: tab.title },
    ];
  }
  post(tab ? { type: "SESSION_BIND", tabId: tab.tabId, sessionKey: key, url: tab.url, title: tab.title } : { type: "SESSION_SELECT", sessionKey: key });
  render();
}

function renderSessionMenu(): void {
  if (!state) return;
  const ticketBySlug = new Map((state.tickets ?? []).map((t) => [t.slug, t]));
  const isBackingDraft = (s: ChromeSessionSummary): boolean =>
    Boolean(s.ticketSlug && isBackingDraftTicket(ticketBySlug.get(s.ticketSlug) ?? null, s));
  const groups = groupAndFilterSessions(state.sessions, menuQuery, { isBackingDraft });
  flatMenuSessions = groups.flatMap((g) => g.items);
  // Pin the initial/fallback selection by session key so a live urgency re-sort never swaps the row under Enter.
  if (!menuActiveKey || !flatMenuSessions.some((s) => s.key === menuActiveKey)) {
    menuActiveKey = flatMenuSessions[0]?.key ?? null;
  }
  const activeIdx = activeMenuIndex();

  sessionListEl.innerHTML = "";
  if (flatMenuSessions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "session-empty";
    empty.textContent = state.sessions.length === 0 ? "No live sessions found." : `No sessions match “${menuQuery}”.`;
    sessionListEl.appendChild(empty);
    renderMenuFooter();
    return;
  }

  let idx = 0;
  for (const group of groups) {
    const heading = document.createElement("div");
    heading.className = "session-group-label";
    heading.dataset.group = group.kind;
    heading.textContent = group.label;
    sessionListEl.appendChild(heading);

    for (const s of group.items) {
      const optionIdx = idx++;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "session-opt";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(s.key === chosenSessionKey));
      btn.dataset.active = String(optionIdx === activeIdx);
      btn.dataset.sessionKey = s.key;
      btn.title = `${sessionTitle(s)}\n${s.where ? `${s.where}\n` : ""}${s.folder} (${s.machine})`;

      const top = document.createElement("div");
      top.className = "session-opt-top";

      const isShell = isPlainShellSession(s);
      const displayState = isShell && s.status === "unknown" ? "live" : s.status;

      const dot = document.createElement("span");
      dot.className = "status-dot";
      dot.dataset.state = displayState === "live" ? "idle" : displayState;

      const title = document.createElement("span");
      title.className = "session-opt-title";
      title.textContent = sessionTitle(s);

      const st = document.createElement("span");
      st.className = "session-opt-state";
      st.dataset.state = displayState;
      st.textContent = displayState;

      top.appendChild(dot);

      const badgeKind = sessionBadgeKind(s);
      if (badgeKind === "orch") {
        const badge = document.createElement("span");
        badge.className = "orch-badge";
        badge.textContent = "ORCH";
        top.appendChild(badge);
      } else if (badgeKind === "auth") {
        const badge = document.createElement("span");
        badge.className = "shell-badge";
        badge.dataset.kind = "auth";
        badge.textContent = "AUTH";
        top.appendChild(badge);
      } else if (badgeKind === "shell") {
        const badge = document.createElement("span");
        badge.className = "shell-badge";
        badge.textContent = "SHELL";
        top.appendChild(badge);
      }

      top.append(title);
      if (s.ticketSlug && !isBackingDraft(s)) {
        const ticketBadge = document.createElement("span");
        ticketBadge.className = "ticket-badge";
        ticketBadge.textContent = s.ticketSlug;
        ticketBadge.title = s.ticketTitle ? `${s.ticketSlug} · ${s.ticketTitle}` : s.ticketSlug;
        top.appendChild(ticketBadge);
      }
      top.append(st);

      const sub = document.createElement("div");
      sub.className = "session-opt-sub";

      const subText = document.createElement("span");
      subText.className = "session-opt-sub-text";
      subText.textContent = sessionSubtitle(s);

      sub.insertAdjacentHTML("afterbegin", sessionMachineIcon(s, false));
      sub.append(subText);

      const lineage = lineageBadgesHtml({
        kind: s.lineageKind,
        label: s.lineageLabel,
        orchestratorGone: s.orchestratorGone,
        compact: true,
      });
      if (lineage.text) {
        const lineageRow = document.createElement("div");
        lineageRow.className = "session-opt-lineage";
        lineageRow.innerHTML = lineage.text;
        btn.append(top, sub, lineageRow);
      } else {
        btn.append(top, sub);
      }
      btn.addEventListener("mouseenter", () => {
        menuActiveKey = s.key;
        updateMenuHighlight();
      });
      btn.addEventListener("click", () => chooseSession(s.key));
      sessionListEl.appendChild(btn);
    }
  }
  renderMenuFooter();
}

/** Where the highlighted row is in the menu: his highlighted session's place, else the first row's. */
function activeMenuIndex(): number {
  return Math.max(0, flatMenuSessions.findIndex((s) => s.key === menuActiveKey));
}

function updateMenuHighlight(): void {
  const activeIdx = activeMenuIndex();
  const buttons = sessionListEl.querySelectorAll<HTMLButtonElement>(".session-opt");
  buttons.forEach((b, i) => {
    const active = i === activeIdx;
    b.dataset.active = String(active);
    if (active) b.scrollIntoView({ block: "nearest" });
  });
}

// ── Settings rendering (Saved Hubs + Capability-driven Terminal Backend) ────

function renderSavedHubs(): void {
  if (!state) return;
  hubSaveFormEl.hidden = !hubSaveFormOpen;
  hubSaveToggleBtn.hidden = hubSaveFormOpen;
  hubsCountEl.textContent = String(savedHubs.length);
  savedHubsEmptyEl.hidden = savedHubs.length > 0;
  savedHubsListEl.innerHTML = "";

  const activeHub = findMatchingSavedHub(savedHubs, state.settings);
  for (const hub of savedHubs) {
    const isActive =
      activeHub?.id === hub.id &&
      hub.host.toLowerCase() === state.settings.host.toLowerCase() &&
      hub.port === state.settings.port &&
      hub.token === state.settings.token;

    const row = document.createElement("div");
    row.className = "hub-row";
    row.dataset.hubId = hub.id;
    row.dataset.active = String(isActive);

    const info = document.createElement("div");
    info.className = "hub-info";

    const titleLine = document.createElement("div");
    titleLine.className = "hub-title-line";

    const nameEl = document.createElement("span");
    nameEl.className = "hub-name";
    nameEl.textContent = hub.name;
    nameEl.title = hub.name;
    titleLine.appendChild(nameEl);

    if (isActive) {
      const tag = document.createElement("span");
      tag.className = "hub-active-tag";
      tag.textContent = state.connection === "connected" ? "Active" : "Selected";
      titleLine.appendChild(tag);
    }

    const addrEl = document.createElement("span");
    addrEl.className = "hub-addr";
    addrEl.textContent = `${hub.host}:${hub.port}`;
    addrEl.title = `${hub.host}:${hub.port}`;

    info.append(titleLine, addrEl);

    const actions = document.createElement("div");
    actions.className = "hub-actions";

    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = isActive ? "dk-btn ghost sm" : "dk-btn primary sm";
    switchBtn.textContent = isActive && state.connection === "connected" ? "Live" : "Connect";
    switchBtn.disabled = isActive && state.connection === "connected";
    switchBtn.dataset.hubConnect = hub.id;
    switchBtn.addEventListener("click", async () => {
      hubFieldsSaved(hub.host, hub.port);
      tokenInput.value = hub.token;
      await ensureHostPermission(lanHostGrant(hub.host));
      post({ type: "SETTINGS_SAVE", settings: { host: hub.host, port: hub.port, token: hub.token } });
      showToast("info", `Connecting to ${hub.name} (${hub.host}:${hub.port})…`);
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "dk-btn danger-ghost sm";
    removeBtn.textContent = "×";
    removeBtn.title = `Remove ${hub.name}`;
    removeBtn.setAttribute("aria-label", `Remove hub ${hub.name}`);
    removeBtn.dataset.hubRemove = hub.id;
    removeBtn.addEventListener("click", () => {
      savedHubs = removeSavedHub(savedHubs, hub.id);
      saveHubsToStorage();
      renderSavedHubs();
      showToast("info", `Removed saved hub ${hub.name}.`);
    });

    actions.append(switchBtn, removeBtn);
    row.append(info, actions);
    savedHubsListEl.appendChild(row);
  }
}

function requestDaemonAction(action: "start" | "restart"): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `daemon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = {
    requestId,
    kind: "daemon",
    label: action === "restart" ? "Restarting daemon…" : "Starting daemon…",
  };
  daemonFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_DAEMON", requestId, action });
}

function requestAddMachine(interactive: boolean, override?: { target: string; name?: string }): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const target = (override?.target ?? machineTargetInput.value).trim();
  const name = (override?.name ?? machineNameInput.value).trim() || undefined;
  if (!target) {
    machinesFeedback = { tone: "error", text: 'Enter an SSH target first (e.g. "user@192.168.0.10" or "vps").' };
    renderTerminalBackend();
    machineTargetInput.focus();
    return;
  }
  const requestId = `madd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = {
    requestId,
    kind: "machine.add",
    label: interactive ? `Opening interactive terminal for ${name ?? target}…` : `Adding ${name ?? target}…`,
    target,
    name,
  };
  machineAddNeedsAuth = null;
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_ADD", requestId, target, ...(name ? { name } : {}), ...(interactive ? { interactive: true } : {}) });
}

function requestMachineLogin(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mlogin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.login", label: `Opening SSH login for ${name}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_LOGIN", requestId, name });
}

function requestMachineUpdate(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mupd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.update", label: `Updating Herdr Core on ${name}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_UPDATE", requestId, name });
}

function requestMachineRename(name: string, nextName: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const cleanNext = nextName.trim();
  if (!cleanNext || cleanNext === name) {
    renamingMachine = null;
    renameDraft = "";
    lastMachinesRenderKey = "";
    renderTerminalBackend();
    return;
  }
  const requestId = `mren-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.rename", label: `Renaming ${name} → ${cleanNext}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_RENAME", requestId, name, nextName: cleanNext });
}

function requestMachineRemove(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mrm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.remove", label: `Removing ${name}…`, name };
  confirmRemoveMachine = null;
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_REMOVE", requestId, name });
}

// ── Settings: the terminal backend new runs start in (backend-choice.ts) ─────

/** His choice on its way to the hub; the switch waits for it. */
let backendSaving: ChromeSelectableBackend | null = null;
let backendSwitchMarkup = "";
/** A press under way on the switch: a redraw now would pull the button from under it before its click lands. */
let backendSwitchPressed = false;
let backendSwitchDeferred = false;
const backendSwitchFocus = createFocusKeeper(["data-backend-select"]);

/** The switch drawn again when what it shows changed, his focus kept on the option he was on (held while it saves). */
function renderBackendSwitch(tb: ChromeTerminalBackendInfo | null, connected: boolean): void {
  const markup = backendSwitchHtml(tb, backendSaving, connected)?.text ?? "";
  backendChoiceEl.hidden = markup === "";
  if (markup === backendSwitchMarkup) return;
  if (backendSwitchPressed) {
    backendSwitchDeferred = true;
    return;
  }
  backendSwitchDeferred = false;
  backendSwitchFocus.note(backendSwitchHostEl);
  backendSwitchMarkup = markup;
  backendSwitchHostEl.innerHTML = markup;
  backendSwitchFocus.restore(backendSwitchHostEl, backendSaving !== null);
}

/** His press on the switch: sent, the switch held until the hub answers; the capability chips follow the backend chosen. */
async function switchBackend(backend: ChromeSelectableBackend): Promise<void> {
  if (backendSaving || state?.connection !== "connected") return;
  backendSaving = backend;
  render();
  const notice = await chooseBackend(askHub, backend);
  backendSaving = null;
  showToast(notice.tone, notice.text);
  render();
}

backendSwitchHostEl.addEventListener("click", (e) => {
  const backend = pressedBackend(e.target instanceof Element ? e.target : null, state?.terminalBackend ?? null);
  if (backend) void switchBackend(backend);
});
backendSwitchHostEl.addEventListener("pointerdown", () => {
  backendSwitchPressed = true;
});
const onBackendSwitchRelease = () => {
  if (!backendSwitchPressed) return;
  backendSwitchPressed = false;
  // After the click that ends the press has landed on the button it was on.
  if (backendSwitchDeferred) setTimeout(() => !backendSwitchPressed && render(), 0);
};
window.addEventListener("pointerup", onBackendSwitchRelease);
window.addEventListener("pointercancel", onBackendSwitchRelease);

function renderTerminalBackend(): void {
  if (!state) return;
  const connected = state.connection === "connected";
  const tb = connected ? state.terminalBackend ?? null : null;
  backendRefreshBtn.hidden = !connected;

  if (!tb) {
    backendEmptyEl.hidden = false;
    backendEmptyEl.textContent = connected
      ? "This hub did not advertise terminal backend details."
      : "Connect to a cuddy hub to inspect its terminal backend and advertised capabilities.";
    backendBodyEl.hidden = true;
    lastMachinesRenderKey = "";
    renderBackendSwitch(null, connected);
    return;
  }

  backendEmptyEl.hidden = true;
  backendBodyEl.hidden = false;

  backendLabelEl.textContent = tb.label;
  if (tb.version) {
    backendVersionEl.textContent = tb.version.startsWith("v") ? tb.version : `v${tb.version}`;
    backendVersionEl.hidden = false;
  } else {
    backendVersionEl.hidden = true;
  }
  backendIdEl.textContent = tb.id;

  backendCapsEl.innerHTML = "";
  for (const [key, label] of CAPABILITY_LABELS) {
    const chip = document.createElement("span");
    chip.className = "cap-chip";
    chip.dataset.cap = key;
    chip.dataset.supported = String(Boolean(tb.capabilities[key]));
    chip.textContent = label;
    backendCapsEl.appendChild(chip);
  }
  const note = backendNote(tb);
  backendNoteEl.hidden = note === null;
  backendNoteEl.textContent = note ?? "";
  renderBackendSwitch(tb, connected);

  const busy = pendingBackendAction !== null;

  // Gracefully hide Daemon section when the active backend reports daemonControl: false.
  const showDaemon = Boolean(tb.capabilities.daemonControl);
  backendDaemonEl.hidden = !showDaemon;
  if (showDaemon) {
    const running = Boolean(tb.daemon?.running);
    daemonPillEl.dataset.running = String(running);
    daemonStatusTextEl.textContent = tb.daemon ? (running ? "Running" : "Stopped") : "Unknown";
    const hostVal = tb.daemon?.homeHost?.trim() || "";
    daemonHostRowEl.hidden = !hostVal;
    daemonHostEl.textContent = hostVal;
    const detailVal = tb.daemon?.detail?.trim() || "";
    daemonDetailRowEl.hidden = !detailVal;
    daemonDetailEl.textContent = detailVal;

    const nextAction: "start" | "restart" = running ? "restart" : "start";
    daemonActionBtn.dataset.daemonAction = nextAction;
    daemonActionBtn.disabled = busy;
    daemonActionBtn.textContent =
      busy && pendingBackendAction?.kind === "daemon"
        ? pendingBackendAction.label
        : running
          ? "Restart Daemon"
          : "Start Daemon";

    if (daemonFeedback) {
      daemonFeedbackEl.hidden = false;
      daemonFeedbackEl.dataset.tone = daemonFeedback.tone;
      daemonFeedbackEl.textContent = daemonFeedback.text;
    } else {
      daemonFeedbackEl.hidden = true;
    }
  }

  // Gracefully hide Machines section when the active backend reports machines: false.
  const showMachines = Boolean(tb.capabilities.machines);
  const canManageHosts = Boolean(tb.capabilities.manageHosts);
  backendMachinesEl.hidden = !showMachines;
  if (!showMachines) {
    machineAddToggleBtn.hidden = true;
    machineAddFormEl.hidden = true;
    machineAddOpen = false;
    machineAddNeedsAuth = null;
    renamingMachine = null;
    confirmRemoveMachine = null;
    lastMachinesRenderKey = "";
  }
  if (showMachines) {
    const list = tb.machines ?? [];
    machinesCountEl.textContent = String(list.length);
    machinesEmptyEl.hidden = list.length > 0;

    if (!canManageHosts) {
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      renamingMachine = null;
      confirmRemoveMachine = null;
    }
    machineAddToggleBtn.hidden = !canManageHosts || machineAddOpen;
    machineAddToggleBtn.disabled = busy;
    machineAddFormEl.hidden = !canManageHosts || !machineAddOpen;

    if (canManageHosts && machineAddOpen) {
      machineTargetInput.disabled = busy;
      machineNameInput.disabled = busy;
      machineAddSubmitBtn.disabled = busy;
      machineAddInteractiveBtn.disabled = busy;
      machineAddCancelBtn.disabled = busy;
      machineAddSubmitBtn.textContent = busy && pendingBackendAction?.kind === "machine.add" ? "Adding…" : "Add";
      if (machineAddNeedsAuth) {
        machineAddAuthBox.hidden = false;
        machineAddAuthMsg.textContent = machineAddNeedsAuth.message;
        machineAddOpenTermBtn.disabled = busy;
      } else {
        machineAddAuthBox.hidden = true;
      }
    }

    if (machinesFeedback) {
      machinesFeedbackEl.hidden = false;
      machinesFeedbackEl.dataset.tone = machinesFeedback.tone;
      machinesFeedbackEl.textContent = machinesFeedback.text;
    } else {
      machinesFeedbackEl.hidden = true;
    }

    const machinesKey = JSON.stringify({
      canManageHosts,
      busyKind: pendingBackendAction?.kind ?? null,
      busyName: pendingBackendAction?.name ?? null,
      renamingMachine,
      confirmRemoveMachine,
      list: list.map((m) => [m.name, m.state, m.host ?? "", m.target ?? "", m.version ?? "", Boolean(m.home)]),
    });
    if (machinesKey === lastMachinesRenderKey) return;
    lastMachinesRenderKey = machinesKey;

    machinesListEl.innerHTML = "";
    let focusRenameInput: HTMLInputElement | null = null;

    for (const m of list) {
      const row = document.createElement("div");
      row.className = "machine-row";
      row.dataset.machineName = m.name;

      const topLine = document.createElement("div");
      topLine.className = "machine-row-top";

      const info = document.createElement("div");
      info.className = "machine-info";

      const titleLine = document.createElement("div");
      titleLine.className = "machine-title-line";
      const nameEl = document.createElement("span");
      nameEl.className = "machine-name";
      nameEl.textContent = m.name;
      titleLine.appendChild(nameEl);
      if (m.home) {
        const homeTag = document.createElement("span");
        homeTag.className = "machine-home-tag";
        homeTag.textContent = "Home";
        titleLine.appendChild(homeTag);
      }

      const metaParts: string[] = [];
      if (m.target) metaParts.push(m.target);
      if (m.host && m.host !== m.name) metaParts.push(m.host);
      if (m.version) metaParts.push(m.version.startsWith("v") ? m.version : `v${m.version}`);
      if (metaParts.length > 0) {
        const metaEl = document.createElement("span");
        metaEl.className = "machine-meta";
        metaEl.textContent = metaParts.join(" · ");
        metaEl.title = metaEl.textContent;
        info.append(titleLine, metaEl);
      } else {
        info.append(titleLine);
      }

      const badge = document.createElement("span");
      badge.className = "machine-state";
      badge.dataset.state = m.state;
      badge.textContent = formatMachineStateLabel(m.state);

      topLine.append(info, badge);
      row.appendChild(topLine);

      if (canManageHosts && !m.home) {
        if (renamingMachine === m.name) {
          const renameForm = document.createElement("div");
          renameForm.className = "machine-rename-form";

          const input = document.createElement("input");
          input.type = "text";
          input.className = "dk-input machine-rename-input";
          input.value = renameDraft || m.name;
          input.placeholder = "New host name";
          input.autocomplete = "off";
          input.spellcheck = false;
          input.disabled = busy;
          input.dataset.machineRenameInput = m.name;
          input.addEventListener("input", () => {
            renameDraft = input.value;
          });
          input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              requestMachineRename(m.name, input.value);
            } else if (e.key === "Escape") {
              e.preventDefault();
              renamingMachine = null;
              renameDraft = "";
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            }
          });

          const saveBtn = document.createElement("button");
          saveBtn.type = "button";
          saveBtn.className = "dk-btn primary xs";
          saveBtn.textContent = "Save";
          saveBtn.disabled = busy;
          saveBtn.dataset.machineRenameSave = m.name;
          saveBtn.addEventListener("click", () => requestMachineRename(m.name, input.value));

          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "dk-btn ghost xs";
          cancelBtn.textContent = "Cancel";
          cancelBtn.disabled = busy;
          cancelBtn.addEventListener("click", () => {
            renamingMachine = null;
            renameDraft = "";
            lastMachinesRenderKey = "";
            renderTerminalBackend();
          });

          renameForm.append(input, saveBtn, cancelBtn);
          row.appendChild(renameForm);
          focusRenameInput = input;
        } else {
          const actions = document.createElement("div");
          actions.className = "machine-actions";

          const needsAttention = m.state === "needs_login" || m.state === "unreachable";
          const loginBtn = document.createElement("button");
          loginBtn.type = "button";
          loginBtn.className = needsAttention ? "dk-btn accent xs" : "dk-btn ghost xs";
          loginBtn.textContent = m.state === "unreachable" ? "Reconnect" : "Login";
          loginBtn.title = "Open interactive SSH login terminal for this host";
          loginBtn.disabled = busy;
          loginBtn.dataset.machineLogin = m.name;
          loginBtn.addEventListener("click", () => requestMachineLogin(m.name));

          const updateBtn = document.createElement("button");
          updateBtn.type = "button";
          updateBtn.className = "dk-btn ghost xs";
          updateBtn.textContent =
            busy && pendingBackendAction?.kind === "machine.update" && pendingBackendAction.name === m.name
              ? "Updating…"
              : "Update";
          updateBtn.title = "Copy local hc binary to this host and restart its core";
          updateBtn.disabled = busy;
          updateBtn.dataset.machineUpdate = m.name;
          updateBtn.addEventListener("click", () => requestMachineUpdate(m.name));

          const renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "dk-btn ghost xs";
          renameBtn.textContent = "Rename";
          renameBtn.disabled = busy;
          renameBtn.dataset.machineRename = m.name;
          renameBtn.addEventListener("click", () => {
            confirmRemoveMachine = null;
            renamingMachine = m.name;
            renameDraft = m.name;
            lastMachinesRenderKey = "";
            renderTerminalBackend();
          });

          actions.append(loginBtn, updateBtn, renameBtn);

          if (confirmRemoveMachine === m.name) {
            const confirmBtn = document.createElement("button");
            confirmBtn.type = "button";
            confirmBtn.className = "dk-btn danger-solid xs";
            confirmBtn.textContent = "Confirm?";
            confirmBtn.title = `Click again to forget ${m.name} (its running terminals stay alive)`;
            confirmBtn.disabled = busy;
            confirmBtn.dataset.machineRemoveConfirm = m.name;
            confirmBtn.addEventListener("click", () => requestMachineRemove(m.name));

            const cancelRmBtn = document.createElement("button");
            cancelRmBtn.type = "button";
            cancelRmBtn.className = "dk-btn ghost xs";
            cancelRmBtn.textContent = "Keep";
            cancelRmBtn.disabled = busy;
            cancelRmBtn.addEventListener("click", () => {
              confirmRemoveMachine = null;
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            });

            actions.append(confirmBtn, cancelRmBtn);
          } else {
            const removeBtn = document.createElement("button");
            removeBtn.type = "button";
            removeBtn.className = "dk-btn danger-ghost xs";
            removeBtn.textContent = "Remove";
            removeBtn.title = `Forget ${m.name} (requires confirmation click)`;
            removeBtn.disabled = busy;
            removeBtn.dataset.machineRemove = m.name;
            removeBtn.addEventListener("click", () => {
              renamingMachine = null;
              confirmRemoveMachine = m.name;
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            });
            actions.appendChild(removeBtn);
          }

          row.appendChild(actions);
        }
      }

      machinesListEl.appendChild(row);
    }

    if (focusRenameInput) {
      const targetEl = focusRenameInput;
      requestAnimationFrame(() => {
        targetEl.focus();
        targetEl.select();
      });
    }
  }
}

// ── Rendering ───────────────────────────────────────────────────────────────

function render(): void {
  if (!state) return;

  // Connection pill, build info & update card
  connPill.dataset.state = state.connection;
  const connText =
    state.connection === "connected"
      ? "Live"
      : state.connection === "connecting"
        ? "…"
        : state.connection === "no_token"
          ? "Token"
          : state.connection === "auth_error"
            ? "Auth"
            : "Offline";
  connLabelEl.textContent = connText;
  connPill.title = connectionTitle(state);

  settingsConnBadge.dataset.state = state.connection;
  settingsConnBadge.textContent = CONNECTION_WORD[state.connection];

  const installedLabel = formatInstalledVersion(state.clientVersion, state.clientBuildId);
  const extId = chrome.runtime?.id ?? "";
  betaTagEl.hidden = !/beta/i.test(state.clientVersion);
  buildMetaEl.textContent = installedLabel;
  buildMetaEl.title = extId ? `Installed ${installedLabel} · Extension ID: ${extId}` : `Installed ${installedLabel}`;
  extIdRowEl.hidden = !extId;
  extIdEl.textContent = extId;
  if (state.updateAvailable) {
    const targetShort = state.serverBuildId ? state.serverBuildId.slice(0, 7) : "";
    installStatusBtn.textContent = targetShort ? `Update → ${targetShort}` : "Update ready";
    installStatusBtn.dataset.state = "update";
    installStatusBtn.disabled = false;
    installStatusBtn.title = "Jump to update instructions";
  } else if (state.connection === "connected" && state.serverBuildId) {
    installStatusBtn.textContent = "Up to date";
    installStatusBtn.dataset.state = "ok";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Matches cuddy serve's latest extension build";
  } else if (state.connection === "connected") {
    installStatusBtn.textContent = "Connected";
    installStatusBtn.dataset.state = "ok";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Connected to cuddy serve";
  } else {
    installStatusBtn.textContent = "Offline";
    installStatusBtn.dataset.state = "offline";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Connect to cuddy serve to check for updates";
  }
  updateToggle.hidden = !state.updateAvailable;
  headerReloadBtn.hidden = !state.updateAvailable;
  // No hub to show until he has given a token.
  openFullTabBtn.hidden = state.connection === "no_token";
  updatePanelEl.hidden = !state.updateAvailable;
  updateUpToDateEl.hidden = !(state.connection === "connected" && Boolean(state.serverBuildId) && !state.updateAvailable);
  updateStaleEl.hidden = !reloadKeptOldBuild(state);
  autoReloadToggle.checked = state.autoReloadOnUpdate;
  if (extDirInput && document.activeElement !== extDirInput) {
    extDirInput.value = extInstallDir;
    extDirInput.placeholder = isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX;
  }
  renderExtensionCommands(state);
  updateBuildsEl.textContent = formatUpdateRange(
    state.clientVersion,
    state.clientBuildId,
    state.serverExtensionVersion,
    state.serverBuildId,
  );

  hubFields.show(hostInput, state.settings.host);
  hubFields.show(portInput, String(state.settings.port));
  if (document.activeElement !== tokenInput && !tokenInput.value && state.settings.token) {
    tokenInput.value = state.settings.token;
  }
  if (state.connection === "no_token" || state.connection === "auth_error") {
    if (autoOpenedSettingsForConn !== state.connection) {
      autoOpenedSettingsForConn = state.connection;
      if (workspaceTab !== "settings") {
        previousWorkspaceTab = workspaceTab;
        workspaceTab = "settings";
      }
    }
  } else if (state.connection === "connected") {
    autoOpenedSettingsForConn = null;
  }

  if (state.connectionError && state.connection !== "connected") {
    banner.textContent = state.connectionError;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  if (state.connection !== "connected") {
    if (pendingOrchStart !== null) pendingOrchStart = null;
    if (pendingTermLaunch !== null) pendingTermLaunch = null;
    if (pendingBackendAction !== null) pendingBackendAction = null;
  }

  // The session this tab shows, as the background resolves it for a Send: a workspace tab's own, else the one he picked last.
  const prevChosen = chosenSessionKey;
  const activePageUrl = annotatablePageUrl(state.activeTab);
  const resolvedKey = resolveTabSessionKey({
    tab: state.activeTab,
    tabSessions: state.tabSessions,
    bindings: state.bindings,
    workspaces: state.workspaces,
    previewDomains: state.previewDomains,
    localHosts: hubHosts(hubUrl("/")),
    preferredSessions: state.preferredSessions,
    sessions: state.sessions,
    currentSessionKey: state.selectedSessionKey,
  });
  if (
    state.connection === "connected" &&
    prevChosen &&
    !resolvedKey &&
    !state.sessions.some((s) => s.key === prevChosen) &&
    liveTerm?.sessionKey === prevChosen
  ) {
    showToast("warn", "Session ended — select another session to continue.");
  }
  chosenSessionKey = resolvedKey;

  const activeTabId = state.activeTab?.tabId ?? null;
  const activePageKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
  const activeTabOrigin = threadOrigin(activePageUrl);

  const originChanged = activeTabOrigin !== lastObservedOrigin;
  if (activeTabId !== lastActiveTabId || activePageKey !== lastActivePageKey || originChanged) {
    lastActiveTabId = activeTabId;
    lastActivePageKey = activePageKey;
    lastObservedOrigin = activeTabOrigin;
    tasksView.pageChanged(originChanged);
  }

  const currentSession = selectedSession();

  // Session picker trigger in Row 1: its ticket and address live in its tooltip and the picker's rows, not on the button.
  if (currentSession) {
    const isShell = isPlainShellSession(currentSession);
    const badgeKind = sessionBadgeKind(currentSession);
    sessionDot.hidden = false;
    sessionDot.dataset.state = isShell && currentSession.status === "unknown" ? "idle" : currentSession.status;
    sessionOrchBadge.hidden = badgeKind !== "orch";
    if (badgeKind === "auth") {
      sessionShellBadge.hidden = false;
      sessionShellBadge.dataset.kind = "auth";
      sessionShellBadge.textContent = "AUTH";
    } else if (badgeKind === "shell") {
      sessionShellBadge.hidden = false;
      delete sessionShellBadge.dataset.kind;
      sessionShellBadge.textContent = "SHELL";
    } else {
      sessionShellBadge.hidden = true;
    }
    if (isRemoteSession(currentSession) && currentSession.machine) {
      sessionHostBadge.hidden = false;
      sessionHostBadge.dataset.remote = "true";
      sessionHostBadge.innerHTML = sessionMachineIcon(currentSession, false);
    } else {
      sessionHostBadge.hidden = true;
      delete sessionHostBadge.dataset.remote;
    }
    const currentTicket = currentSession.ticketSlug
      ? (state.tickets ?? []).find((t) => t.slug === currentSession.ticketSlug) ?? null
      : null;
    sessionNameEl.textContent = sessionTitle(currentSession);
    sessionNameEl.dataset.empty = "false";
    sessionTrigger.title = sessionTriggerTitle(currentSession, {
      hideTicket: isBackingDraftTicket(currentTicket, currentSession),
    });
  } else {
    sessionDot.hidden = true;
    sessionOrchBadge.hidden = true;
    sessionShellBadge.hidden = true;
    sessionHostBadge.hidden = true;
    sessionNameEl.textContent = state.sessions.length > 0 ? `Select session (${state.sessions.length})…` : "Select session…";
    sessionNameEl.dataset.empty = "true";
    sessionTrigger.title = "Choose a session";
  }

  if (menuOpen) renderSessionMenu();

  // Settings → Site Access for Agents: the active tab's switch, or why it needs none.
  renderAgentAccessStrip(agentAccessEl, state.activeTabAgentAccess ?? null, state.activeTab, (tabId, url, allowed) =>
    post({ type: "AGENT_ACCESS_SET", tabId, url, allowed }),
  );
  const accessNote = agentAccessNote(state.activeTabAgentAccess ?? null, state.activeTab?.url ?? null);
  agentAccessNoteEl.hidden = accessNote === null;
  if (agentAccessNoteEl.textContent !== (accessNote ?? "")) agentAccessNoteEl.textContent = accessNote ?? "";

  renderBlockedBanner(state.connection === "connected" ? currentSession : null);
  renderQueuedReady();

  // Row 1 Settings gear active state
  settingsToggle.setAttribute("aria-pressed", String(workspaceTab === "settings"));

  // Row 2: workspace tabs, ticket/app-scoped tasks count badge & ready dot, zoom, Annotate
  const activeTicketSlug = workspaceTicketSlug();
  const hasWorkspaceUrlTicket = Boolean(state.activeWorkspace?.ticketSlug);
  const activeTicketSummary = activeTicketSlug
    ? (state.tickets ?? []).find((t) => t.slug === activeTicketSlug) ?? null
    : null;
  const isBackingDraft = isBackingDraftTicket(activeTicketSummary, currentSession, hasWorkspaceUrlTicket);
  const tasksOffForSession = Boolean(
    currentSession && isSessionHarnessOn(currentSession) && currentSession.features?.tasks === false,
  );
  const hideTaskCounts = tasksOffForSession && !hasWorkspaceUrlTicket;
  const allThreads = state.threads ?? [];
  const badge = summarizeThreadBadge(allThreads, activePageUrl);
  const pendingCount = pendingTriageFor(state.annotations ?? [], {
    ticketSlug: activeTicketSlug,
    sessionKey: currentSession?.key ?? null,
  }).length;
  const openTicketTasks = activeTicketSlug ? (state.tasks ?? []).filter((t) => t.ticketSlug === activeTicketSlug && t.status !== "done") : null;
  let badgeCount: number;
  let hasReadyBadge: boolean;
  let hasWorkingBadge: boolean;
  if (openTicketTasks) {
    badgeCount = openTicketTasks.length + pendingCount;
    hasReadyBadge = openTicketTasks.some((t) => t.status === "review");
    hasWorkingBadge = !hasReadyBadge && openTicketTasks.some((t) => t.status === "doing");
  } else {
    badgeCount = badge.badgeCount + pendingCount;
    hasReadyBadge = badge.badgeDoneCount > 0;
    hasWorkingBadge = !hasReadyBadge && badge.badgeAcknowledgedCount > 0;
  }

  threadCountEl.hidden = hideTaskCounts;
  threadCountEl.textContent = String(badgeCount);
  threadCountEl.dataset.answered = String(hasReadyBadge);
  threadCountEl.dataset.working = String(hasWorkingBadge);
  threadsAnsweredDot.hidden = hideTaskCounts || (!hasReadyBadge && !hasWorkingBadge);
  if (hasWorkingBadge) {
    threadsAnsweredDot.dataset.tone = "working";
    threadsAnsweredDot.title = "In progress";
  } else {
    delete threadsAnsweredDot.dataset.tone;
    threadsAnsweredDot.title = "Ready to verify";
  }

  const inAdHocTicketLink = workspaceTab === "ticket" && seaNav.stack().some((e) => e.returnTab !== null);
  const tabVis = panelTabVisibility({
    session: currentSession,
    hasWorkspaceUrlTicket,
    activeTicketSlug,
    isBackingDraft,
    inAdHocTicketLink,
  });
  const desiredTicketRoot = activeTicketSlug && !isBackingDraft ? activeTicketSlug : null;
  if (desiredTicketRoot !== ticketTabRootSlug) {
    ticketTabRootSlug = desiredTicketRoot;
    if (desiredTicketRoot && !inAdHocTicketLink) {
      seaNav.setRoot({ view: "ticket", slug: desiredTicketRoot });
    }
  }
  if (tabRestore === "pending") {
    const restored = restoreWorkspaceTab(preferredBodyTab, {
      connection: state.connection,
      hasTicket: tabVis.showTicket,
      hasTasks: tabVis.showTasks,
    });
    if (restored) {
      tabRestore = "done";
      // Under Settings (opened for a missing token, or by him meanwhile), it is where Back goes.
      previousWorkspaceTab = restored;
      if (workspaceTab !== "settings") workspaceTab = restored;
      tasksView.setShown(workspaceTab === "threads");
    }
  }
  if (!tabVis.showTicket && workspaceTab === "ticket") {
    const fallback: WorkspaceTab = tabVis.showTasks ? "threads" : "terminal";
    workspaceTab = fallback;
    if (previousWorkspaceTab === "ticket") previousWorkspaceTab = fallback;
    tasksView.setShown(workspaceTab === "threads");
  }
  if (!tabVis.showTasks && workspaceTab === "threads") {
    workspaceTab = "terminal";
    if (previousWorkspaceTab === "threads") previousWorkspaceTab = "terminal";
    tasksView.setShown(false);
  }

  for (const btn of workspaceTabBtns) {
    const isTab = btn.dataset.workspaceTab === workspaceTab;
    btn.setAttribute("aria-selected", String(isTab));
    if (btn.dataset.workspaceTab === "threads") {
      if (hideTaskCounts) {
        btn.title = "Dev Loop (Tasks & Pins are off for this session)";
      } else if (openTicketTasks) {
        const ready = openTicketTasks.filter((t) => t.status === "review").length;
        const working = openTicketTasks.filter((t) => t.status === "doing").length;
        const bits = [
          `${openTicketTasks.length} open ${openTicketTasks.length === 1 ? "task" : "tasks"}`,
          pendingCount > 0 ? `${pendingCount} pending triage` : "",
          ready > 0 ? `${ready} ready` : "",
          working > 0 ? `${working} in progress` : "",
        ].filter(Boolean);
        btn.title = isBackingDraft ? bits.join(" · ") || "Tasks" : `${activeTicketSlug}: ${bits.join(" · ")}`;
      } else {
        const scopeBits = [
          badge.badgeDoneCount > 0 ? `${badge.badgeDoneCount} ready` : "",
          badge.badgeAcknowledgedCount > 0 ? `${badge.badgeAcknowledgedCount} in progress` : "",
        ].filter(Boolean);
        const scopeDetail = scopeBits.length > 0 ? ` (${scopeBits.join(", ")})` : "";
        const allBits = [
          badge.allDoneCount > 0 ? `${badge.allDoneCount} ready` : "",
          badge.allAcknowledgedCount > 0 ? `${badge.allAcknowledgedCount} in progress` : "",
        ].filter(Boolean);
        const allDetail = allBits.length > 0 ? ` · ${allBits.join(", ")}` : "";
        btn.title = badge.scopedToApp
          ? `${badge.pageActiveCount} on this page · ${badge.appActiveCount} in this app${scopeDetail} · ${badge.allActiveCount} total`
          : `${badge.allActiveCount} total active${allDetail}`;
      }
    }
  }

  threadsTabBtn.hidden = !tabVis.showTasks;
  ticketTabBtn.hidden = !tabVis.showTicket;
  if (desiredTicketRoot) {
    ticketTabBtn.title = `Ticket · ${desiredTicketRoot}`;
  } else {
    const r = seaNav.route();
    ticketTabBtn.title = r.view === "ticket" ? `Ticket · ${r.slug}` : r.view === "project" ? `Project · ${r.project}` : "Ticket";
  }

  renderHarnessPill();

  zoomGroupEl.hidden = workspaceTab !== "terminal";
  panelInspectBtn.hidden = !panelAnnotateEnabled;
  panelInspectBtn.setAttribute("aria-pressed", String(panelAnnotator.isActive()));

  pickerBtn.disabled = activePageUrl === null || (!state.pickerActive && tasksOffForSession);
  pickerBtn.dataset.active = String(state.pickerActive);
  pickerLabel.textContent = state.pickerActive ? "Done" : "Annotate";
  pickerBtn.title = !activePageUrl
    ? "Switch to a web page (http/https) to annotate"
    : state.pickerActive
      ? "Exit annotate mode (Esc)"
      : tasksOffForSession
        ? "Tasks & Pins are off for this session — enable them in Harness configuration to annotate."
        : "Annotate page (Alt+Shift+P)";

  // Workspace body panes (zero header push: Settings replaces workspace body in place)
  terminalPane.hidden = workspaceTab !== "terminal";
  threadsPaneEl.hidden = workspaceTab !== "threads";
  ticketPaneEl.hidden = workspaceTab !== "ticket";
  // Its Dev Loop DAG's clock stops while another tab is shown, and catches up when he comes back.
  seaNav.setVisible(workspaceTab === "ticket");
  settingsPaneEl.hidden = workspaceTab !== "settings";

  // Live terminal lifecycle (stays connected in background across Threads & Settings)
  const projects = state.projects ?? [];
  if (activeTabOrigin !== lastOrchTabOrigin) {
    lastOrchTabOrigin = activeTabOrigin;
    selectedOrchProject = guessProjectForTab(state.activeTabAllowed ? state.activeTab : null, projects);
  } else if (!selectedOrchProject || !projects.some((p) => p.name === selectedOrchProject)) {
    selectedOrchProject = guessProjectForTab(state.activeTabAllowed ? state.activeTab : null, projects);
  }

  if (currentSession && state.connection === "connected") {
    herdrEmpty.hidden = true;
    termWrap.hidden = false;
    if (currentSession.controllable) {
      attachLiveTerminal(currentSession);
    } else {
      detachLiveTerminal();
    }
    updateTermStatus();
  } else {
    herdrEmpty.hidden = false;
    termWrap.hidden = true;
    const canLaunchOrch = state.connection === "connected" && projects.length > 0;
    const tabHostLabel = state.activeTab ? formatTabHost(state.activeTab.url) : null;
    herdrEmptyMsg.textContent =
      state.connection !== "connected"
        ? "Connect to cuddy serve in Settings (⚙) to attach live sessions."
        : tabHostLabel
          ? canLaunchOrch
            ? `No session bound to ${tabHostLabel} yet — select one above, or start a project orchestrator:`
            : `No session bound to ${tabHostLabel} yet — select one above.`
          : canLaunchOrch
            ? "Select a session above, or start a project orchestrator:"
            : "Select a session above to attach its live terminal.";

    orchLaunchEl.hidden = !canLaunchOrch;
    if (canLaunchOrch) {
      const chosenProj = syncProjectSelectOptions(orchProjectSelect, projects, selectedOrchProject);
      selectedOrchProject = chosenProj || null;
      const liveOrch = findProjectOrchestrator(state.sessions, chosenProj);
      const busy = pendingOrchStart !== null;
      orchProjectSelect.disabled = busy;
      orchStartBtn.disabled = busy || !chosenProj;
      orchStartBtn.textContent = busy
        ? "Starting…"
        : liveOrch
          ? "Attach Orchestrator"
          : "Start Neon XHigh";
    }
    detachLiveTerminal();
    updateTermStatus();
  }

  if (workspaceTab === "threads") {
    tasksView.render();
  } else if (workspaceTab === "ticket") {
    renderTicketPane();
  } else if (workspaceTab === "settings") {
    waitingAlertsToggle.checked = state.waitingNotificationsEnabled;
    waitingAlertsTestBtn.hidden = !state.waitingNotificationsEnabled;
    panelAnnotateToggle.checked = panelAnnotateEnabled;
    panelAnnotateActions.hidden = !panelAnnotateEnabled;
    for (const btn of sidePanelModeBtns) btn.setAttribute("aria-checked", String(btn.dataset.sidePanelMode === state.sidePanelMode));
    renderScreenshotPermissionStatus();
    renderSavedHubs();
    renderTerminalBackend();
  }
  renderHarnessModal();
}

// ── Per-terminal Harness Configuration popover controller (harness-modal.ts) ──

function renderHarnessPill(): void {
  if (!state) return;
  const currentSession = state.connection === "connected" ? selectedSession() : null;
  const pillMarkup = harnessPillHtml(harnessPillModel(currentSession), harnessModal !== null);
  if (pillMarkup !== lastHarnessPillMarkup) {
    lastHarnessPillMarkup = pillMarkup;
    harnessPillHostEl.innerHTML = pillMarkup;
    harnessPillHostEl.hidden = pillMarkup === "";
  }
}

function openHarnessModal(session: ChromeSessionSummary): void {
  closeSessionMenu(false);
  const mode = harnessModalModeFor(session);
  const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  harnessModal = {
    openSeq: ++harnessModalSeq,
    mode,
    sessionKey: session.key,
    sessionSnapshot: { ...session },
    pendingFeatures: defaultHarnessFeatures({ isDraft: true }),
    dirtyFeatures: {},
    savingFeature: null,
    savingRequestId: null,
    browserBusy: false,
    firstTaskDraft: "",
    briefOnAttach: null,
    busy: false,
    briefSending: false,
    briefNote: null,
    briefText: null,
    promoteOpen: false,
    promoteProject: null,
    promoteBusy: false,
    error: null,
    returnFocusTo,
  };
  lastHarnessModalSig = "";
  renderHarnessPill();
  renderHarnessModal();
  requestAnimationFrame(() => {
    const first =
      harnessModalHostEl.querySelector<HTMLElement>("[data-harness-first-task]:not(:disabled)") ??
      harnessModalHostEl.querySelector<HTMLElement>('[data-harness-feature="tasks"]:not(:disabled)') ??
      harnessModalHostEl.querySelector<HTMLElement>("[data-harness-browser-access]:not(:disabled)") ??
      harnessModalHostEl.querySelector<HTMLElement>("[data-harness-modal-close]:not(:disabled)");
    first?.focus();
  });
}

function closeHarnessModal(restoreFocus = true): void {
  if (!harnessModal) return;
  const target = restoreFocus ? harnessModal.returnFocusTo : null;
  harnessModal = null;
  lastHarnessModalSig = "";
  harnessModalHostEl.hidden = true;
  harnessModalHostEl.innerHTML = "";
  renderHarnessPill();
  if (target) {
    if (target.isConnected && !target.matches(":disabled")) {
      target.focus();
    } else {
      harnessPillHostEl.querySelector<HTMLElement>("[data-harness-toggle]")?.focus();
    }
  }
}

function renderHarnessModal(): void {
  if (!harnessModal || !state) {
    if (!harnessModalHostEl.hidden) {
      harnessModalHostEl.hidden = true;
      harnessModalHostEl.innerHTML = "";
      lastHarnessModalSig = "";
    }
    return;
  }
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  if (resolved.action === "close") {
    closeHarnessModal(true);
    return;
  }
  const session =
    harnessModal.busy && harnessModal.mode === "enable"
      ? harnessModal.sessionSnapshot
      : resolved.session;
  const idle = !isHarnessModalBusy(harnessModal) && !harnessModal.briefSending;
  if (idle) {
    const picked = selectedSession();
    if (picked && !sameModalSession(picked, session)) {
      closeHarnessModal(false);
      return;
    }
    const nextMode = harnessModalModeFor(session);
    const keyChanged = harnessModal.sessionKey !== session.key;
    const featuresChanged = !sameSessionFeatures(session.features, harnessModal.sessionSnapshot.features);
    if (keyChanged || harnessModal.mode !== nextMode || featuresChanged) {
      harnessModal = {
        ...harnessModal,
        mode: nextMode,
        sessionKey: session.key,
        sessionSnapshot: { ...session },
        ...(keyChanged
          ? { briefSending: false, briefNote: null, briefText: null, briefOnAttach: null }
          : featuresChanged
            ? { briefText: null }
            : {}),
      };
    } else {
      harnessModal.sessionSnapshot = { ...session };
    }
  }
  const modalTicket = session.ticketSlug
    ? (state.tickets ?? []).find((t) => t.slug === session.ticketSlug) ?? null
    : null;
  const isDraft = isBackingDraftTicket(modalTicket, session);
  const sortedProjects = (state.projects ?? []).map((p) => p.name).sort();
  const model = harnessModalModelFromSession(session, {
    mode: harnessModalModeFor(session),
    firstTaskDraft: harnessModal.firstTaskDraft,
    briefOnAttach: effectiveBriefOnAttach(harnessModal, session),
    busy: harnessModal.busy,
    pendingFeatures: harnessModal.pendingFeatures,
    telemetry: state.telemetry ?? null,
    activeTabAccess: state.activeTabAgentAccess ?? null,
    activeTabUrl: state.activeTab?.url ?? null,
    savingFeature: harnessModal.savingFeature,
    browserBusy: harnessModal.browserBusy,
    briefSending: harnessModal.briefSending,
    briefNote: harnessModal.briefNote,
    promoteOpen: harnessModal.promoteOpen,
    promoteProject: harnessModal.promoteProject,
    promoteBusy: harnessModal.promoteBusy,
    projects: sortedProjects,
    isDraft,
    connected: state.connection === "connected",
    error: harnessModal.error,
  });
  // Exclude `firstTaskDraft`, `briefOnAttach`, and `promoteProject` from the structural signature so periodic snapshots never clobber live input.
  const sig = JSON.stringify([
    model.status,
    model.mode,
    model.sessionKey,
    model.sessionTitle,
    model.harness,
    model.backend,
    model.terminalAddress,
    model.toolReadiness,
    model.ticketSlug,
    model.project,
    model.isDraft,
    model.features,
    model.telemetry,
    model.browserControl,
    model.savingFeature,
    model.browserBusy,
    model.busy,
    model.briefSending,
    model.briefNote,
    model.promoteOpen,
    model.promoteBusy,
    model.projects,
    model.connected,
    model.error,
  ]);
  if (sig === lastHarnessModalSig) return;
  harnessModalFocus.note(harnessModalHostEl);
  lastHarnessModalSig = sig;
  harnessModalHostEl.innerHTML = harnessModalHtml(model);
  harnessModalHostEl.hidden = false;
  harnessModalFocus.restore(
    harnessModalHostEl,
    model.busy ||
      Boolean(model.briefSending) ||
      Boolean(model.promoteBusy) ||
      model.savingFeature !== null ||
      Boolean(model.browserBusy),
  );
}

async function toggleHarnessFeature(feature: HarnessFeatureKey): Promise<void> {
  if (!harnessModal || !state || state.connection !== "connected") return;
  if (isHarnessModalBusy(harnessModal)) return;
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  const session = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
  const status = harnessConfigStatusFor(session);
  if (status === "shell") return;

  // Before attaching: update pending pre-attach features locally so the user can configure before clicking Attach.
  if (status === "off") {
    const nextVal = !harnessModal.pendingFeatures[feature];
    harnessModal = {
      ...harnessModal,
      pendingFeatures: { ...harnessModal.pendingFeatures, [feature]: nextVal },
      dirtyFeatures: { ...harnessModal.dirtyFeatures, [feature]: true },
      error: null,
    };
    renderHarnessModal();
    return;
  }

  // Attached (adopted or workspace): persist live via `session.configure` without closing the popover.
  const modalTicket = session.ticketSlug
    ? (state.tickets ?? []).find((t) => t.slug === session.ticketSlug) ?? null
    : null;
  const isDraft = isBackingDraftTicket(modalTicket, session);
  const current = effectiveSessionFeatures(session, { isDraft });
  const nextVal = !current[feature];
  const sessionKey = session.key;
  const seq = harnessModal.openSeq;
  const reqId = hubRequestId("cfg");
  harnessModal = {
    ...harnessModal,
    sessionKey,
    savingFeature: feature,
    savingRequestId: reqId,
    error: null,
  };
  renderHarnessModal();

  const res = await askHub({
    type: "SESSION_CONFIGURE",
    requestId: reqId,
    sessionKey,
    features: { [feature]: nextVal },
  });
  if (res?.ok) {
    if (feature === "tasks" && !nextVal && res.features.tasks === false && state?.pickerActive) {
      post({ type: "PICKER_TOGGLE", active: false });
    }
    if (!harnessModal || harnessModal.openSeq !== seq || harnessModal.savingRequestId !== reqId) return;
    const runKey = `run:${res.runId}`;
    const latestSess =
      state?.sessions.find((s) => s.key === runKey || s.key === sessionKey) ?? { ...session, features: res.features };
    harnessModal = {
      ...harnessModal,
      savingFeature: null,
      savingRequestId: null,
      briefText: null,
      briefNote: null,
      sessionSnapshot: { ...latestSess },
      error: null,
    };
    render();
    return;
  }
  const errText = res ? res.error : "Lost the extension's background worker — try again.";
  showToast("error", errText);
  if (!harnessModal || harnessModal.openSeq !== seq || harnessModal.savingRequestId !== reqId) return;
  harnessModal = { ...harnessModal, savingFeature: null, savingRequestId: null, error: errText };
  render();
}

async function confirmEnableHarness(): Promise<void> {
  if (!harnessModal || isHarnessModalBusy(harnessModal)) return;
  if (!state || state.connection !== "connected") return;
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  const session = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
  if (harnessConfigStatusFor(session) !== "off") return;
  const sessionKey = harnessModal.sessionKey;
  const seq = harnessModal.openSeq;
  const pending = harnessModal.pendingFeatures;
  const firstTask = pending.tasks ? harnessModal.firstTaskDraft.trim() : "";
  const shouldBrief =
    effectiveBriefOnAttach(harnessModal, session) &&
    effectiveToolReadiness(session) === "cli" &&
    (pending.tasks || pending.loop);
  const featuresPatch: HarnessFeaturesPatch = {};
  for (const key of ["tasks", "loop", "telemetry"] as const) {
    if (harnessModal.dirtyFeatures[key]) featuresPatch[key] = pending[key];
  }
  if (firstTask) featuresPatch.tasks = true;
  const hasFeaturesPatch = Object.keys(featuresPatch).length > 0;
  harnessModal = { ...harnessModal, busy: true, error: null };
  render();
  const res = await askHub({
    type: "SESSION_ADOPT_DRAFT",
    requestId: hubRequestId("adopt"),
    sessionKey,
    ...(firstTask ? { initialTask: { title: firstTask } } : {}),
    ...(hasFeaturesPatch ? { features: featuresPatch } : {}),
  });
  if (res?.ok) {
    const hasFirstTask = Boolean(res.task);
    const hasEnabledTools = res.features
      ? res.features.tasks || res.features.loop
      : pending.tasks || pending.loop;
    let toastTone: "info" | "warn" = "info";
    let toastText = hasFirstTask ? "Harness attached, with your first task." : "Harness attached.";
    // Explicit user Attach click with "Tell agent about enabled tools on attach" checked:
    // still routes strictly through `session.brief`, which refuses without typing if blocked.
    if (shouldBrief && hasEnabledTools) {
      const briefRes = await askHub({
        type: "SESSION_BRIEF",
        requestId: hubRequestId("brief"),
        sessionKey: `run:${res.runId}`,
      });
      if (briefRes?.ok) {
        toastText = hasFirstTask
          ? "Harness attached with your first task, and agent told."
          : "Harness attached and agent told.";
      } else if (briefRes?.status === "blocked") {
        toastTone = "warn";
        toastText = hasFirstTask
          ? "Harness attached with your first task — agent is waiting on a prompt, so nothing was typed."
          : "Harness attached — agent is waiting on a prompt, so nothing was typed.";
      } else {
        toastTone = "warn";
        toastText = hasFirstTask
          ? "Harness attached with your first task — couldn't tell agent."
          : "Harness attached — couldn't tell agent.";
      }
    }
    const sameModal = harnessModal?.openSeq === seq;
    if (sameModal) closeHarnessModal(false);
    showToast(toastTone, toastText);
    if (firstTask && res.features?.tasks !== false) {
      tasksView.focusNewTicketTask(res.ticket.slug, res.task?.id);
      setWorkspaceTab("threads");
    } else {
      render();
      if (sameModal) harnessPillHostEl.querySelector<HTMLElement>("[data-harness-toggle]")?.focus();
    }
    return;
  }
  const errText = res ? res.error : "Lost the extension's background worker — try again.";
  showToast("error", errText);
  if (!harnessModal || harnessModal.openSeq !== seq) return;
  harnessModal = { ...harnessModal, busy: false, error: errText };
  render();
}

async function confirmDisableHarness(): Promise<void> {
  if (!harnessModal || isHarnessModalBusy(harnessModal)) return;
  if (!state || state.connection !== "connected") return;
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  const session = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
  if (harnessConfigStatusFor(session) !== "adopted") return;
  const sessionKey = harnessModal.sessionKey;
  const seq = harnessModal.openSeq;
  harnessModal = { ...harnessModal, busy: true, error: null };
  render();
  const res = await askHub({
    type: "SESSION_DETACH",
    requestId: hubRequestId("detach"),
    sessionKey,
  });
  if (res?.ok) {
    if (harnessModal?.openSeq === seq) closeHarnessModal(true);
    showToast("info", "Harness detached — terminal keeps running untouched.");
    render();
    return;
  }
  const errText = res ? res.error : "Lost the extension's background worker — try again.";
  showToast("error", errText);
  if (!harnessModal || harnessModal.openSeq !== seq) return;
  harnessModal = { ...harnessModal, busy: false, error: errText };
  render();
}

async function sendBriefFromHarnessModal(): Promise<void> {
  if (!harnessModal || isHarnessModalBusy(harnessModal) || harnessModal.briefSending) {
    return;
  }
  if (!state || state.connection !== "connected") return;
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  const session = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
  const status = harnessConfigStatusFor(session);
  if (status !== "adopted" && status !== "workspace") return;
  const sessionKey = harnessModal.sessionKey;
  const seq = harnessModal.openSeq;
  const priorBriefText = harnessModal.briefText;
  harnessModal = { ...harnessModal, briefSending: true, briefNote: null };
  render();
  const res = await askHub({
    type: "SESSION_BRIEF",
    requestId: hubRequestId("brief"),
    sessionKey,
  });
  const briefText = res?.briefText?.trim() ? res.briefText : priorBriefText;
  if (res?.ok) {
    showToast("info", "Sent command guide to the agent.");
    if (!harnessModal || harnessModal.openSeq !== seq || harnessModal.sessionKey !== sessionKey) return;
    harnessModal = {
      ...harnessModal,
      briefSending: false,
      briefText,
      briefNote: { tone: "sent", text: "Sent command guide to the terminal." },
    };
    render();
    return;
  }
  if (res?.status === "blocked") {
    showToast("warn", CLI_BRIEF_BLOCKED_NOTE);
    if (!harnessModal || harnessModal.openSeq !== seq || harnessModal.sessionKey !== sessionKey) return;
    harnessModal = {
      ...harnessModal,
      briefSending: false,
      briefText,
      briefNote: { tone: "blocked", text: CLI_BRIEF_BLOCKED_NOTE },
    };
  } else {
    const errText = res?.message ?? "Lost the extension's background worker — try again.";
    showToast("error", errText);
    if (!harnessModal || harnessModal.openSeq !== seq || harnessModal.sessionKey !== sessionKey) return;
    harnessModal = {
      ...harnessModal,
      briefSending: false,
      briefText,
      briefNote: { tone: "error", text: errText },
    };
  }
  render();
}

async function confirmPromoteFromHarnessModal(): Promise<void> {
  if (!harnessModal || isHarnessModalBusy(harnessModal)) return;
  if (!state || state.connection !== "connected") return;
  const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
  const session = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
  if (harnessConfigStatusFor(session) !== "adopted") return;
  const seq = harnessModal.openSeq;
  const slug = session.ticketSlug;
  const select = harnessModalHostEl.querySelector<HTMLSelectElement>("[data-harness-promote-project]");
  const project = select?.value?.trim() || harnessModal.promoteProject?.trim() || null;
  if (!slug || !project) return;
  harnessModal = { ...harnessModal, busy: true, promoteBusy: true, promoteProject: project, error: null };
  render();
  const res = await askHub({
    type: "TICKET_PROMOTE",
    requestId: hubRequestId("promote"),
    slug,
    project,
  });
  if (res?.ok) {
    if (state) {
      const has = state.tickets.some((t) => t.slug === res.ticket.slug);
      state.tickets = has
        ? state.tickets.map((t) => (t.slug === res.ticket.slug ? res.ticket : t))
        : [...state.tickets, res.ticket];
    }
    showToast("info", `Promoted ${slug} to ${res.ticket.project}.`);
    if (harnessModal?.openSeq === seq) closeHarnessModal(true);
    render();
    return;
  }
  const errText = res ? res.error : "Lost the extension's background worker — try again.";
  showToast("error", errText);
  if (!harnessModal || harnessModal.openSeq !== seq) return;
  harnessModal = { ...harnessModal, busy: false, promoteBusy: false, error: errText };
  render();
}

// ── Blocked Prompt Banner & queued comments ─────────────────────────────────
// Nothing goes past a prompt, and nothing queued is sent, without his click.

function hubRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Ask the hub through the background and wait for its answer; null when the background went away first. */
function askHub<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null> {
  return bg.ask(req);
}

/** Read the banner's prompt from its session's screen (again). */
async function readBlockedPrompt(opts?: { unlockOnSuccess?: boolean; stillWaiting?: boolean }): Promise<void> {
  const reading = blockedPrompt;
  if (!reading || reading.loading) return;
  blockedPrompt = { ...reading, loading: true, error: null };
  render();
  const res = await askHub({ type: "PROMPT_READ", requestId: hubRequestId("prompt"), sessionKey: reading.sessionKey });
  // A different prompt (or none) took its place while this one was read.
  if (blockedPrompt?.sig !== reading.sig) return;
  blockedPrompt =
    res?.ok && res.prompt
      ? {
          ...blockedPrompt,
          loading: false,
          prompt: res.prompt,
          ...(opts?.unlockOnSuccess ? { answered: false, stillWaiting: Boolean(opts.stillWaiting) } : {}),
        }
      : { ...blockedPrompt, loading: false, error: res?.error ?? "Lost the extension's background worker — try again." };
  render();
}

type PromptAnswer = { action: "keys"; keys: string[] } | { action: "text"; keys: string[]; text: string };

/** His answer to the prompt he sees, refused by the hub as stale if it changed since (`expectedMessage`). */
async function answerBlockedPrompt(sessionKey: string, prompt: BlockedPromptSnapshot, answer: PromptAnswer): Promise<void> {
  if (promptAnswerInFlight) return;
  promptAnswerInFlight = true;
  render();
  const res = await askHub({
    type: "PROMPT_RESPOND",
    requestId: hubRequestId("answer"),
    sessionKey,
    ...answer,
    expectedMessage: prompt.message,
  });
  promptAnswerInFlight = false;
  const notice = promptRespondNotice(res);
  showToast(notice.tone, notice.text);
  if (res?.ok) {
    if (answer.action === "text") blockedTextInput.value = "";
    const sigAtSend = blockedPrompt?.sessionKey === sessionKey ? blockedPrompt.sig : null;
    if (blockedPrompt?.sessionKey === sessionKey) blockedPrompt = { ...blockedPrompt, answered: true, stillWaiting: false };
    answeredSessionKey = sessionKey;
    if (blockedAnswerCheckTimer !== null) clearTimeout(blockedAnswerCheckTimer);
    if (sigAtSend) {
      blockedAnswerCheckTimer = setTimeout(() => {
        blockedAnswerCheckTimer = null;
        if (blockedPrompt?.sig !== sigAtSend || !blockedPrompt.answered) return;
        // Keep stale answer buttons disabled until the fresh snapshot succeeds.
        void readBlockedPrompt({ unlockOnSuccess: true, stillWaiting: true });
      }, 3_500);
    }
  } else if (res?.status === "stale" && blockedPrompt?.sessionKey === sessionKey) {
    void readBlockedPrompt();
  }
  render();
}

/** Compact blocked-prompt strip shown on Tasks/Ticket (never Terminal or Settings); expands on Answer click. */
function renderBlockedBanner(session: ChromeSessionSummary | null): void {
  const sig = blockedPromptSig(session);
  if (!session || !sig) {
    if (blockedAnswerCheckTimer !== null) {
      clearTimeout(blockedAnswerCheckTimer);
      blockedAnswerCheckTimer = null;
    }
    blockedPrompt = null;
    blockedBannerExpanded = false;
    lastBlockedBannerSig = "";
    blockedBannerEl.hidden = true;
    return;
  }
  if (blockedPrompt?.sig !== sig) {
    if (blockedAnswerCheckTimer !== null) {
      clearTimeout(blockedAnswerCheckTimer);
      blockedAnswerCheckTimer = null;
    }
    blockedPrompt = { sig, sessionKey: session.key, prompt: null, error: null, loading: false, answered: false, stillWaiting: false };
    blockedBannerExpanded = false;
  }
  if (!shouldShowBlockedBanner(workspaceTab, session)) {
    blockedBannerEl.hidden = true;
    return;
  }
  blockedBannerEl.hidden = false;
  const { prompt, error, loading, answered, stillWaiting } = blockedPrompt;
  const viewSig = JSON.stringify([sig, blockedBannerExpanded, prompt, error, loading, answered, Boolean(stillWaiting), promptAnswerInFlight]);
  if (viewSig === lastBlockedBannerSig) return;
  lastBlockedBannerSig = viewSig;

  const title = prompt?.title || stripMarkdownInline(session.message ?? "") || "Waiting on a prompt";
  blockedTitleEl.textContent = title;
  blockedTitleEl.title = title;
  blockedToggleBtn.textContent = blockedBannerExpanded ? "Hide" : "Answer";
  blockedToggleBtn.setAttribute("aria-expanded", String(blockedBannerExpanded));
  blockedBodyEl.hidden = !blockedBannerExpanded;
  if (!blockedBannerExpanded) return;

  blockedRefreshBtn.disabled = loading;
  blockedRefreshBtn.textContent = loading ? "Reading…" : "Refresh";
  blockedExcerptEl.hidden = !prompt?.excerpt;
  blockedExcerptEl.textContent = prompt?.excerpt ?? "";
  const note =
    error ??
    (answered
      ? "Answered — waiting for the session to move on. Refresh if it asks again."
      : stillWaiting
        ? "Keys were sent, but the terminal is still waiting — reply below or switch to Terminal."
        : prompt && prompt.options.length === 0
          ? "No quick-answer menu on screen — type a reply below or switch to Terminal."
          : null);
  blockedNoteEl.hidden = note === null;
  blockedNoteEl.textContent = note ?? "";

  const locked = promptAnswerInFlight || answered;
  blockedOptionsEl.replaceChildren(
    ...(prompt?.options ?? []).map((opt) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = promptOptionClass(opt.tone);
      btn.dataset.tone = opt.tone;
      btn.dataset.selected = String(opt.selected);
      btn.textContent = opt.label;
      btn.title = `Press ${opt.keys.join(", ")}`;
      btn.disabled = locked;
      btn.addEventListener("click", () => void answerBlockedPrompt(session.key, prompt!, { action: "keys", keys: opt.keys }));
      return btn;
    }),
  );
  blockedTextForm.hidden = !prompt?.allowsFreeText;
  blockedTextInput.disabled = locked;
  blockedTextSendBtn.disabled = locked;
}

/** "Prompt answered — N queued comments ready", offered right after he answers a prompt with comments or annotations queued behind it. */
function renderQueuedReady(): void {
  const queuedThreads = state && answeredSessionKey ? queuedThreadsForSession(state.threads, answeredSessionKey) : [];
  const queuedAnns = state && answeredSessionKey ? queuedAnnotationsForSession(state.annotations ?? [], answeredSessionKey) : [];
  const totalQueued = queuedThreads.length + queuedAnns.length;
  if (!state || totalQueued === 0) {
    answeredSessionKey = null;
    queuedReadyEl.hidden = true;
    return;
  }
  const waiting = queuedSendBlocked({ sessionId: answeredSessionKey }, state.sessions);
  queuedReadyEl.hidden = false;
  queuedReadyTextEl.textContent = queuedReadyText(totalQueued);
  const delivering = tasksView.isDelivering();
  queuedReadySendBtn.textContent = delivering ? "Sending…" : "Send queued";
  queuedReadySendBtn.disabled = delivering || waiting || state.connection !== "connected";
  queuedReadySendBtn.title = waiting ? QUEUED_SEND_BLOCKED_TITLE : "Send each queued comment to its session now";
}

// ── Event wiring ────────────────────────────────────────────────────────────

function fallbackCopyText(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

const copyBtnTimers = new WeakMap<HTMLButtonElement, number>();

async function copyCommand(
  text: string,
  copiedMessage: string,
  btn?: HTMLButtonElement,
  failedMessage = "Couldn't access clipboard; click the command to select and copy it manually.",
): Promise<void> {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) copied = fallbackCopyText(text);
  if (copied) {
    if (btn) {
      const prev = btn.dataset.copyLabel || btn.textContent || "Copy";
      btn.dataset.copyLabel = prev;
      btn.textContent = "Copied";
      const old = copyBtnTimers.get(btn);
      if (old !== undefined) window.clearTimeout(old);
      copyBtnTimers.set(
        btn,
        window.setTimeout(() => {
          btn.textContent = prev;
          copyBtnTimers.delete(btn);
        }, 1500),
      );
    }
    showToast("info", copiedMessage);
  } else {
    showToast("warn", failedMessage);
  }
}

/** The one-shot update and live-watch commands for his hub and folder. */
function renderExtensionCommands(s: ExtensionStateSnapshot): void {
  const dirOpts = isWindowsClient ? { windowsDir: extInstallDir } : { macLinuxDir: extInstallDir };
  const update = extensionUpdateCommands(s.settings.host, s.settings.port, dirOpts);
  const watch = extensionWatchCommands(s.settings.host, s.settings.port, dirOpts);
  for (const [el, text] of [
    [cmdMacEl, update.macLinux],
    [cmdWinEl, update.windows],
    [watchMacEl, watch.macLinux],
    [watchWinEl, watch.windows],
  ] as const) {
    el.textContent = text;
    el.title = text;
  }
  downloadZipLink.href = update.zipUrl;
}

/**
 * Reload through the background, which first notes the build the reload is
 * for so a reload that kept the old build is told apart; straight from here
 * only when the background can't be reached.
 */
function reloadExtension(): void {
  if (bg.isOpen()) {
    post({ type: "EXTENSION_RELOAD" });
  } else if (typeof chrome.runtime?.reload === "function") {
    chrome.runtime.reload();
  } else {
    showToast("warn", "Reload cuddy on chrome://extensions.");
  }
}

updateToggle.addEventListener("click", () => {
  toggleSettings("updates");
});

installStatusBtn.addEventListener("click", () => {
  if (!state?.updateAvailable) return;
  updatesSectionEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
  updatesSectionEl.focus();
});

extDirInput?.addEventListener("input", () => {
  extInstallDir = extDirInput.value.trim() || (isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX);
  savePanelPrefs();
  if (state) renderExtensionCommands(state);
});

const UPDATE_COPIED = "update command — run it in your terminal, then click Reload.";
const WATCH_COPIED = "watch command — leave it running in a terminal to keep the folder on the hub's latest build.";
for (const [btn, el, copied] of [
  [copyMacBtn, cmdMacEl, `Copied macOS/Linux ${UPDATE_COPIED}`],
  [copyWinBtn, cmdWinEl, `Copied Windows PowerShell ${UPDATE_COPIED}`],
  [copyWatchMacBtn, watchMacEl, `Copied macOS/Linux ${WATCH_COPIED}`],
  [copyWatchWinBtn, watchWinEl, `Copied Windows PowerShell ${WATCH_COPIED}`],
] as const) {
  btn.addEventListener("click", () => {
    if (el.textContent) void copyCommand(el.textContent, copied, btn);
  });
}
for (const btn of [reloadExtBtn, settingsReloadBtn, headerReloadBtn]) btn.addEventListener("click", reloadExtension);
autoReloadToggle.addEventListener("change", () => post({ type: "AUTO_RELOAD_SET", enabled: autoReloadToggle.checked }));

enableScreenshotsBtn?.addEventListener("click", async () => {
  const granted = await ensureScreenshotPermission();
  if (granted) {
    showToast("info", "Screenshots enabled for localhost & private-LAN tabs.");
  } else {
    showToast("warn", "Screenshot permission was not granted — annotations will send DOM context without PNGs.");
  }
});

chrome.permissions?.onAdded?.addListener(() => {
  void refreshScreenshotPermissionStatus();
});
chrome.permissions?.onRemoved?.addListener(() => {
  void refreshScreenshotPermissionStatus();
});

settingsToggle.addEventListener("click", () => {
  toggleSettings();
});

settingsCloseBtn.addEventListener("click", () => {
  setWorkspaceTab(previousWorkspaceTab);
});

connPill.addEventListener("click", () => {
  toggleSettings();
});

backendRefreshBtn.addEventListener("click", () => {
  if (state?.connection === "connected") {
    post({ type: "BACKEND_REFRESH" });
  }
});

daemonActionBtn.addEventListener("click", () => {
  const act = daemonActionBtn.dataset.daemonAction === "start" ? "start" : "restart";
  requestDaemonAction(act);
});

machineAddToggleBtn.addEventListener("click", () => {
  machineAddOpen = true;
  machineAddNeedsAuth = null;
  machinesFeedback = null;
  confirmRemoveMachine = null;
  renamingMachine = null;
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  requestAnimationFrame(() => machineTargetInput.focus());
});

machineAddCancelBtn.addEventListener("click", () => {
  machineAddOpen = false;
  machineAddNeedsAuth = null;
  lastMachinesRenderKey = "";
  renderTerminalBackend();
});

machineAddSubmitBtn.addEventListener("click", () => requestAddMachine(false));
machineAddInteractiveBtn.addEventListener("click", () => requestAddMachine(true));
machineAddOpenTermBtn.addEventListener("click", () => {
  if (machineAddNeedsAuth) {
    requestAddMachine(true, { target: machineAddNeedsAuth.target, name: machineAddNeedsAuth.name });
  } else {
    requestAddMachine(true);
  }
});

for (const inp of [machineTargetInput, machineNameInput]) {
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      requestAddMachine(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      lastMachinesRenderKey = "";
      renderTerminalBackend();
    }
  });
}

hubSaveToggleBtn.addEventListener("click", () => {
  hubSaveFormOpen = true;
  const suggested =
    state?.terminalBackend?.daemon?.homeHost?.trim() ||
    hostInput.value.trim() ||
    state?.settings.host ||
    "cuddy";
  hubNameInput.value = suggested;
  renderSavedHubs();
  requestAnimationFrame(() => {
    hubNameInput.focus();
    hubNameInput.select();
  });
});

hubSaveCancelBtn.addEventListener("click", () => {
  hubSaveFormOpen = false;
  renderSavedHubs();
});

function commitSaveCurrentHub(): void {
  const portNum = Number(portInput.value) || 8558;
  const parsed = parseHostInput(hostInput.value, portNum);
  if (!parsed) {
    showToast("error", "Host must be localhost or a private LAN IP (for example 192.168.0.10).");
    return;
  }
  const token = tokenInput.value.trim();
  const name = hubNameInput.value.trim() || `${parsed.host}:${parsed.port}`;
  savedHubs = upsertSavedHub(savedHubs, { name, host: parsed.host, port: parsed.port, token });
  saveHubsToStorage();
  hubSaveFormOpen = false;
  renderSavedHubs();
  showToast("info", `Saved hub “${name}”.`);
}

hubSaveConfirmBtn.addEventListener("click", commitSaveCurrentHub);
hubNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    commitSaveCurrentHub();
  } else if (e.key === "Escape") {
    e.preventDefault();
    hubSaveFormOpen = false;
    renderSavedHubs();
  }
});

settingsSave.addEventListener("click", async () => {
  const portNum = Number(portInput.value) || 8558;
  const parsed = parseHostInput(hostInput.value, portNum);
  if (!parsed) {
    showToast("error", "Host must be localhost or a private LAN IP (for example 192.168.0.10).");
    return;
  }
  const token = tokenInput.value.trim();
  hubFieldsSaved(parsed.host, parsed.port);
  await ensureHostPermission(lanHostGrant(parsed.host));
  post({ type: "SETTINGS_SAVE", settings: { host: parsed.host, port: parsed.port, token } });
  setWorkspaceTab(previousWorkspaceTab);
});

sessionTrigger.addEventListener("click", () => {
  if (menuOpen) closeSessionMenu(false);
  else openSessionMenu();
});

sessionSearch.addEventListener("input", () => {
  menuQuery = sessionSearch.value;
  menuActiveKey = null;
  renderSessionMenu();
});

sessionSearch.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeSessionMenu(true);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const n = flatMenuSessions.length;
    if (n > 0) {
      menuActiveKey = flatMenuSessions[(activeMenuIndex() + (e.key === "ArrowDown" ? 1 : -1) + n) % n]?.key ?? null;
      updateMenuHighlight();
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    const target = flatMenuSessions[activeMenuIndex()];
    if (target) chooseSession(target.key);
  }
});

document.addEventListener("mousedown", (e) => {
  const target = e.target as Node;
  if (menuOpen && !sessionPickerEl.contains(target)) {
    closeSessionMenu(false);
  }
  if (
    harnessModal &&
    !isHarnessModalBusy(harnessModal) &&
    !harnessModalHostEl.contains(target) &&
    !harnessPillHostEl.contains(target)
  ) {
    closeHarnessModal(false);
  }
});

orchProjectSelect.addEventListener("change", () => {
  selectedOrchProject = orchProjectSelect.value || null;
  render();
});

orchStartBtn.addEventListener("click", () => {
  const project = orchProjectSelect.value || selectedOrchProject;
  if (project) requestStartOrchestrator(project);
});

menuTermToggleBtn.addEventListener("click", () => {
  menuFooterMode = "term";
  renderMenuFooter();
  menuTermMachineEl.focus();
});

menuTermCancelBtn.addEventListener("click", () => {
  menuFooterMode = "none";
  renderMenuFooter();
});

menuTermMachineEl.addEventListener("change", () => {
  selectedLaunchMachine = menuTermMachineEl.value;
});

menuTermModeEl.addEventListener("change", () => {
  const val = menuTermModeEl.value;
  selectedLaunchMode = val === "claude" || val === "codex" || val === "agy" || val === "pi" ? val : "shell";
  renderMenuFooter();
});

menuTermHarnessEl.addEventListener("change", () => {
  launchEnableHarness = menuTermHarnessEl.checked;
  writeLocal(() => ({ [STORAGE_LAUNCH_ENABLE_HARNESS]: launchEnableHarness }));
});

harnessPillHostEl.addEventListener("click", (e) => {
  const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>("[data-harness-toggle]") : null;
  if (!btn || btn.disabled) return;
  if (harnessModal) {
    if (!isHarnessModalBusy(harnessModal)) {
      closeHarnessModal(false);
    }
    return;
  }
  const sess = selectedSession();
  if (sess) openHarnessModal(sess);
});

harnessModalHostEl.addEventListener("click", (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  const closeBtn = target.closest<HTMLButtonElement>("[data-harness-modal-close]");
  if (closeBtn && !closeBtn.disabled) {
    if (!harnessModal || !isHarnessModalBusy(harnessModal)) closeHarnessModal(true);
    return;
  }
  const featureBtn = target.closest<HTMLButtonElement>("[data-harness-feature]");
  if (featureBtn && !featureBtn.disabled && harnessModal) {
    const key = featureBtn.dataset.harnessFeature;
    if (key === "tasks" || key === "loop" || key === "telemetry") {
      void toggleHarnessFeature(key);
    }
    return;
  }
  const browserBtn = target.closest<HTMLButtonElement>("[data-harness-browser-access]");
  if (browserBtn && !browserBtn.disabled && state) {
    if (!harnessModal || isHarnessModalBusy(harnessModal)) return;
    const seq = harnessModal.openSeq;
    toggleAgentAccessWithPermission(
      state.activeTab,
      state.activeTabAgentAccess ?? null,
      (tabId, url, allowed) => post({ type: "AGENT_ACCESS_SET", tabId, url, allowed }),
      (busy) => {
        if (!harnessModal || harnessModal.openSeq !== seq) return;
        harnessModal = { ...harnessModal, browserBusy: busy };
        renderHarnessModal();
      },
    );
    return;
  }
  const disableBtn = target.closest<HTMLButtonElement>("[data-harness-confirm-disable]");
  if (disableBtn && !disableBtn.disabled) {
    void confirmDisableHarness();
    return;
  }
  const briefSendBtn = target.closest<HTMLButtonElement>("[data-harness-brief-send]");
  if (briefSendBtn && !briefSendBtn.disabled) {
    void sendBriefFromHarnessModal();
    return;
  }
  const briefCopyBtn = target.closest<HTMLButtonElement>("[data-harness-brief-copy]");
  if (briefCopyBtn && !briefCopyBtn.disabled && harnessModal && state) {
    const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
    const sess = resolved.action === "render" ? resolved.session : harnessModal.sessionSnapshot;
    const slug = sess.ticketSlug;
    if (slug) {
      const ticket = (state.tickets ?? []).find((t) => t.slug === slug) ?? null;
      const isDraft = isBackingDraftTicket(ticket, sess);
      const features = effectiveSessionFeatures(sess, { isDraft });
      const text = harnessModal.briefText?.trim() ? harnessModal.briefText : formatCliSessionBrief(slug, features);
      void copyCommand(text, "Copied command guide.", briefCopyBtn, "Couldn't access clipboard to copy guide.");
    }
    return;
  }
  const turnBtn = target.closest<HTMLButtonElement>("[data-harness-turn-into-ticket]");
  if (turnBtn && !turnBtn.disabled && harnessModal && state) {
    if (harnessModal.promoteOpen) {
      harnessModal = { ...harnessModal, promoteOpen: false, error: null };
      harnessModalFocus.aim("[data-harness-turn-into-ticket]");
      renderHarnessModal();
      return;
    }
    const resolved = resolveActiveHarnessModalSession(harnessModal, state.sessions);
    const slug = resolved.action === "render" ? resolved.session.ticketSlug : harnessModal.sessionSnapshot.ticketSlug;
    const ticket = slug ? (state.tickets ?? []).find((t) => t.slug === slug) ?? null : null;
    const sortedProjects = (state.projects ?? []).map((p) => p.name).sort();
    const defaultProj = ticket && sortedProjects.includes(ticket.project) ? ticket.project : (sortedProjects[0] ?? null);
    harnessModal = { ...harnessModal, promoteOpen: true, promoteProject: defaultProj, error: null };
    harnessModalFocus.aim(defaultProj ? "[data-harness-promote-project]" : "[data-harness-promote-cancel]");
    renderHarnessModal();
    return;
  }
  const promoteConfirmBtn = target.closest<HTMLButtonElement>("[data-harness-promote-confirm]");
  if (promoteConfirmBtn && !promoteConfirmBtn.disabled) {
    void confirmPromoteFromHarnessModal();
    return;
  }
  const promoteCancelBtn = target.closest<HTMLButtonElement>("[data-harness-promote-cancel]");
  if (promoteCancelBtn && !promoteCancelBtn.disabled && harnessModal) {
    harnessModal = { ...harnessModal, promoteOpen: false, error: null };
    harnessModalFocus.aim("[data-harness-turn-into-ticket]");
    renderHarnessModal();
  }
});

harnessModalHostEl.addEventListener("change", (e) => {
  if (!harnessModal) return;
  const target = e.target instanceof Element ? e.target : null;
  const briefOpt = target?.closest<HTMLInputElement>("[data-harness-brief-on-attach]");
  if (briefOpt) {
    harnessModal.briefOnAttach = briefOpt.checked;
    return;
  }
  const select = target?.closest<HTMLSelectElement>("[data-harness-promote-project]");
  if (select) {
    harnessModal.promoteProject = select.value;
  }
});

harnessModalHostEl.addEventListener("submit", (e) => {
  const form = e.target instanceof Element ? e.target.closest<HTMLFormElement>("[data-harness-enable-form]") : null;
  if (!form) return;
  e.preventDefault();
  void confirmEnableHarness();
});

harnessModalHostEl.addEventListener("input", (e) => {
  const input = e.target instanceof Element ? e.target.closest<HTMLInputElement>("[data-harness-first-task]") : null;
  if (!input || !harnessModal) return;
  harnessModal.firstTaskDraft = input.value;
});

menuTermGoBtn.addEventListener("click", () => {
  const machine = menuTermMachineEl.value.trim() || null;
  const val = menuTermModeEl.value;
  const choice: "shell" | HarnessId = val === "claude" || val === "codex" || val === "agy" || val === "pi" ? val : "shell";
  requestLaunchTerminal(machine, choice);
});

menuOrchToggleBtn.addEventListener("click", () => {
  menuFooterMode = "orch";
  renderMenuFooter();
  menuOrchSelectEl.focus();
});

menuOrchCancelBtn.addEventListener("click", () => {
  menuFooterMode = "none";
  renderMenuFooter();
});

menuOrchSelectEl.addEventListener("change", () => {
  selectedOrchProject = menuOrchSelectEl.value || null;
  renderMenuFooter();
});

menuOrchGoBtn.addEventListener("click", () => {
  const project = menuOrchSelectEl.value || selectedOrchProject;
  if (project) requestStartOrchestrator(project);
});

for (const btn of workspaceTabBtns) {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.workspaceTab;
    if (tab === "ticket") {
      const slug = workspaceTicketSlug();
      if (slug) seaNav.setRoot({ view: "ticket", slug });
      setWorkspaceTab("ticket");
      return;
    }
    setWorkspaceTab(tab === "threads" ? "threads" : "terminal");
  });
}

pickerBtn.addEventListener("click", async () => {
  // Turning Annotate OFF never needs to prompt for permissions.
  if (state?.pickerActive) {
    post({ type: "PICKER_TOGGLE" });
    return;
  }
  // A local/LAN host's own permission, every subdomain of the preview domain the tab is on, or any other page's one origin.
  const grant = state?.activeTab ? annotateHostGrant(state.activeTab.url, state.previewDomains) : null;
  if (grant) {
    const hasShot = await hasScreenshotPermission();
    screenshotPermissionGranted = hasShot;
    renderScreenshotPermissionStatus();
    if (!hasShot) {
      if (!screenshotPermissionDeclined) {
        const shotGranted = await ensureScreenshotPermission();
        if (!shotGranted) {
          screenshotPermissionDeclined = true;
          const hostAllowed = await hasHostPermission(grant);
          if (!hostAllowed) {
            showToast(
              "warn",
              `Grant Chrome permission for ${grant.label} to annotate (click Annotate again for host-only access, or Enable screenshots in Settings).`,
            );
            return;
          }
          showToast("warn", "Annotating without permanent screenshots — click Enable screenshots in Settings anytime.");
        }
      } else {
        const granted = await ensureHostPermission(grant);
        if (!granted) {
          showToast("warn", `Grant Chrome permission for ${grant.label} to annotate this tab.`);
          return;
        }
      }
    }
  }
  post({ type: "PICKER_TOGGLE" });
});

zoomOutBtn.addEventListener("click", () => applyTermFontSize(termFontSize - 1));
zoomInBtn.addEventListener("click", () => applyTermFontSize(termFontSize + 1));
zoomResetBtn.addEventListener("click", () => applyTermFontSize(TERM_FONT_DEFAULT));

termBox.addEventListener("mousedown", () => {
  if (!liveTerm || !liveTerm.stream || liveTerm.paused) return;
  if (termBox.dataset.theirs === "true") {
    takeTermSize();
  }
  liveTerm.term.focus();
});

// Capture-phase clipboard image paste directly into the live terminal (lands file via `hc put`, types path into PTY stream).
termBox.addEventListener(
  "paste",
  (e: ClipboardEvent) => {
    if (!liveTerm || !liveTerm.stream || liveTerm.paused || liveTerm.ws.readyState !== WebSocket.OPEN) return;
    const image = extractClipboardImage(e.clipboardData);
    if (!image) return;
    e.preventDefault();
    e.stopPropagation();
    void uploadAndInsertTerminalImage(image);
  },
  { capture: true },
);

// Drag-and-drop image files onto the terminal area (prevents Chromium file navigation and reuses upload-and-insert).
termWrap.addEventListener("dragenter", (e: DragEvent) => {
  if (!hasDraggedImageFile(e.dataTransfer)) return;
  e.preventDefault();
  termDragDepth += 1;
  if (liveTerm && liveTerm.stream && !liveTerm.paused) {
    setTermDropOverlayVisible(true);
  }
});

termWrap.addEventListener("dragover", (e: DragEvent) => {
  if (!hasDraggedImageFile(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = liveTerm && liveTerm.stream && !liveTerm.paused ? "copy" : "none";
  }
  if (liveTerm && liveTerm.stream && !liveTerm.paused) {
    setTermDropOverlayVisible(true);
  }
});

termWrap.addEventListener("dragleave", () => {
  if (termDragDepth > 0) termDragDepth -= 1;
  if (termDragDepth === 0) setTermDropOverlayVisible(false);
});

termWrap.addEventListener("drop", (e: DragEvent) => {
  const hasFile = hasDraggedImageFile(e.dataTransfer);
  termDragDepth = 0;
  setTermDropOverlayVisible(false);
  if (!hasFile) return;
  e.preventDefault();
  e.stopPropagation();
  const image = extractDroppedImage(e.dataTransfer);
  if (!image) {
    showToast("warn", "Drop a PNG, JPEG, WebP, or GIF image to paste its path.");
    return;
  }
  void uploadAndInsertTerminalImage(image);
});

if (document.fonts?.ready) {
  void document.fonts.ready.then(() => refitAfterFonts()).catch(() => {});
  document.fonts.addEventListener?.("loadingdone", () => refitAfterFonts());
}

blockedToggleBtn.addEventListener("click", () => {
  if (!blockedPrompt) return;
  blockedBannerExpanded = !blockedBannerExpanded;
  if (blockedBannerExpanded && !blockedPrompt.prompt && !blockedPrompt.loading) {
    void readBlockedPrompt();
  }
  render();
});

blockedRefreshBtn.addEventListener("click", () => {
  if (!blockedPrompt) return;
  if (blockedAnswerCheckTimer !== null) {
    clearTimeout(blockedAnswerCheckTimer);
    blockedAnswerCheckTimer = null;
  }
  void readBlockedPrompt({ unlockOnSuccess: true, stillWaiting: false });
});

blockedTerminalBtn.addEventListener("click", () => setWorkspaceTab("terminal"));

blockedTextForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const current = blockedPrompt;
  const text = blockedTextInput.value.trim();
  if (!current?.prompt?.allowsFreeText || !text) return;
  void answerBlockedPrompt(current.sessionKey, current.prompt, { action: "text", keys: current.prompt.freeTextKeys, text });
});

queuedReadySendBtn.addEventListener("click", () => {
  if (!state || !answeredSessionKey) return;
  void tasksView.deliverQueued(
    queuedThreadsForSession(state.threads, answeredSessionKey).map((t) => t.id),
    queuedAnnotationsForSession(state.annotations ?? [], answeredSessionKey).map((a) => a.id),
  );
});

queuedReadyDismissBtn.addEventListener("click", () => {
  answeredSessionKey = null;
  render();
});

window.addEventListener("unload", () => {
  pageUnloading = true;
  tasksView.setShown(false);
  bg.close();
  detachLiveTerminal();
});

// ── Sea tab (sea-view.ts, sea-nav.ts) ───────────────────────────────────────

/** A session's machine as the Deck's line icon with its name on hover (core/machine-icon.ts). */
function sessionMachineIcon(s: ChromeSessionSummary, focusable: boolean): string {
  const home = !isRemoteSession(s);
  const machine = sessionMachineLabel(s);
  return machineIconHtml(machineIconKind(machine, home), machineTitle(machine, home), machine, focusable).text;
}

const seaActions = createSeaActions({ post, toast: showToast, state: () => state, render: () => render() });

const seaNav = mountSeaNav(ticketRootEl, {
  ask: askHub,
  attach(sessionKey) {
    chooseSession(sessionKey);
    setWorkspaceTab("terminal");
  },
  ...seaActions.deps,
  showTab: (tab) => setWorkspaceTab(tab),
  toast: showToast,
  loopFollowsSession: true,
});
window.addEventListener("pagehide", () => seaNav.destroy());

/** The connected hub's origin, whose /chart and /t/ links open in the Ticket pane. */
function hubOrigin(): string {
  return hubOriginOf(state?.settings ?? { host: "127.0.0.1", port: 8558 });
}

/** The ticket this tab's Ticket tab is for: its workspace's, else the picked session's; null on neither. */
function workspaceTicketSlug(): string | null {
  return state ? (tasksScopeOf(state.activeWorkspace ?? null, selectedSession())?.ticketSlug ?? null) : null;
}

/**
 * Open the full-tab workspace (app.html) on what the panel is on: the
 * Ticket pane's ticket or project, else this tab's ticket, else the Sea.
 * An app tab already open in this window is brought forward and moved
 * there, so repeated clicks never pile up tabs.
 */
async function openFullTab(): Promise<void> {
  const base = chrome.runtime.getURL("");
  const slug = workspaceTicketSlug();
  const ticket = slug && state ? (state.tickets ?? []).find((t) => t.slug === slug) ?? null : null;
  const hideDraft = isBackingDraftTicket(ticket, selectedSession(), Boolean(state?.activeWorkspace?.ticketSlug));
  const url = fullTabAppUrl(base, {
    route: workspaceTab === "ticket" ? seaNav.route() : null,
    ticketSlug: hideDraft ? null : slug,
  });
  try {
    // Told by its page's URL here rather than by a tabs.query `url` pattern, which never matches on the hash.
    const open = (await chrome.tabs.query({ currentWindow: true })).find((t) => isFullTabPageUrl(t.url, base));
    if (open?.id === undefined) await chrome.tabs.create({ url });
    // Already there: only bring it forward, so the page keeps its place.
    else await chrome.tabs.update(open.id, open.url === url ? { active: true } : { active: true, url });
  } catch {
    window.open(url, "_blank", "noopener");
  }
}
openFullTabBtn.addEventListener("click", () => void openFullTab());

/** Show a ticket or project in the Ticket pane; Back returns to the tab it was opened from. Never rebinds this tab's session. */
function openInTicketPane(route: SeaRoute): void {
  seaNav.open(route, workspaceTab === "threads" || workspaceTab === "terminal" ? workspaceTab : null);
  setWorkspaceTab("ticket");
}
interceptHubLinks(document, hubOrigin, openInTicketPane);

function renderTicketPane(): void {
  if (!state) return;
  seaNav.render(state.sea, seaNavContextOf(state, { attachedKey: selectedSession()?.key ?? null, mapping: seaActions.mapping() }));
}

// ── Developer: annotate the panel itself (panel-annotator.ts) ───────────────

function sendPanelAnnotation(sessionKey: string, draft: PanelAnnotationDraft): Promise<AnnotationSendResponse> {
  const requestId = `panel-ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve) => {
    pendingPanelAnnotations.set(requestId, resolve);
    post({ type: "PANEL_ANNOTATION_SEND", requestId, sessionKey, draft });
  });
}

const panelAnnotator = createPanelAnnotator({
  doc: document,
  currentView: () => workspaceTab,
  sessions: () => state?.sessions ?? [],
  chosenSessionKey: () => selectedSession()?.key ?? null,
  send: sendPanelAnnotation,
  toast: showToast,
  onActiveChange: () => render(),
});

function setPanelAnnotateEnabled(enabled: boolean): void {
  panelAnnotateEnabled = enabled;
  if (!enabled) panelAnnotator.stop();
  writeLocal(() => ({ [STORAGE_PANEL_ANNOTATE]: panelAnnotateEnabled }));
  render();
}

waitingAlertsToggle.addEventListener("change", () => post({ type: "WAITING_ALERTS_SET", enabled: waitingAlertsToggle.checked }));
waitingAlertsTestBtn.addEventListener("click", () => post({ type: "WAITING_ALERTS_TEST" }));
panelAnnotateToggle.addEventListener("change", () => setPanelAnnotateEnabled(panelAnnotateToggle.checked));
for (const btn of sidePanelModeBtns) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.sidePanelMode === "global" ? "global" : "per-tab";
    if (!state || mode === state.sidePanelMode) return;
    // Posted inside the click: the background keeps cuddy open on this tab with the click's gesture.
    post({ type: "SIDE_PANEL_MODE_SET", mode, tabId: state.activeTab?.tabId ?? null });
  });
}
panelAnnotateStartBtn.addEventListener("click", () => panelAnnotator.start());
panelInspectBtn.addEventListener("click", () => (panelAnnotator.isActive() ? panelAnnotator.stop() : panelAnnotator.start()));

// ── Incoming background messages ────────────────────────────────────────────

function handleBgMessage(msg: BgToPanelMessage): void {
  if (msg.type === "STATE_SNAPSHOT") {
    state = msg.state;
    if (state.connection !== "connected") threadShotCache.reset();
    render();
    return;
  }
  if (msg.type === "BACKEND_ACTION_RESULT") {
    const prev = pendingBackendAction?.requestId === msg.requestId ? pendingBackendAction : null;
    if (prev) pendingBackendAction = null;
    if (state && msg.terminalBackend) {
      state = { ...state, terminalBackend: msg.terminalBackend };
    }
    lastMachinesRenderKey = "";

    if (msg.action === "daemon") {
      if (msg.ok) {
        const text = msg.detail ?? "Daemon action completed.";
        daemonFeedback = { tone: "info", text };
        showToast("info", text);
      } else {
        const text = msg.error ?? "Daemon action failed.";
        daemonFeedback = { tone: "error", text };
        showToast("error", text);
      }
      render();
      return;
    }

    if (msg.ok && msg.authSessionKey) {
      if (state) {
        let nextSessions = state.sessions;
        if (msg.authSession) {
          const authSess = msg.authSession;
          nextSessions = nextSessions.some((s) => s.key === authSess.key)
            ? nextSessions.map((s) => (s.key === authSess.key ? authSess : s))
            : [...nextSessions, authSess];
        }
        const nextTabSessions = state.activeTab
          ? { ...(state.tabSessions ?? {}), [state.activeTab.tabId]: msg.authSessionKey }
          : state.tabSessions;
        state = { ...state, sessions: nextSessions, tabSessions: nextTabSessions };
      }
      chosenSessionKey = msg.authSessionKey;
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      machinesFeedback = null;
      showToast("info", msg.detail ?? "Interactive SSH terminal opened — complete authentication below.");
      setWorkspaceTab("terminal");
      return;
    }

    if (msg.action === "machine.add") {
      if (msg.ok) {
        machineTargetInput.value = "";
        machineNameInput.value = "";
        machineAddOpen = false;
        machineAddNeedsAuth = null;
        const text = msg.detail ?? "Remote host added.";
        machinesFeedback = { tone: "info", text };
        showToast("info", text);
      } else if (msg.needsInteractiveAuth) {
        machineAddOpen = true;
        const errText = msg.error ?? "SSH requires interactive authentication.";
        machineAddNeedsAuth = {
          target: prev?.target ?? machineTargetInput.value.trim(),
          name: prev?.name ?? (machineNameInput.value.trim() || undefined),
          message: msg.hint ? `${errText} — ${msg.hint}` : errText,
        };
        machinesFeedback = null;
        showToast("warn", "SSH needs interactive login — click Open Terminal to Authenticate.");
      } else {
        const text = msg.error ?? "Failed to add host.";
        machinesFeedback = { tone: "error", text };
        showToast("error", text);
      }
      render();
      return;
    }

    if (msg.ok) {
      if (msg.action === "machine.rename") {
        renamingMachine = null;
        renameDraft = "";
      }
      if (msg.action === "machine.remove") {
        confirmRemoveMachine = null;
      }
      const text = msg.detail ?? "Host updated.";
      machinesFeedback = { tone: "info", text };
      showToast("info", text);
    } else {
      const text = msg.error ?? `Host action (${msg.action}) failed.`;
      machinesFeedback = { tone: "error", text };
      showToast("error", text);
    }
    render();
    return;
  }
  if (msg.type === "TERMINAL_LAUNCH_RESULT") {
    if (pendingTermLaunch?.requestId === msg.requestId) {
      pendingTermLaunch = null;
    }
    if (msg.ok && msg.session) {
      const sess = msg.session;
      if (state) {
        const sameTerm = (s: ChromeSessionSummary) =>
          s.key !== sess.key && sess.terminalAddress !== null && s.backend === sess.backend && s.terminalAddress === sess.terminalAddress;
        const base = state.sessions.filter((s) => !sameTerm(s));
        const nextSessions = base.some((s) => s.key === sess.key)
          ? base.map((s) => (s.key === sess.key ? sess : s))
          : [...base, sess];
        const nextTabSessions = state.activeTab
          ? { ...(state.tabSessions ?? {}), [state.activeTab.tabId]: sess.key }
          : state.tabSessions;
        state = { ...state, selectedSessionKey: sess.key, sessions: nextSessions, tabSessions: nextTabSessions };
      }
      chosenSessionKey = sess.key;
      if (msg.warning) {
        showToast("warn", msg.warning);
      } else {
        const where = isRemoteSession(sess) ? ` on ${sess.machine}` : "";
        showToast("info", `Launched ${sessionTitle(sess)}${where}.`);
      }
      setWorkspaceTab("terminal");
      return;
    }
    showToast("error", msg.error ?? "Failed to launch terminal.");
    render();
    return;
  }
  if (msg.type === "ORCHESTRATOR_START_RESULT") {
    if (seaActions.handleMessage(msg)) return;
    if (pendingOrchStart?.requestId !== msg.requestId) return;
    pendingOrchStart = null;
    if (msg.ok && msg.session) {
      const sess = msg.session;
      if (state) {
        if (!state.sessions.some((s) => s.key === sess.key)) {
          state = { ...state, sessions: [...state.sessions, sess] };
        }
      }
      chosenSessionKey = sess.key;
      showToast(
        "info",
        msg.created
          ? `Started ${sessionTitle(sess)} on Neon XHigh.`
          : `Attached ${sessionTitle(sess)}.`,
      );
      setWorkspaceTab("terminal");
      return;
    }
    showToast("error", msg.error ?? "Failed to start project orchestrator.");
    render();
    return;
  }
  if (msg.type === "THREAD_MUTATION_RESULT" && msg.ok && msg.thread && state) {
    // The panel's state takes what the hub answered at once; the tab says how it went.
    const updated = msg.thread;
    state = { ...state, threads: state.threads.map((th) => (th.id === updated.id ? updated : th)) };
  }
  if (tasksView.handleMessage(msg)) return;
  if (msg.type === "THREAD_FOCUS_PANEL") {
    tasksView.openThread(msg.threadId);
    return;
  }
  if (msg.type === "SHOW_TASKS") {
    tasksView.showTicketTasks();
    return;
  }
  if (seaActions.handleMessage(msg)) return;
  if (msg.type === "PANEL_ANNOTATION_RESULT") {
    const resolve = pendingPanelAnnotations.get(msg.requestId);
    pendingPanelAnnotations.delete(msg.requestId);
    resolve?.(msg.response);
    return;
  }
  if (msg.type === "TOAST") {
    showToast(msg.tone, msg.message);
  }
}

termThemeSelect.replaceChildren(...TERM_THEME_CHOICES.map(([id, label]) => new Option(label, id)));
termThemeSelect.addEventListener("change", () => applyTermTheme(normalizeTermThemeId(termThemeSelect.value)));
applyTermFontSize(TERM_FONT_DEFAULT, false);
applyTermTheme(TERM_THEME_DEFAULT, false);
loadPanelPrefs();
void refreshScreenshotPermissionStatus();
post({ type: "STATE_GET" });
