/**
 * MV3 background service worker for the cuddy extension.
 *
 * - Connects strictly to `ws://<host>:<port>/chrome/ws` on localhost or a
 *   private LAN host (e.g. `192.168.0.10`) with the bearer token stored in
 *   `chrome.storage.local`.
 * - Tracks open localhost & private-LAN tabs, and tabs on the hub's preview
 *   domains (`isWorkspaceTabUrl`), and syncs them to `cuddy serve`. The hub
 *   connection itself stays strictly localhost or private LAN.
 * - Dispatches immediate in-page annotations (`ANNOTATION_SEND`) as single-pin
 *   `feedback.send` batches with optional cropped & annotated PNGs via OffscreenCanvas,
 *   from any http(s) page he annotates (`isAnnotatablePage`). Its page script goes
 *   into a page that isn't a workspace tab only on his Annotate, or while a pin or
 *   draft of his is on it; that never opens the page to agents.
 * - Answers bidirectional `rpc.request` calls (`tabs.list`, `tab.snapshot`,
 *   `tab.highlight`, `tab.act`, `tab.diagnostics`) from `cuddy serve` / `cuddy mcp`.
 * - Starts the page diagnostics recorder (console errors, failed requests) in
 *   the page's own world on every tab agents may read: registered at
 *   `document_start` for localhost, injected for private-LAN tabs and sites the
 *   user allowed, never anywhere else.
 * - Decides which tabs agents may read and drive (`agent-access.ts`):
 *   localhost/LAN by default, other sites only per `(tabId, origin)` while the
 *   user allows them, every grant forgotten on close, cross-origin navigation,
 *   Stop, or Chrome restart.
 * - Drives those tabs for agents through `chrome.debugger` (`agent-control.ts`),
 *   attaching only once access is settled and detaching on Stop, close, a
 *   revoking navigation, or idle.
 * - Opens cuddy per tab by default (toolbar button, Alt+Shift+D, a pin's
 *   "Reply in panel"), or as one window-wide panel (`sidepanel-mode.ts`).
 * - Hears the hub's rebuilt extension live (`extension.build`) and, with
 *   auto-reload on, reloads itself once its own folder holds a new build (a
 *   watcher command keeps it current), never twice for the same one
 *   (`auto-reload.ts`).
 */
import {
  CHROME_PROTOCOL_VERSION,
  hubHosts,
  isLocalOrLanHost,
  isLocalOrLanUrl,
  isWorkspaceTabUrl,
  matchWorkspaceForUrl,
  normalizePageKey,
  normalizePreviewDomains,
  pendingAnnotationPins,
  previewDomainPatterns,
  webPageUrl,
  type AnnotationThread,
  type BackendActionKind,
  type ChromeAnnotationSummary,
  type ChromeBinding,
  type ChromeProjectSummary,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeTaskSummary,
  type ChromeTelemetrySettings,
  type LoopSnapshot,
  type ChromeTerminalBackendInfo,
  type ChromeTicketSummary,
  type ChromeWorkspaceEntry,
  type WorkspaceMatchOptions,
  type ClientMessage,
  type ElementRect,
  type FeedbackBatch,
  type FeedbackPin,
  type HarnessFeatures,
  type HarnessFeaturesPatch,
  type ServerMessage,
} from "../../src/core/chrome-protocol";
import { httpOriginOf, type BrowserAction } from "../../src/core/chrome-actions";
import { buildDiagnosticsScriptMatches, diagnosticsHostPatterns, type DiagnosticsBuffer, type PageErrorDigest } from "../../src/core/chrome-diagnostics";
import {
  agentAccessDeniedMessage,
  agentAccessState,
  followAgentNavigation,
  forgetAgentTab,
  isAgentOpen,
  normalizeAgentPolicy,
  originPermissionPattern,
  pruneAgentPolicy,
  setAgentAccess,
  type AgentAccessPolicy,
} from "./agent-access";
import { annotateViewportPng, cropElementPng } from "./annotate-image";
import {
  DEV_BUILD_ID,
  autoReloadTarget,
  isUpdateAvailable,
  readDiskBuildId,
  reloadForAfterServerBuild,
  reloadStateAtStartup,
  shouldWatchDiskBuild,
  type AutoReloadAttempt,
} from "./auto-reload";
import {
  ANNOTATE_WEB_PAGE_HINT,
  MENU_ANNOTATE_PAGE,
  MENU_SEND_SELECTION,
  NO_SELECTION_TARGET_HINT,
  registerContextMenus,
  selectionTarget,
} from "./context-menus";
import { createAgentControl } from "./agent-control";
import { AGENT_HOST_ID } from "./dom-extract";
import { AgentActionError } from "./cdp-driver";
import type {
  AnnotationSendResponse,
  BgToContentMessage,
  BgToPanelMessage,
  ConnectionStatus,
  ContentToBgMessage,
  ExtensionSettings,
  ExtensionStateSnapshot,
  PanelHubRequest,
  PanelHubResult,
  PanelToBgMessage,
  PinDraft,
  PinPresence,
  SavedAnnotationDraft,
} from "./messages";
import {
  clearAnnotationDraft,
  computeBindingsToResync,
  createAnnotationSendLedger,
  formatScreenshotCaptureWarning,
  getAnnotationDraft,
  pruneAnnotationDrafts,
  pruneClosedTabSessions,
  restorableDraft,
  selectActiveTabCandidate,
  shouldRestoreDraftOnComplete,
  upsertAnnotationDraft,
  type CaptureTabResult,
} from "./resilience";
import {
  ALERT_ID_PREFIX,
  BADGE_TEXT_COLOR,
  UNSEEDED_TRACKER,
  alertContent,
  alertId,
  badgeState,
  normalizeAlertTargets,
  planJump,
  rememberAlertTarget,
  sameBadge,
  trackAlerts,
  waitingSessions,
  type AlertTarget,
  type AlertTracker,
  type BadgeState,
} from "./notifications";
import { panelAnnotationMessage, panelPageUrl } from "./panel-annotator";
import { PANEL_PORT_NAME } from "./panel-port";
import {
  DEFAULT_SIDE_PANEL_MODE,
  modeBaselineOps,
  normalizeSidePanelMode,
  openPanelOps,
  panelScopeFromUrl,
  panelShowsTab,
  panelTab,
  switchModeOps,
  togglePanelOps,
  workspaceTabPanelOps,
  type PanelOp,
  type PanelScope,
  type SidePanelMode,
} from "./sidepanel-mode";
import { formatTabHost, hostForUrl, resolveTabSessionKey, shortSessionLabel } from "./session-format";
import {
  adoptedSessions,
  detachedSessions,
  followSessionKeys,
  normalizeKnownRunTerminals,
  sessionKeyMoves,
  syncKnownRunTerminals,
} from "./session-follow";
import {
  existingWorkspaceTab,
  isHubTicketPage,
  openTabIndex,
  tabGroupPlan,
  workspaceTabRequest,
  type OpenTabIndex,
  type WorkspaceTabRequest,
} from "./tab-focus";
import {
  startStorageLoad,
  STORAGE_AUTO_RELOAD,
  STORAGE_AUTO_RELOAD_ATTEMPT,
  STORAGE_INCLUDE_SHOT,
  STORAGE_KNOWN_RUN_TERMINALS,
  STORAGE_PREFERRED,
  STORAGE_RELOAD_FOR,
  STORAGE_SELECTED_SESSION,
  STORAGE_SETTINGS,
  STORAGE_SIDE_PANEL_MODE,
  STORAGE_READY,
} from "./storage-keys";
import { activeThreadsForPage, pageThreadIndexMap, QUEUED_HINT } from "./thread-format";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8558;
const CLIENT_BUILD_ID = typeof __CUDDY_EXT_BUILD_ID__ === "string" && __CUDDY_EXT_BUILD_ID__ ? __CUDDY_EXT_BUILD_ID__ : DEV_BUILD_ID;
const CLIENT_VERSION =
  typeof __CUDDY_EXT_VERSION__ === "string" && __CUDDY_EXT_VERSION__
    ? __CUDDY_EXT_VERSION__
    : (chrome.runtime?.getManifest?.().version_name ?? chrome.runtime?.getManifest?.().version ?? "dev");
const KEEPALIVE_ALARM = "cuddy-chrome-keepalive";
const STORAGE_TAB_SESSIONS = "cuddy_tab_sessions";
const STORAGE_ANNOTATION_DRAFTS = "cuddy_annotation_drafts";
/** Session storage only: agent grants never outlive the browser session. */
const STORAGE_AGENT_ACCESS = "cuddy_agent_access";
const STORAGE_WAITING_ALERTS = "waitingNotificationsEnabled";
/** Session storage: where each shown alert jumps to, so a click still lands after the worker slept. */
const STORAGE_ALERT_TARGETS = "cuddy_alert_targets";
/**
 * This worker's read of its settings (loadLocalState), started as the worker
 * starts and tried until it succeeds. Nothing else writes chrome.storage.local
 * before it has: bootstrap, and so every connect, waits on it, and writes go
 * through setLocal. Pages ask for it (STORAGE_READY).
 */
const storedSettings = startStorageLoad(loadLocalState, { log: (message) => console.warn(`[cuddy] ${message}`) });

/** Write to chrome.storage.local once that read has succeeded; `items` is read then, so it carries what is current. */
function setLocal(items: () => Record<string, unknown>): void {
  void storedSettings.ready.then(() => chrome.storage.local.set(items())).catch(() => {});
}

/** How often the extension re-reads its own folder's `build-info.json` while it watches for an update landing there. */
const DISK_BUILD_POLL_MS = 1_500;
const MAX_WS_BATCH_BYTES = 20 << 20;
const MAX_PANEL_IMAGE_BYTES = 10 * 1024 * 1024;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
/** Data URL prefix + base64 encoding of the 8-byte PNG signature (`\x89PNG\r\n\x1a\n`). */
const PNG_DATA_URL_MAGIC = `${PNG_DATA_URL_PREFIX}iVBORw0KGgo`;
const ANNOTATION_TIMEOUT_MS = 15_000;
/** How long a Side Panel hub request (prompt read or answer, queued Send) waits for its result. */
const HUB_REQUEST_TIMEOUT_MS = 15_000;
/** A Reply & Unblock waits for its send, and `hc send` waits up to 90 s for a draft typed in the session first. */
const UNBLOCK_REPLY_TIMEOUT_MS = 100_000;
/** Making a ticket's workspace fetches its origin and checks out a worktree: far past a read's wait on a big repo. */
const WORKSPACE_CREATE_TIMEOUT_MS = 180_000;
/** Settings mutations (config.yaml, project edit/archive, cuddy.yaml) may wait on a 30 s Caddy reload. */
const SETTINGS_MUTATION_TIMEOUT_MS = 45_000;
/** Adding a project may clone a remote git repository before registering it. */
const PROJECT_ADD_TIMEOUT_MS = 120_000;
/** Running `cuddy doctor --json` probes external tools and services on demand. */
const DOCTOR_TIMEOUT_MS = 60_000;
/** Starting a project orchestrator launches a terminal and agent session. */
const ORCHESTRATOR_START_TIMEOUT_MS = 30_000;
/** A reply's fresh screenshots are best-effort: past this, the reply goes without them. */
const REPLY_SHOT_TIMEOUT_MS = 2_500;
const SAFE_TICKET_SLUG = /^[a-zA-Z0-9._-]+$/;
const PAGE_DIAGNOSTICS_SCRIPT = "page-diagnostics-main.js";
const PAGE_DIAGNOSTICS_SCRIPT_ID = "cuddy-page-diagnostics";

let settings: ExtensionSettings = { host: DEFAULT_HOST, port: DEFAULT_PORT, token: "" };
let preferredSessions: Record<string, string> = {};
let tabSessions: Record<number, string> = {};
let annotationDrafts: Record<string, SavedAnnotationDraft> = {};
let agentPolicy: AgentAccessPolicy = {};
let selectedSessionKey: string | null = null;
/** Bounded `run:<id> -> <backend>:<terminalAddress>` map persisted across MV3 worker restarts so cold reconnects follow detached runs back to their terminal. */
let knownRunTerminals: Record<string, string> = {};
let includeShotDefault = true;
/** Desktop alerts are opt-in: off until he turns them on in Settings. */
let waitingAlertsEnabled = false;
let alertTracker: AlertTracker = UNSEEDED_TRACKER;
let alertTargets: Record<string, AlertTarget> = {};
/** The badge last handed to `chrome.action`; null until the first sync, so that one always applies. */
let shownBadge: BadgeState | null = null;
/** Defaults before storage loads, so a toolbar click that wakes the worker still acts at once. */
let sidePanelMode: SidePanelMode = DEFAULT_SIDE_PANEL_MODE;
let connection: ConnectionStatus = "no_token";
let connectionError: string | null = null;
let serverExtensionVersion: string | null = null;
let serverBuildId: string | null = null;
/** On by default: a folder a watcher keeps current reloads into each new build at once. */
let autoReloadOnUpdate = true;
let reloadFor: string | null = null;
let autoReloadAttempt: AutoReloadAttempt | null = null;
let diskBuildTimer: ReturnType<typeof setInterval> | null = null;
let diskBuildChecking = false;
let reloading = false;
let terminalBackend: ChromeTerminalBackendInfo | null = null;
let telemetrySettings: ChromeTelemetrySettings | null = null;
let socketWelcomed = false;

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let storageLoaded = false;
const wsConnectWaiters = new Set<(connected: boolean) => void>();

let sessions: ChromeSessionSummary[] = [];
/** Monotonic counter bumped on every hub `welcome` and `sessions.updated` so stale `session.configure.result` responses never clobber fresher features. */
let sessionsVersion = 0;
let projects: ChromeProjectSummary[] = [];
let bindings: ChromeBinding[] = [];
let allowedTabs: ChromeTab[] = [];
/** Non-local tabs the user opened to agents, each stamped with the origin its grant covers. */
let grantedTabs: ChromeTab[] = [];
let activeTab: ChromeTab | null = null;
/** Every open tab, so a tab's own panel can show its tab while another one is active. */
let openTabsById = new Map<number, ChromeTab>();
let pickerTabId: number | null = null;
let threads: AnnotationThread[] = [];
let tickets: ChromeTicketSummary[] = [];
let tasks: ChromeTaskSummary[] = [];
/** The loops of the tickets with a live workspace, by ticket slug. */
let loops: Record<string, LoopSnapshot> = {};
/** Every pending annotation: the Tasks tab's Pending triage, and pins on their pages until triaged. */
let annotations: ChromeAnnotationSummary[] = [];

/** The pins a page draws: its threads, and the pending annotations not yet triaged into one (pendingAnnotationPins). */
const pagePins = (): AnnotationThread[] => [...threads, ...pendingAnnotationPins(annotations)];

/** A pushed `loops`, when the hub sent one: an older hub sends none. */
const loopsOf = (v: unknown): Record<string, LoopSnapshot> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, LoopSnapshot>) : null);
/** The live workspaces, from the hub: a tab on one's app belongs to its agent and its pins to its ticket. */
let workspaces: ChromeWorkspaceEntry[] = [];
/** The hub's preview domains (config.yaml): tabs on their subdomains are workspace tabs, bound and annotated like local ones. */
let previewDomains: string[] = [];
let sea: ChromeSeaSnapshot | null = null;
/** Panel messages for a tab whose panel wasn't open yet (latest of each type), delivered when a panel showing that tab connects. */
let pendingPanelMessages: { tabId: number; msg: BgToPanelMessage }[] = [];
const windowTabSeq = new Map<number, number>();
const tabStatuses = new Map<number, string>();
const tabWorkspaceOrigins = new Map<number, string>();
/** What each tab's page last reported of its pins (PIN_STATES), for the page it was on then. */
const tabPinStates = new Map<number, { pageKey: string; states: Record<string, PinPresence> }>();

/** `tab`'s pins as its page reported them, when that report is of the page it shows now. */
function pinStatesOf(tab: ChromeTab | null): Record<string, PinPresence> {
  const known = tab ? tabPinStates.get(tab.tabId) : undefined;
  return known && known.pageKey === normalizePageKey(tab!.url) ? known.states : {};
}
let refreshTabsSeq = 0;

interface PendingAnnotation {
  /** What the user sent, as its toasts name it. */
  noun: "comment" | "selection";
  /** The page tab the comment came from; null for the Side Panel's own annotations and for selections. */
  tabId: number | null;
  pageKey: string;
  targetLabel: string;
  screenshotAttached: boolean;
  screenshotWarning: string | null;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: AnnotationSendResponse) => void;
}
const pendingAnnotations = new Map<string, PendingAnnotation>();
const annotationSends = createAnnotationSendLedger();
const pendingOrchestratorStarts = new Map<
  string,
  { tabId?: number; localTabId?: number; url?: string; title?: string; preserveSelection?: boolean; timer: ReturnType<typeof setTimeout> }
>();
const pendingTerminalLaunches = new Map<string, { tabId?: number; localTabId?: number; url?: string; title?: string }>();
const pendingBackendActions = new Map<string, { action: BackendActionKind; localTabId?: number }>();
const pendingProjectMaps = new Set<string>();
/** Side Panel hub requests awaiting their `*.result`: each as asked, its `sessionsVersion` when sent, and how it fails on a timeout or a closed socket. */
interface PendingHubRequestEntry {
  req: PanelHubRequest;
  timer: ReturnType<typeof setTimeout>;
  fail: (message: string) => void;
  sessionsVersion: number;
  configuredFeatures?: HarnessFeaturesPatch;
}
const pendingHubRequests = new Map<string, PendingHubRequestEntry>();

function bumpWindowSeq(windowId?: number): void {
  if (typeof windowId === "number") {
    windowTabSeq.set(windowId, (windowTabSeq.get(windowId) ?? 0) + 1);
  } else {
    for (const key of windowTabSeq.keys()) windowTabSeq.set(key, (windowTabSeq.get(key) ?? 0) + 1);
  }
}

/** Connected pages, each with the tab whose panel messages it takes (panelScopeFromUrl): every one hears the state and broadcasts. */
const panelPorts = new Map<chrome.runtime.Port, PanelScope>();

// ── Initialization ──────────────────────────────────────────────────────────

/**
 * Runs Chrome side panel calls in order with no await between them: the
 * user gesture behind a click only lasts until this function returns, and
 * `sidePanel.open` refuses to run without it.
 */
function runPanelOps(ops: readonly PanelOp[]): void {
  const sidePanel = chrome.sidePanel;
  for (const o of ops) {
    const pending =
      o.op === "behavior"
        ? sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: o.openPanelOnActionClick })
        : o.op === "options"
          ? sidePanel?.setOptions?.({
              ...(o.tabId === undefined ? {} : { tabId: o.tabId }),
              ...(o.path === undefined ? {} : { path: o.path }),
              enabled: o.enabled,
            })
          : sidePanel?.open?.({ tabId: o.tabId });
    void pending?.catch(() => {});
  }
}

/** Tabs whose own panel is open: its page stays connected even while the tab is in the background. */
function openPanelTabIds(): Set<number> {
  const ids = new Set<number>();
  for (const scope of panelPorts.values()) if (typeof scope === "number") ids.add(scope);
  return ids;
}

function togglePanel(tabId: number): void {
  runPanelOps(togglePanelOps(sidePanelMode, tabId, openPanelTabIds()));
}

/** Tabs that already have their own panel options; Chrome gives those tabs their own panel even in global mode. */
async function tabsWithOwnPanel(): Promise<number[]> {
  const sidePanel = chrome.sidePanel;
  if (!sidePanel?.getOptions) return [];
  const ids = (await chrome.tabs.query({})).map((t) => t.id).filter((id): id is number => typeof id === "number");
  const options = await Promise.all(ids.map((tabId) => sidePanel.getOptions!({ tabId }).catch(() => null)));
  return ids.filter((tabId, i) => options[i]?.tabId === tabId);
}

/** Settings' "Side panel" switch. Runs synchronously first: keeping cuddy open on the current tab needs the click's gesture. */
function setSidePanelMode(mode: SidePanelMode, currentTabId: number | null): void {
  sidePanelMode = mode;
  setLocal(() => ({ [STORAGE_SIDE_PANEL_MODE]: mode }));
  if (mode === "per-tab") {
    runPanelOps(switchModeOps(mode, { currentTabId, tabsWithOwnPanel: [] }));
  } else {
    void tabsWithOwnPanel().then((ids) => runPanelOps(switchModeOps(mode, { currentTabId, tabsWithOwnPanel: ids })));
  }
  broadcastState();
}

chrome.action?.onClicked?.addListener((tab) => {
  // Only fires in per-tab mode; in global mode Chrome opens the shared panel itself.
  if (typeof tab.id === "number") togglePanel(tab.id);
});
chrome.alarms?.create?.(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  storedSettings.retryNow();
  void ready.then(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWs({ type: "ping" });
    } else if (ws && ws.readyState === WebSocket.CONNECTING) {
      return;
    } else if (settings.token && connection !== "auth_error") {
      connectWs();
    }
  });
});

async function loadTabSessions(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_TAB_SESSIONS]);
    const raw = stored[STORAGE_TAB_SESSIONS];
    if (!raw || typeof raw !== "object") return;
    const next: Record<number, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const id = Number(k);
      if (Number.isInteger(id) && id >= 0 && typeof v === "string" && v.trim()) {
        next[id] = v.trim();
      }
    }
    tabSessions = next;
  } catch {
    // Fallback to in-memory map if chrome.storage.session is unavailable.
  }
}

function persistTabSessions(): void {
  try {
    const area = chrome.storage?.session;
    if (!area?.set) return;
    void area.set({ [STORAGE_TAB_SESSIONS]: tabSessions }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

function setTabSession(tabId: number, sessionKey: string): void {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const clean = sessionKey.trim();
  if (!clean) return;
  if (tabSessions[tabId] === clean) return;
  tabSessions = { ...tabSessions, [tabId]: clean };
  persistTabSessions();
}

function removeTabSession(tabId: number): void {
  if (!(tabId in tabSessions)) return;
  const next = { ...tabSessions };
  delete next[tabId];
  tabSessions = next;
  persistTabSessions();
}

async function loadAnnotationDrafts(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_ANNOTATION_DRAFTS]);
    const raw = stored[STORAGE_ANNOTATION_DRAFTS];
    if (!raw || typeof raw !== "object") return;
    const { drafts } = pruneAnnotationDrafts(raw as Record<string, SavedAnnotationDraft>, {
      storageLoaded: false,
    });
    annotationDrafts = drafts;
  } catch {
    // Fallback to in-memory map if chrome.storage.session is unavailable.
  }
}

function persistAnnotationDrafts(): void {
  try {
    const area = chrome.storage?.session;
    if (!area?.set) return;
    void area.set({ [STORAGE_ANNOTATION_DRAFTS]: annotationDrafts }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

function saveTabDraft(tabId: number, draft: SavedAnnotationDraft): void {
  annotationDrafts = upsertAnnotationDraft(annotationDrafts, tabId, draft);
  persistAnnotationDrafts();
}

function clearTabDraft(tabId: number, pageKey?: string): void {
  const res = clearAnnotationDraft(annotationDrafts, tabId, pageKey);
  if (!res.changed) return;
  annotationDrafts = res.drafts;
  persistAnnotationDrafts();
}

async function loadAgentPolicy(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_AGENT_ACCESS]);
    agentPolicy = normalizeAgentPolicy(stored[STORAGE_AGENT_ACCESS]);
  } catch {
    // Without session storage the policy lives in memory only, which is stricter, never looser.
  }
}

function setAgentPolicy(next: AgentAccessPolicy): void {
  if (next === agentPolicy) return;
  agentPolicy = next;
  try {
    const area = chrome.storage?.session;
    if (area?.set) void area.set({ [STORAGE_AGENT_ACCESS]: agentPolicy }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

async function loadAlertTargets(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_ALERT_TARGETS]);
    alertTargets = normalizeAlertTargets(stored[STORAGE_ALERT_TARGETS]);
  } catch {
    // Without session storage, targets live in memory: a click after the worker slept opens the Deck.
  }
}

function setAlertTargets(next: Record<string, AlertTarget>): void {
  alertTargets = next;
  try {
    const area = chrome.storage?.session;
    if (area?.set) void area.set({ [STORAGE_ALERT_TARGETS]: alertTargets }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

/** Tabs the hub binds to a session, and screenshots and the page script by default: localhost, the private LAN, and the hub's preview domains. */
function isWorkspaceTab(url: string): boolean {
  return isWorkspaceTabUrl(url, previewDomains);
}

/**
 * Pages he may annotate: any http(s) page. Wider than isWorkspaceTab on
 * purpose: an annotation starts only from his own click and carries only what
 * he wrote and its screenshot. Hub bindings and every agent tool stay on
 * workspace tabs and the sites he opened to agents (agent-access.ts).
 */
function isAnnotatablePage(url: string): boolean {
  return webPageUrl(url) !== null;
}

/**
 * Exact normalized web document match (page key + query + hash). On public sites
 * a different query or hash often shows a completely different document
 * (`?doc=public` vs `?doc=private`), so reply screenshots never cross them.
 */
function sameWebDocument(a: string, b: string): boolean {
  const ua = webPageUrl(a);
  const ub = webPageUrl(b);
  if (!ua || !ub) return false;
  const pa = new URL(ua);
  const pb = new URL(ub);
  return normalizePageKey(ua) === normalizePageKey(ub) && pa.search === pb.search && pa.hash === pb.hash;
}

/**
 * Whether a panel's pin action may put the page script into `tab`: any
 * workspace tab, and any other web page only while one of his pins is on it,
 * so a site he never annotated never gets it.
 */
function mayInjectForPins(tab: ChromeTab): boolean {
  return isWorkspaceTab(tab.url) || (isAnnotatablePage(tab.url) && activeThreadsForPage(pagePins(), tab.url).length > 0);
}

/** Remember `sessionKey` as the agent for a workspace tab's site, so a new tab there annotates to it too. */
function rememberSiteSession(url: string, sessionKey: string): void {
  const origin = httpOriginOf(url);
  if (!origin || preferredSessions[origin] === sessionKey) return;
  preferredSessions = { ...preferredSessions, [origin]: sessionKey };
  setLocal(() => ({ [STORAGE_PREFERRED]: preferredSessions }));
}

/**
 * Adopt the hub's preview domains (none from an older hub). True when they
 * changed, so which tabs are workspace tabs did too: the page diagnostics
 * recorder's hosts follow at once; the caller re-reads the tabs.
 */
function adoptPreviewDomains(raw: unknown): boolean {
  const next = normalizePreviewDomains(raw);
  if (next.length === previewDomains.length && next.every((d, i) => d === previewDomains[i])) return false;
  previewDomains = next;
  void registerPageDiagnostics();
  return true;
}

/** Tabs cuddy serve hears about: every workspace tab, plus the other tabs agents were allowed on (a granted preview tab once, with its grant). */
function syncedTabs(): ChromeTab[] {
  const granted = new Set(grantedTabs.map((t) => t.tabId));
  return [...allowedTabs.filter((t) => !granted.has(t.tabId)), ...grantedTabs];
}

/**
 * This worker's settings from chrome.storage.local: startStorageLoad's
 * `load`, so should it throw it is tried again with the worker kept unready. A failed read is never taken for no settings: its defaults
 * would leave him unpaired and could be written over his token.
 */
async function loadLocalState(): Promise<void> {
  const stored = await chrome.storage.local.get([
    STORAGE_SETTINGS,
    STORAGE_PREFERRED,
    STORAGE_SELECTED_SESSION,
    STORAGE_KNOWN_RUN_TERMINALS,
    STORAGE_INCLUDE_SHOT,
    STORAGE_WAITING_ALERTS,
    STORAGE_SIDE_PANEL_MODE,
    STORAGE_AUTO_RELOAD,
    STORAGE_RELOAD_FOR,
    STORAGE_AUTO_RELOAD_ATTEMPT,
  ]);
  if (stored[STORAGE_SETTINGS]) {
    const s = stored[STORAGE_SETTINGS] as Partial<ExtensionSettings>;
    settings = {
      host: normalizeHost(s.host),
      port: normalizePort(s.port),
      token: typeof s.token === "string" ? s.token.trim() : "",
    };
  }
  if (stored[STORAGE_PREFERRED] && typeof stored[STORAGE_PREFERRED] === "object") {
    preferredSessions = stored[STORAGE_PREFERRED] as Record<string, string>;
  }
  if (typeof stored[STORAGE_SELECTED_SESSION] === "string" && stored[STORAGE_SELECTED_SESSION].trim()) {
    selectedSessionKey = stored[STORAGE_SELECTED_SESSION].trim();
  }
  knownRunTerminals = normalizeKnownRunTerminals(stored[STORAGE_KNOWN_RUN_TERMINALS]);
  if (typeof stored[STORAGE_INCLUDE_SHOT] === "boolean") {
    includeShotDefault = stored[STORAGE_INCLUDE_SHOT];
  }
  waitingAlertsEnabled = stored[STORAGE_WAITING_ALERTS] === true;
  sidePanelMode = normalizeSidePanelMode(stored[STORAGE_SIDE_PANEL_MODE]);
  autoReloadOnUpdate = stored[STORAGE_AUTO_RELOAD] !== false;
  ({ reloadFor, autoReloadAttempt } = adoptReloadState(stored[STORAGE_RELOAD_FOR], stored[STORAGE_AUTO_RELOAD_ATTEMPT]));
}

async function bootstrap(): Promise<void> {
  // Until the read has succeeded this worker stays unready: no connect, no write.
  await Promise.all([storedSettings.ready, loadTabSessions(), loadAnnotationDrafts(), loadAgentPolicy(), loadAlertTargets()]);
  runPanelOps(modeBaselineOps(sidePanelMode));
  storageLoaded = true;
  syncDiskBuildWatch();
  void registerPageDiagnostics();
  connection = settings.token ? "connecting" : "no_token";
  await refreshTabs();
  if (settings.token) {
    connectWs();
  } else {
    connection = "no_token";
    broadcastState();
  }
}

const ready = bootstrap();

/** The reload records this build starts from (reloadStateAtStartup), storing what changed. */
function adoptReloadState(storedReloadFor: unknown, storedAttempt: unknown): { reloadFor: string | null; autoReloadAttempt: AutoReloadAttempt | null } {
  const next = reloadStateAtStartup({ reloadFor: storedReloadFor, attempt: storedAttempt }, CLIENT_BUILD_ID);
  const changes = {
    ...(next.reloadFor !== (storedReloadFor ?? null) ? { [STORAGE_RELOAD_FOR]: next.reloadFor } : {}),
    ...(next.attempt === null && storedAttempt != null ? { [STORAGE_AUTO_RELOAD_ATTEMPT]: null } : {}),
  };
  if (Object.keys(changes).length > 0) setLocal(() => changes);
  return { reloadFor: next.reloadFor, autoReloadAttempt: next.attempt };
}

// ── Updates: the hub's build, the folder's build, and Reload ────────────────

/** The hub named its build (welcome, or `extension.build` once it rebuilt): settle the last reload, and look at the folder at once if the build is new. */
function adoptServerBuild(buildId: unknown, version: unknown): void {
  const previous = serverBuildId;
  serverBuildId = typeof buildId === "string" && buildId ? buildId : null;
  serverExtensionVersion = typeof version === "string" && version ? version : null;
  const settled = reloadForAfterServerBuild(reloadFor, serverBuildId);
  if (settled !== reloadFor) {
    reloadFor = settled;
    setLocal(() => ({ [STORAGE_RELOAD_FOR]: settled }));
  }
  syncDiskBuildWatch();
  if (diskBuildTimer && serverBuildId && serverBuildId !== previous) void checkDiskExtensionBuild();
}

/** Watch the folder only while it can matter: auto-reload on, and an update waiting or a panel open (shouldWatchDiskBuild). */
function syncDiskBuildWatch(): void {
  if (!storageLoaded) return;
  const watch = shouldWatchDiskBuild({
    autoReload: autoReloadOnUpdate,
    clientBuildId: CLIENT_BUILD_ID,
    updateAvailable: isUpdateAvailable(CLIENT_BUILD_ID, serverBuildId),
    panelCount: panelPorts.size,
  });
  if (watch && !diskBuildTimer) {
    diskBuildTimer = setInterval(() => void checkDiskExtensionBuild(), DISK_BUILD_POLL_MS);
    void checkDiskExtensionBuild();
  } else if (!watch && diskBuildTimer) {
    clearInterval(diskBuildTimer);
    diskBuildTimer = null;
  }
}

/** Reload into the build the folder holds now, when autoReloadTarget says to: a watcher finished copying a new one there. */
async function checkDiskExtensionBuild(): Promise<void> {
  if (diskBuildChecking || reloading || !autoReloadOnUpdate) return;
  diskBuildChecking = true;
  try {
    const diskBuildId = await readDiskBuildId(fetch, chrome.runtime.getURL("build-info.json"));
    const target = autoReloadTarget({ autoReload: autoReloadOnUpdate, clientBuildId: CLIENT_BUILD_ID, diskBuildId, attempt: autoReloadAttempt });
    if (target) await reloadExtension(target, { from: CLIENT_BUILD_ID, to: target });
  } finally {
    diskBuildChecking = false;
  }
}

/**
 * The one way the extension reloads itself, his Reload or the watcher's:
 * first store the build it is meant to come back as (and the watcher's
 * attempt), so the next start can tell a reload that kept the old build.
 */
async function reloadExtension(target: string | null, attempt: AutoReloadAttempt | null): Promise<void> {
  if (reloading) return;
  reloading = true;
  try {
    await storedSettings.ready;
    await chrome.storage.local.set({ [STORAGE_RELOAD_FOR]: target, ...(attempt ? { [STORAGE_AUTO_RELOAD_ATTEMPT]: attempt } : {}) });
  } catch {
    if (attempt) {
      // Never auto-reload without persisting the loop guard — otherwise a storage failure loops forever.
      reloading = false;
      return;
    }
    // Explicit user Reload click still reloads even if storing the stale-reload hint fails.
  }
  reloadFor = target;
  chrome.runtime.reload();
}

function normalizeHost(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_HOST;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_HOST;
  try {
    const looksLikeBareIpv6 = !trimmed.includes("://") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${looksLikeBareIpv6 ? `[${trimmed}]` : trimmed}`;
    const host = new URL(withScheme).hostname.replace(/^\[|\]$/g, "");
    return isLocalOrLanHost(host) ? host : DEFAULT_HOST;
  } catch {
    return DEFAULT_HOST;
  }
}

/** The connected hub's web root, e.g. `http://127.0.0.1:8558`. */
function hubBaseUrl(): string {
  return `http://${hostForUrl(normalizeHost(settings.host))}:${settings.port}`;
}

function normalizePort(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

function setSelectedSessionKey(next: string | null): void {
  const cleaned = next?.trim() || null;
  if (selectedSessionKey === cleaned) return;
  selectedSessionKey = cleaned;
  setLocal(() => ({ [STORAGE_SELECTED_SESSION]: cleaned ?? "" }));
  void pushPickerContext();
}

/**
 * Chats whose session key moved (session-follow.ts): his pick, each tab's
 * and each site's follow, stored as before, and his tab bindings are bound
 * again on the hub under the new key.
 */
function followMovedSessions(moves: ReadonlyMap<string, string>): void {
  if (moves.size === 0) return;
  const followed = followSessionKeys({ selected: selectedSessionKey, tabSessions, preferredSessions, bindings }, moves);
  setSelectedSessionKey(followed.selected);
  if (followed.tabSessions !== tabSessions) {
    tabSessions = followed.tabSessions;
    persistTabSessions();
  }
  if (followed.preferredSessions !== preferredSessions) {
    preferredSessions = followed.preferredSessions;
    setLocal(() => ({ [STORAGE_PREFERRED]: preferredSessions }));
  }
  bindings = followed.bindings;
  for (const b of followed.rebound) sendWs({ type: "session.bind", tabId: b.tabId, sessionKey: b.sessionKey, url: b.url, title: b.title });
}

const upsertTicket = (list: ChromeTicketSummary[], ticket: ChromeTicketSummary): ChromeTicketSummary[] =>
  list.some((t) => t.slug === ticket.slug) ? list.map((t) => (t.slug === ticket.slug ? ticket : t)) : [...list, ticket];

/** Upsert a live session into `list`, replacing any prior entry with the same key or the same `(backend, terminalAddress)`. */
function mergeSession(list: ChromeSessionSummary[], sess: ChromeSessionSummary): ChromeSessionSummary[] {
  const sameTerm = (s: ChromeSessionSummary) =>
    s.key !== sess.key && sess.terminalAddress !== null && s.backend === sess.backend && s.terminalAddress === sess.terminalAddress;
  const base = list.filter((s) => !sameTerm(s));
  return base.some((s) => s.key === sess.key)
    ? base.map((s) => (s.key === sess.key ? sess : s))
    : [...base, sess];
}

function savedSessionKeys(): string[] {
  const keys: string[] = [];
  if (selectedSessionKey) keys.push(selectedSessionKey);
  keys.push(...Object.values(tabSessions), ...Object.values(preferredSessions), ...bindings.map((b) => b.sessionKey));
  return keys;
}

/** Update and prune `knownRunTerminals` against live sessions and saved keys, persisting only when changed. */
function updateKnownRunTerminals(extra?: Record<string, string>): void {
  const next = syncKnownRunTerminals(knownRunTerminals, sessions, savedSessionKeys(), extra);
  if (next === knownRunTerminals) return;
  knownRunTerminals = next;
  setLocal(() => ({ [STORAGE_KNOWN_RUN_TERMINALS]: knownRunTerminals }));
}

/**
 * His Track of the chat `fromKey` was answered: it is the run `run:<id>`
 * now, on its draft ticket, with his first task when he gave one. Shown at
 * once, wherever the hub's own pushes are; they follow with the same.
 */
function chatAdopted(
  fromKey: string,
  res: { ticket: ChromeTicketSummary; runId: number; task?: ChromeTaskSummary; features?: HarnessFeatures },
): void {
  const runKey = `run:${res.runId}`;
  sessions = adoptedSessions(sessions, fromKey, runKey, res.ticket, res.features);
  tickets = upsertTicket(tickets, res.ticket);
  const task = res.task;
  if (task && !tasks.some((t) => t.id === task.id)) tasks = [...tasks, task];
  if (fromKey !== runKey) {
    annotations = annotations.map((a) =>
      a.sessionId === fromKey && a.triageState === "pending" ? { ...a, sessionId: runKey, ticketSlug: a.ticketSlug ?? res.ticket.slug } : a,
    );
  }
  followMovedSessions(new Map(fromKey === runKey ? [] : [[fromKey, runKey]]));
  updateKnownRunTerminals(fromKey !== runKey ? { [runKey]: fromKey } : undefined);
  broadcastState();
}

/**
 * His Disable harness (`session.detach`) of `fromKey` was answered with its
 * underlying `terminalKey`: transition `run:<id>` back to `terminalKey`,
 * update every selection/binding immediately, and publish state before
 * `SESSION_DETACH_RESULT` lands in the panel.
 */
function chatDetached(fromKey: string, terminalKey: string | null): void {
  if (!terminalKey || fromKey === terminalKey) return;
  sessions = detachedSessions(sessions, fromKey, terminalKey);
  annotations = annotations.map((a) =>
    a.sessionId === fromKey && a.triageState === "pending" ? { ...a, sessionId: terminalKey } : a,
  );
  followMovedSessions(new Map([[fromKey, terminalKey]]));
  updateKnownRunTerminals();
  broadcastState();
}

function setIncludeShotDefault(next: boolean): void {
  includeShotDefault = Boolean(next);
  setLocal(() => ({ [STORAGE_INCLUDE_SHOT]: includeShotDefault }));
  void pushPickerContext();
}

function failAllPendingAnnotations(message: string): void {
  for (const [id, pending] of pendingAnnotations) {
    clearTimeout(pending.timer);
    pendingAnnotations.delete(id);
    pending.resolve({ ok: false, status: "error", message });
  }
  for (const [id, pending] of [...pendingOrchestratorStarts.entries()]) {
    clearTimeout(pending.timer);
    pendingOrchestratorStarts.delete(id);
    broadcastPanel({ type: "ORCHESTRATOR_START_RESULT", requestId: id, ok: false, error: message });
  }
  for (const id of [...pendingTerminalLaunches.keys()]) {
    pendingTerminalLaunches.delete(id);
    broadcastPanel({ type: "TERMINAL_LAUNCH_RESULT", requestId: id, ok: false, error: message });
  }
  for (const [id, ctx] of [...pendingBackendActions.entries()]) {
    pendingBackendActions.delete(id);
    broadcastPanel({ type: "BACKEND_ACTION_RESULT", requestId: id, action: ctx.action, ok: false, error: message });
  }
  for (const id of [...pendingProjectMaps]) {
    pendingProjectMaps.delete(id);
    broadcastPanel({ type: "SESSION_SET_PROJECT_RESULT", requestId: id, ok: false, error: message });
  }
  for (const [id, pending] of [...pendingHubRequests]) {
    clearTimeout(pending.timer);
    pendingHubRequests.delete(id);
    pending.fail(message);
  }
}

// ── Target session resolution (the Side Panel's, resolveTabSessionKey) ──────

/** The session an annotation on a tab goes to: the one the Side Panel shows for it. */
function resolveTargetSessionForTab(tabId: number | undefined, tabUrl: string): ChromeSessionSummary | null {
  if (typeof tabId !== "number" || !tabUrl || !isAnnotatablePage(tabUrl)) return null;
  const key = resolveTabSessionKey({
    tab: { tabId, url: tabUrl },
    tabSessions,
    bindings,
    workspaces,
    ...workspaceMatch(),
    preferredSessions,
    sessions,
    currentSessionKey: selectedSessionKey,
  });
  return key ? sessions.find((s) => s.key === key) ?? null : null;
}

function targetSessionLabelForTab(tabId: number | undefined, tabUrl: string): string | null {
  const sess = resolveTargetSessionForTab(tabId, tabUrl);
  return sess ? shortSessionLabel(sess) : null;
}

/**
 * How a tab's URL is matched to the hub's workspaces: by the preview
 * domains, and by port only on the host the hub is reached at, the
 * workspaces' machine. From another machine, that is its LAN address, and
 * this browser's own localhost is another machine's.
 */
function workspaceMatch(): WorkspaceMatchOptions {
  return { previewDomains, localHosts: hubHosts(hubBaseUrl()) };
}

/** The live workspace a page is on, by its URL; null on any other page. */
function workspaceForUrl(url: string | undefined): ChromeWorkspaceEntry | null {
  return url ? matchWorkspaceForUrl(url, workspaces, workspaceMatch()) : null;
}

async function pushPickerContext(): Promise<void> {
  if (pickerTabId === null) return;
  const tab = openTabsById.get(pickerTabId) ?? (activeTab?.tabId === pickerTabId ? activeTab : null);
  if (!tab || !isAnnotatablePage(tab.url) || tabStatuses.get(tab.tabId) === "loading") return;
  const label = targetSessionLabelForTab(tab.tabId, tab.url);
  await chrome.tabs
    .sendMessage(tab.tabId, {
      type: "PICKER_CONTEXT",
      targetSessionLabel: label,
      workspace: workspaceForUrl(tab.url),
      includeScreenshot: includeShotDefault,
    } satisfies BgToContentMessage)
    .catch(() => {});
}

// ── WebSocket client to ws://127.0.0.1:<port>/chrome/ws ────────────────────

function resolveWsConnectWaiters(connected: boolean): void {
  if (wsConnectWaiters.size === 0) return;
  const waiters = [...wsConnectWaiters];
  wsConnectWaiters.clear();
  for (const resolve of waiters) resolve(connected);
}

/**
 * Wait briefly for an in-flight bridge WebSocket handshake to finish `welcome`
 * (e.g. immediately after an MV3 service worker wakes from sleep).
 */
async function waitForWsConnected(timeoutMs = 3_000): Promise<boolean> {
  if (connection === "connected" && ws && ws.readyState === WebSocket.OPEN) return true;
  if (!settings.token || connection === "no_token" || connection === "auth_error") return false;
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    connectWs();
  }
  if (connection === "connected" && ws && ws.readyState === WebSocket.OPEN) return true;
  return await new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      wsConnectWaiters.delete(done);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    wsConnectWaiters.add(done);
  });
}

function sendWs(msg: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function disconnectWs(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, "reconnect");
    } catch {
      // Ignore close race.
    }
  }
  socketWelcomed = false;
  terminalBackend = null;
  telemetrySettings = null;
  failAllPendingAnnotations("Reconnecting to cuddy serve.");
}

function scheduleReconnect(): void {
  if (reconnectTimer || !settings.token) return;
  const delay = Math.min(15_000, 1_000 * 2 ** reconnectAttempt++);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delay);
}

function connectWs(): void {
  disconnectWs();
  if (!settings.token) {
    connection = "no_token";
    connectionError = "Paste the token from `cuddy chrome token` in Settings.";
    resolveWsConnectWaiters(false);
    broadcastState();
    return;
  }

  connection = "connecting";
  connectionError = null;
  broadcastState();

  const host = normalizeHost(settings.host);
  const url = `ws://${hostForUrl(host)}:${settings.port}/chrome/ws`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    connection = "disconnected";
    connectionError = err instanceof Error ? err.message : String(err);
    resolveWsConnectWaiters(false);
    broadcastState();
    scheduleReconnect();
    return;
  }
  socketWelcomed = false;
  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    sendWs({
      type: "hello",
      token: settings.token,
      version: CHROME_PROTOCOL_VERSION,
      extensionId: chrome.runtime.id,
    });
  });

  socket.addEventListener("message", (ev) => {
    if (ws !== socket || typeof ev.data !== "string") return;
    let msg: ServerMessage;
    try {
      msg = JSON.parse(ev.data) as ServerMessage;
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  socket.addEventListener("close", (ev) => {
    if (ws !== socket) return;
    const wasWelcomed = socketWelcomed;
    socketWelcomed = false;
    ws = null;
    terminalBackend = null;
    telemetrySettings = null;
    resolveWsConnectWaiters(false);
    failAllPendingAnnotations(`Connection to cuddy serve on ${host}:${settings.port} closed.`);
    if (ev.code === 1008) {
      connection = "auth_error";
      connectionError =
        ev.reason === "origin not pinned"
          ? "Extension ID does not match pinned origin. Run `cuddy chrome token --reset-origin` and reconnect."
          : "Token rejected by cuddy serve. Run `cuddy chrome token` and update Settings.";
      broadcastState();
      return;
    }
    if (!wasWelcomed) {
      // Browser WS handshake refusals (403 origin_not_pinned, host_not_allowed, etc.) surface as generic 1006.
      // Probe /chrome/status so we report the real server refusal instead of falsely calling cuddy serve offline.
      connection = "disconnected";
      connectionError = `Checking cuddy serve on ${host}:${settings.port}…`;
      broadcastState();
      void diagnoseHandshakeFailure(host, settings.port, settings.token);
      return;
    }
    connection = "disconnected";
    connectionError = `Reconnecting to cuddy serve on ${host}:${settings.port}…`;
    scheduleReconnect();
    broadcastState();
  });

  socket.addEventListener("error", () => {
    // Close event handles transition + diagnostics/backoff.
  });
}

async function diagnoseHandshakeFailure(host: string, port: number, token: string): Promise<void> {
  try {
    const res = await fetch(`http://${hostForUrl(host)}:${port}/chrome/status`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    // Ignore stale probe if a newer socket already opened or connected.
    if (ws !== null || connection === "connected") return;
    if (res.status === 401 || res.status === 403) {
      let reason = "";
      let message = "";
      try {
        const body = (await res.json()) as { reason?: string; message?: string };
        reason = body.reason ?? "";
        message = body.message ?? "";
      } catch {
        // Non-JSON error body.
      }
      connection = "auth_error";
      if (reason === "origin_not_pinned") {
        connectionError = "Extension ID doesn't match server pin. Run `cuddy chrome token --reset-origin` on the server, then click Save & Connect.";
      } else if (reason === "unauthorized") {
        connectionError = "Token rejected by cuddy serve. Run `cuddy chrome token` and paste it in Settings.";
      } else {
        connectionError = message || `cuddy serve refused connection (${reason || `HTTP ${res.status}`}).`;
      }
      broadcastState();
      return;
    }
    connection = "disconnected";
    connectionError = `cuddy serve on ${host}:${port} responded HTTP ${res.status}; retrying…`;
    broadcastState();
    scheduleReconnect();
  } catch {
    if (ws !== null || connection === "connected") return;
    connection = "disconnected";
    connectionError = `Can't reach cuddy serve on ${host}:${port} — check that cuddy serve is running.`;
    broadcastState();
    scheduleReconnect();
  }
}

/**
 * The rest of a welcome, once the workspace tabs are known: tell the hub
 * which are open, and re-send the bindings it lost (a restarted hub starts
 * with none) for tabs whose session is still live.
 */
function finishWelcome(): void {
  sendWs({ type: "tabs.sync", tabs: syncedTabs() });
  const toResync = computeBindingsToResync({
    allowedTabs,
    serverBindings: bindings,
    tabSessions,
    preferredSessions,
    sessions,
    previewDomains,
  });
  if (toResync.length > 0) {
    const now = Date.now();
    const resyncTabIds = new Set(toResync.map((r) => r.tabId));
    const optimistic: ChromeBinding[] = toResync.map((r) => ({
      tabId: r.tabId,
      sessionKey: r.sessionKey,
      boundBy: "user",
      boundAt: now,
      url: r.url,
      title: r.title,
    }));
    bindings = [...bindings.filter((b) => !resyncTabIds.has(b.tabId)), ...optimistic];
    for (const r of toResync) {
      sendWs({
        type: "session.bind",
        tabId: r.tabId,
        sessionKey: r.sessionKey,
        url: r.url,
        title: r.title,
      });
    }
  }
  resolveWsConnectWaiters(true);
  void syncThreadsToAllTabs();
  void pushPickerContext();
  broadcastState();
}

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case "welcome": {
      socketWelcomed = true;
      reconnectAttempt = 0;
      connection = "connected";
      connectionError = null;
      adoptServerBuild(msg.extensionBuildId, msg.extensionVersion);
      terminalBackend = msg.terminalBackend ?? null;
      telemetrySettings = msg.telemetry ?? null;
      bindings = msg.bindings;
      const welcomeMoves = sessionKeyMoves(sessions, msg.sessions, savedSessionKeys(), knownRunTerminals);
      sessions = msg.sessions;
      sessionsVersion++;
      projects = Array.isArray(msg.projects) ? msg.projects : [];
      followMovedSessions(welcomeMoves);
      updateKnownRunTerminals();
      threads = Array.isArray(msg.threads) ? msg.threads : [];
      tickets = Array.isArray(msg.tickets) ? msg.tickets : [];
      // An older hub sends neither: no tasks, and no tab resolves by its workspace.
      tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
      loops = loopsOf(msg.loops) ?? {};
      annotations = Array.isArray(msg.annotations) ? msg.annotations : [];
      workspaces = Array.isArray(msg.workspaces) ? msg.workspaces : [];
      sea = msg.sea ?? null;
      // Which tabs are workspace tabs depends on the hub's preview domains: re-read them first, so a preview tab's binding is resynced too.
      void (adoptPreviewDomains(msg.previewDomains) ? refreshTabs() : Promise.resolve()).then(finishWelcome);
      return;
    }
    case "pong":
      return;
    case "telemetry.updated":
      telemetrySettings = msg.telemetry;
      broadcastState();
      return;
    case "extension.build":
      adoptServerBuild(msg.extensionBuildId, msg.extensionVersion);
      broadcastState();
      return;
    case "backend.updated":
      terminalBackend = msg.terminalBackend;
      broadcastState();
      return;
    case "backend.action.result": {
      const ctx = pendingBackendActions.get(msg.requestId);
      pendingBackendActions.delete(msg.requestId);
      if (msg.terminalBackend) {
        terminalBackend = msg.terminalBackend;
      }
      if (msg.ok && msg.authSessionKey) {
        if (msg.authSession) {
          const authSess = msg.authSession;
          sessions = sessions.some((s) => s.key === authSess.key)
            ? sessions.map((s) => (s.key === authSess.key ? authSess : s))
            : [...sessions, authSess];
        }
        setSelectedSessionKey(msg.authSessionKey);
        const targetTabId = typeof ctx?.localTabId === "number" ? ctx.localTabId : activeTab?.tabId;
        if (typeof targetTabId === "number") {
          setTabSession(targetTabId, msg.authSessionKey);
        }
      }
      broadcastState();
      broadcastPanel({
        type: "BACKEND_ACTION_RESULT",
        requestId: msg.requestId,
        action: msg.action,
        ok: msg.ok,
        detail: msg.detail,
        hint: msg.hint,
        needsInteractiveAuth: msg.needsInteractiveAuth,
        authSessionKey: msg.authSessionKey,
        authSession: msg.authSession,
        terminalBackend: msg.terminalBackend,
        error: msg.error,
      });
      return;
    }
    case "terminal.launch.result": {
      const ctx = pendingTerminalLaunches.get(msg.requestId);
      pendingTerminalLaunches.delete(msg.requestId);
      if (msg.ok && msg.session) {
        const sess = msg.session;
        sessions = mergeSession(sessions, sess);
        setSelectedSessionKey(sess.key);
        const targetTabId = typeof ctx?.tabId === "number" ? ctx.tabId : ctx?.localTabId;
        if (typeof targetTabId === "number") {
          setTabSession(targetTabId, sess.key);
        }
        if (ctx?.url && isWorkspaceTab(ctx.url) && typeof ctx.tabId === "number") {
          bindings = [
            ...bindings.filter((b) => b.tabId !== ctx.tabId),
            {
              tabId: ctx.tabId,
              sessionKey: sess.key,
              boundBy: "user",
              boundAt: Date.now(),
              url: ctx.url,
              title: ctx.title ?? "",
            },
          ];
        }
        updateKnownRunTerminals();
        void pushPickerContext();
        broadcastState();
      }
      broadcastPanel({
        type: "TERMINAL_LAUNCH_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        session: msg.session,
        ...(msg.warning ? { warning: msg.warning } : {}),
        error: msg.error,
      });
      return;
    }
    case "sessions.updated": {
      const moves = sessionKeyMoves(sessions, msg.sessions, savedSessionKeys(), knownRunTerminals);
      sessions = msg.sessions;
      sessionsVersion++;
      if (Array.isArray(msg.projects)) projects = msg.projects;
      followMovedSessions(moves);
      updateKnownRunTerminals();
      void pushPickerContext();
      broadcastState();
      return;
    }
    case "bindings.updated":
      bindings = msg.bindings;
      void pushPickerContext();
      broadcastState();
      return;
    case "threads.updated":
      threads = Array.isArray(msg.threads) ? msg.threads : [];
      if (Array.isArray(msg.tickets)) tickets = msg.tickets;
      if (Array.isArray(msg.tasks)) tasks = msg.tasks;
      loops = loopsOf(msg.loops) ?? loops;
      if (Array.isArray(msg.annotations)) annotations = msg.annotations;
      void syncThreadsToAllTabs();
      broadcastState();
      return;
    case "session.read.result":
      return;
    case "session.prompt.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "PROMPT_READ_RESULT", requestId: msg.requestId, ok: msg.ok, prompt: msg.prompt, error: msg.error });
      return;
    case "session.prompt.respond.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "PROMPT_RESPOND_RESULT", requestId: msg.requestId, ok: msg.ok, status: msg.status, message: msg.message });
      return;
    case "thread.deliver.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({
        type: "THREAD_DELIVER_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        status: msg.status,
        thread: msg.thread,
        message: msg.message,
      });
      return;
    case "task.mutation.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "TASK_CHANGE_RESULT", requestId: msg.requestId, ok: msg.ok, task: msg.task, error: msg.error });
      return;
    case "task.unblock_reply.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "TASK_UNBLOCK_REPLY_RESULT", ...result });
      return;
    }
    case "loop.action.result":
      if (!settleHubRequest(msg.requestId)) return;
      // The loop as the change left it, at once: the hub's threads.updated follows with the same.
      if (msg.ok && msg.loop) loops = { ...loops, [msg.loop.ticketSlug]: msg.loop };
      broadcastPanel({ type: "LOOP_ACTION_RESULT", requestId: msg.requestId, ok: msg.ok, loop: msg.loop, error: msg.error });
      broadcastState();
      return;
    case "tickets.list.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "TICKETS_LIST_RESULT", ...result });
      return;
    }
    case "ticket.get.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "TICKET_GET_RESULT", ...result });
      return;
    }
    case "insights.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "INSIGHTS_GET_RESULT", ...result });
      return;
    }
    case "insights.config.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      if (result.ok) {
        telemetrySettings = result.settings;
        broadcastState();
      }
      broadcastPanel({ type: "INSIGHTS_CONFIG_RESULT", ...result });
      return;
    }
    case "insights.clear.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "INSIGHTS_CLEAR_RESULT", ...result });
      return;
    }
    case "insights.ticket.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "INSIGHTS_TICKET_RESULT", ...result });
      return;
    }
    case "session.adopt_draft.result": {
      const asked = settleHubRequest(msg.requestId)?.req;
      if (!asked) return;
      const { type: _type, ...result } = msg;
      // The state first: by the time his Track's answer lands, the panel already shows the chat on its ticket.
      if (result.ok && asked.type === "SESSION_ADOPT_DRAFT") chatAdopted(asked.sessionKey, result);
      broadcastPanel({ type: "SESSION_ADOPT_DRAFT_RESULT", ...result });
      return;
    }
    case "session.configure.result": {
      const pending = settleHubRequest(msg.requestId);
      if (!pending) return;
      const { type: _type, ...result } = msg;
      if (result.ok) {
        const runKey = `run:${result.runId}`;
        const existing = sessions.find((s) => s.key === runKey);
        if (existing) {
          const configured = pending.configuredFeatures;
          const patch: HarnessFeaturesPatch = {};
          if (configured) {
            for (const key of ["tasks", "loop", "telemetry"] as const) {
              if (typeof configured[key] === "boolean") patch[key] = configured[key];
            }
          }
          const patchKeys = Object.keys(patch) as (keyof HarnessFeatures)[];
          const alreadyReflected =
            sessionsVersion > pending.sessionsVersion &&
            Boolean(existing.features) &&
            patchKeys.length > 0 &&
            patchKeys.every((k) => existing.features![k] === patch[k]);
          if (!alreadyReflected) {
            const nextFeatures: HarnessFeatures =
              patchKeys.length > 0
                ? { ...(existing.features ?? result.features), ...patch }
                : { ...(existing.features ?? result.features), ...result.features };
            sessions = sessions.map((s) => (s.key === runKey ? { ...s, features: nextFeatures } : s));
            broadcastState();
          }
        }
      }
      broadcastPanel({ type: "SESSION_CONFIGURE_RESULT", ...result });
      return;
    }
    case "session.detach.result": {
      const asked = settleHubRequest(msg.requestId)?.req;
      if (!asked) return;
      const { type: _type, ...result } = msg;
      // The state first: by the time his Disable's answer lands, the panel already follows the underlying terminal key.
      if (result.ok && asked.type === "SESSION_DETACH") chatDetached(asked.sessionKey, result.terminalKey);
      broadcastPanel({ type: "SESSION_DETACH_RESULT", ...result });
      return;
    }
    case "session.brief.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SESSION_BRIEF_RESULT", ...result });
      return;
    }
    case "ticket.promote.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      if (result.ok) {
        tickets = upsertTicket(tickets, result.ticket);
        broadcastState();
      }
      broadcastPanel({ type: "TICKET_PROMOTE_RESULT", ...result });
      return;
    }
    case "ticket.workspace_create.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "TICKET_WORKSPACE_CREATE_RESULT", ...result });
      return;
    }
    case "ticket.start.result": {
      const asked = settleHubRequest(msg.requestId)?.req;
      if (!asked) return;
      const { type: _type, ...result } = msg;
      if (msg.ok && msg.session) {
        const sess = msg.session;
        sessions = mergeSession(sessions, sess);
        if (asked.type === "TICKET_START" && typeof asked.tabId === "number") {
          const tab = openTabsById.get(asked.tabId);
          if (tab && isWorkspaceTab(tab.url)) {
            setTabSession(asked.tabId, sess.key);
            bindings = [
              ...bindings.filter((b) => b.tabId !== asked.tabId),
              {
                tabId: asked.tabId,
                sessionKey: sess.key,
                boundBy: "user",
                boundAt: Date.now(),
                url: tab.url,
                title: tab.title ?? "",
              },
            ];
          }
        }
        updateKnownRunTerminals();
        void pushPickerContext();
        broadcastState();
      }
      broadcastPanel({ type: "TICKET_START_RESULT", ...result });
      return;
    }
    case "backend.select.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      // backend.updated follows to every client; this panel's own switch shows the choice at once.
      if (result.ok) {
        terminalBackend = result.terminalBackend;
        broadcastState();
      }
      broadcastPanel({ type: "BACKEND_SELECT_RESULT", ...result });
      return;
    }
    case "settings.config.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_CONFIG_GET_RESULT", ...result });
      return;
    }
    case "settings.config.set.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_CONFIG_SET_RESULT", ...result });
      return;
    }
    case "settings.projects.list.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECTS_LIST_RESULT", ...result });
      return;
    }
    case "settings.project.add.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECT_ADD_RESULT", ...result });
      return;
    }
    case "settings.project.edit.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECT_EDIT_RESULT", ...result });
      return;
    }
    case "settings.project.archive.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECT_ARCHIVE_RESULT", ...result });
      return;
    }
    case "settings.project.yaml.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECT_YAML_GET_RESULT", ...result });
      return;
    }
    case "settings.project.yaml.save.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_PROJECT_YAML_SAVE_RESULT", ...result });
      return;
    }
    case "settings.doctor.result": {
      if (!settleHubRequest(msg.requestId)) return;
      const { type: _type, ...result } = msg;
      broadcastPanel({ type: "SETTINGS_DOCTOR_RUN_RESULT", ...result });
      return;
    }
    case "annotation.triage.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({
        type: "ANNOTATION_TRIAGE_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        status: msg.status,
        annotation: msg.annotation,
        task: msg.task,
        error: msg.error,
      });
      return;
    case "sea.updated":
      sea = msg.sea;
      if (Array.isArray(msg.workspaces)) workspaces = msg.workspaces;
      if (adoptPreviewDomains(msg.previewDomains)) void refreshTabs();
      // A workspace's agent or ticket may have changed: the open composer's target and pill follow.
      void pushPickerContext();
      broadcastState();
      return;
    case "session.setProject.result":
      if (!pendingProjectMaps.delete(msg.requestId)) return;
      broadcastPanel({
        type: "SESSION_SET_PROJECT_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        project: msg.project,
        error: msg.error,
      });
      return;
    case "orchestrator.start.result": {
      const ctx = pendingOrchestratorStarts.get(msg.requestId);
      if (!ctx) return;
      clearTimeout(ctx.timer);
      pendingOrchestratorStarts.delete(msg.requestId);
      if (msg.ok && msg.session) {
        const sess = msg.session;
        sessions = mergeSession(sessions, sess);
        if (!ctx.preserveSelection) {
          setSelectedSessionKey(sess.key);
          const targetTabId = typeof ctx.tabId === "number" ? ctx.tabId : ctx.localTabId;
          if (typeof targetTabId === "number") {
            setTabSession(targetTabId, sess.key);
          }
          if (ctx.url && isWorkspaceTab(ctx.url)) {
            rememberSiteSession(ctx.url, sess.key);
            if (typeof ctx.tabId === "number") {
              bindings = [
                ...bindings.filter((b) => b.tabId !== ctx.tabId),
                {
                  tabId: ctx.tabId,
                  sessionKey: sess.key,
                  boundBy: "user",
                  boundAt: Date.now(),
                  url: ctx.url,
                  title: ctx.title ?? "",
                },
              ];
            }
          }
        }
        updateKnownRunTerminals();
        void pushPickerContext();
        broadcastState();
      }
      broadcastPanel({
        type: "ORCHESTRATOR_START_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        created: msg.created,
        session: msg.session,
        error: msg.error,
      });
      return;
    }
    case "feedback.result": {
      const pending = pendingAnnotations.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAnnotations.delete(msg.requestId);
        if (msg.status === "sent" || msg.status === "queued") {
          if (pending.tabId !== null) clearTabDraft(pending.tabId, pending.pageKey);
          if (msg.status === "queued") {
            // Saved, not sent: the session waits on a prompt, and only his Send delivers it once that's answered.
            broadcastPanel({ type: "TOAST", tone: "warn", message: msg.message ?? QUEUED_HINT });
          } else if (pending.screenshotWarning) {
            broadcastPanel({
              type: "TOAST",
              tone: "warn",
              message: pending.screenshotAttached
                ? `Sent ${pending.noun} to ${pending.targetLabel} (screenshot warning: ${pending.screenshotWarning})`
                : `Sent ${pending.noun} to ${pending.targetLabel} without screenshot: ${pending.screenshotWarning}`,
            });
          } else {
            broadcastPanel({ type: "TOAST", tone: "info", message: `Sent ${pending.noun} to ${pending.targetLabel}.` });
          }
          pending.resolve({
            ok: true,
            status: msg.status,
            threadIds: msg.threadIds,
            ...(msg.annotationIds ? { annotationIds: msg.annotationIds } : {}),
            briefPath: msg.briefPath,
            ...(msg.message ? { message: msg.message } : {}),
            ...(pending.screenshotAttached || pending.screenshotWarning ? { screenshotAttached: pending.screenshotAttached } : {}),
            ...(pending.screenshotWarning ? { screenshotWarning: pending.screenshotWarning } : {}),
          });
        } else if (msg.status === "blocked") {
          const text = msg.message ?? "Session is blocked waiting for input — open Terminal tab to respond.";
          broadcastPanel({ type: "TOAST", tone: "warn", message: text });
          pending.resolve({ ok: false, status: "blocked", message: text });
        } else if (msg.status === "gone") {
          const text = msg.message ?? "Selected session is no longer running.";
          broadcastPanel({ type: "TOAST", tone: "error", message: text });
          pending.resolve({ ok: false, status: "gone", message: text });
        } else {
          const text = msg.message ?? `Failed to send ${pending.noun}.`;
          broadcastPanel({ type: "TOAST", tone: "error", message: text });
          pending.resolve({ ok: false, status: "error", message: text });
        }
      }
      return;
    }
    case "threads.list.result":
      if (msg.ok && Array.isArray(msg.threads)) {
        threads = msg.threads;
        void syncThreadsToAllTabs();
        broadcastState();
      }
      return;
    case "thread.reply.result":
      broadcastPanel({
        type: "THREAD_REPLY_RESULT",
        requestId: msg.requestId,
        status: msg.status,
        thread: msg.thread,
        briefPath: msg.briefPath,
        message: msg.message,
      });
      return;
    case "thread.mutation.result":
      broadcastPanel({
        type: "THREAD_MUTATION_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        thread: msg.thread,
        deletedId: msg.deletedId,
        error: msg.error,
      });
      return;
    case "error":
      broadcastPanel({ type: "TOAST", tone: "error", message: msg.message });
      return;
    case "rpc.request":
      void handleExtensionRpc(msg.id, msg.method, msg.params);
      return;
  }
}

// ── Bidirectional RPCs from `cuddy serve` / `cuddy mcp` ─────────────────────

/** Refuse unless agents may read and drive `tabId` at `url` right now. */
function assertAgentTab(tabId: number, url: string): void {
  const state = agentAccessState(agentPolicy, tabId, url);
  if (!isAgentOpen(state)) {
    throw new AgentActionError(state === "stopped" ? "USER_STOPPED" : "TAB_NOT_ALLOWED", agentAccessDeniedMessage(state));
  }
}

/** Screenshots and page diagnostics: any workspace tab, or another tab the user opened to agents. His own annotation captures alone go wider (captureAllowedTabPng's `allowAnyWebPage`). */
function isCapturableTab(tabId: number, url: string): boolean {
  return isWorkspaceTab(url) || agentAccessState(agentPolicy, tabId, url) === "granted";
}

async function ensureContentScript(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
}

let diagnosticsRegistration: Promise<void> = Promise.resolve();

/**
 * Record console errors and failed requests from a page's very first script:
 * on every localhost page (the manifest's own host permissions), and on the
 * hub's private-LAN host and the hub's preview domains once Chrome has
 * granted them (never prompting for them), so a dev server's boot-time
 * errors are caught too. Runs again when the hub's host, its preview domains
 * or Chrome's grants change; one run at a time, since two would both find
 * nothing registered and the second register would fail.
 */
function registerPageDiagnostics(): Promise<void> {
  diagnosticsRegistration = diagnosticsRegistration.then(registerPageDiagnosticsNow);
  return diagnosticsRegistration;
}

// A grant or revoke from anywhere (Enable screenshots, Chrome's own extension settings) moves the hub host in or out.
chrome.permissions?.onAdded?.addListener(() => void ready.then(registerPageDiagnostics));
chrome.permissions?.onRemoved?.addListener(() => void ready.then(registerPageDiagnostics));

async function registerPageDiagnosticsNow(): Promise<void> {
  try {
    const manifestMatches = chrome.runtime.getManifest().host_permissions ?? [];
    const candidates = [...diagnosticsHostPatterns(normalizeHost(settings.host), manifestMatches), ...previewDomains.flatMap(previewDomainPatterns)];
    const granted = await Promise.all(candidates.map((p) => chrome.permissions.contains({ origins: [p] }).catch(() => false)));
    const script: chrome.scripting.RegisteredContentScript = {
      id: PAGE_DIAGNOSTICS_SCRIPT_ID,
      js: [PAGE_DIAGNOSTICS_SCRIPT],
      matches: buildDiagnosticsScriptMatches(manifestMatches, candidates.filter((_, i) => granted[i]), previewDomains),
      runAt: "document_start",
      world: "MAIN",
      allFrames: false,
      persistAcrossSessions: true,
    };
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_DIAGNOSTICS_SCRIPT_ID] });
    await (existing.length ? chrome.scripting.updateContentScripts([script]) : chrome.scripting.registerContentScripts([script]));
  } catch (err) {
    // Caught here, never left to reject: the next run chains on this one.
    console.warn("[cuddy] page diagnostics registration failed:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Start the recorder in a tab agents may read now: private-LAN tabs and sites
 * the user allowed (localhost and a granted hub host already have it from
 * `document_start`, so this is a no-op there). Capture starts from here, so
 * it may miss the page's load. It reads the URL of the document actually in
 * the tab, then injects into exactly that document: if the tab navigates in
 * between, the injection fails rather than landing on a page agents may not
 * read.
 */
async function injectPageDiagnostics(tabId: number): Promise<void> {
  try {
    const [here] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href, injectImmediately: true });
    if (!here?.documentId || typeof here.result !== "string" || !isCapturableTab(tabId, here.result)) return;
    await chrome.scripting.executeScript({
      target: { tabId, documentIds: [here.documentId] },
      files: [PAGE_DIAGNOSTICS_SCRIPT],
      world: "MAIN",
      injectImmediately: true,
    });
  } catch {
    // No host permission (an ungranted LAN host), or the document went away: nothing to record there.
  }
}

async function sendToContent<T = unknown>(tabId: number, msg: BgToContentMessage): Promise<T> {
  await ensureContentScript(tabId);
  return (await chrome.tabs.sendMessage(tabId, msg)) as T;
}

/**
 * Capture the visible tab ONLY while `expectedTabId` stays actively focused in
 * `windowId`, showing exactly `expectedUrl`, AND with zero tab-activation or
 * URL-change events occurring during the capture window (closing both direct
 * tab switches and A → B → A bounces). The page must be capturable
 * (isCapturableTab), or, with `allowAnyWebPage`, any http(s) page: only for
 * his own annotation Send and thread reply, never for an agent.
 */
async function captureAllowedTabPng(
  windowId: number,
  expectedTabId: number,
  expectedUrl: string,
  opts: { allowAnyWebPage?: boolean } = {},
): Promise<CaptureTabResult> {
  const allowed = (url: string) => (opts.allowAnyWebPage ? isAnnotatablePage(url) : isCapturableTab(expectedTabId, url));
  const verifyAllowedTarget = async (): Promise<string | null> => {
    const [focused] = await chrome.tabs.query({ active: true, windowId });
    if (!focused || focused.id !== expectedTabId) {
      return "Target tab is not the active tab in its window.";
    }
    if (!focused.url || !allowed(focused.url)) {
      return opts.allowAnyWebPage
        ? "Screenshots are taken only of web pages (http/https)."
        : "Screenshots are restricted to localhost and private-LAN tabs, and sites the user allowed agents on for this tab.";
    }
    if (focused.url !== expectedUrl) {
      return "Target tab URL changed before screenshot capture completed.";
    }
    return null;
  };
  const seqBefore = windowTabSeq.get(windowId) ?? 0;
  const preErr = await verifyAllowedTarget();
  if (preErr) return { ok: false, reason: preErr };
  let png: string;
  try {
    png = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn("[cuddy] captureVisibleTab failed:", reason);
    return { ok: false, reason: reason || "chrome.tabs.captureVisibleTab failed." };
  }
  if (!png) {
    return { ok: false, reason: "chrome.tabs.captureVisibleTab returned empty image data." };
  }
  if ((windowTabSeq.get(windowId) ?? 0) !== seqBefore) {
    return { ok: false, reason: "Active tab changed during screenshot capture." };
  }
  const postErr = await verifyAllowedTarget();
  if (postErr) return { ok: false, reason: postErr };
  return { ok: true, dataUrl: png };
}

/**
 * The agent's tab as a PNG, through CDP: exactly that tab's pixels, whatever
 * the person has focused meanwhile. Only while it is the active tab of its
 * window showing `expectedUrl` (Chrome may never paint a hidden one), checked
 * before and again once taken.
 */
async function captureAgentTabPng(tabId: number, expectedUrl: string): Promise<CaptureTabResult> {
  const unfit = async (): Promise<string | null> => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.active) return "Target tab is not the active tab in its window.";
    return tab.url === expectedUrl ? null : "Target tab URL changed before screenshot capture completed.";
  };
  const before = await unfit();
  if (before) return { ok: false, reason: before };
  let dataUrl: string;
  try {
    dataUrl = await agentControl.screenshot(tabId);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const after = await unfit();
  return after ? { ok: false, reason: after } : { ok: true, dataUrl };
}

let agentWorldSource: Promise<string> | null = null;

const agentControl = createAgentControl({
  async assertAllowed(tabId) {
    assertAgentTab(tabId, (await chrome.tabs.get(tabId)).url ?? "");
  },
  async attach(tabId) {
    await chrome.debugger.attach({ tabId }, "1.3");
    return { send: (method, params) => chrome.debugger.sendCommand({ tabId }, method, params) };
  },
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  worldSource() {
    agentWorldSource ??= fetch(chrome.runtime.getURL("agent-world.js"))
      .then((res) => {
        if (!res.ok) throw new Error(`agent-world.js: HTTP ${res.status}`);
        return res.text();
      })
      .catch((err: unknown) => {
        agentWorldSource = null;
        throw err;
      });
    return agentWorldSource;
  },
  userStopped: agentStoppedOnPage,
  async clearOverlay(tabId) {
    // From the extension's own world: the host is shared DOM, and off the page the overlay leaves Escape alone.
    await chrome.scripting.executeScript({ target: { tabId }, func: (id: string) => document.getElementById(id)?.remove(), args: [AGENT_HOST_ID] });
  },
});

chrome.debugger?.onEvent?.addListener((source, method, params) => {
  if (typeof source.tabId === "number") agentControl.cdpEvent(source.tabId, method, params);
});
chrome.debugger?.onDetach?.addListener((source, reason) => {
  if (typeof source.tabId === "number") agentControl.detached(source.tabId, reason);
});

/**
 * The person pressed Stop (or Esc, or Chrome's "Cancel" on its debugging bar)
 * on a tab an agent was driving: the tab is closed to agents until they allow
 * it again. Closed at once with the URL cuddy last saw, so no call can slip in
 * and attach again, then again with the tab's live URL.
 */
function agentStoppedOnPage(tabId: number): void {
  const close = (url: string) => setAgentPolicy(setAgentAccess(agentPolicy, tabId, url, false));
  const known = openTabsById.get(tabId)?.url;
  if (known) close(known);
  broadcastPanel({ type: "TOAST", tone: "info", message: "Agent stopped on this tab. Allow it again from the panel when you're ready." });
  void chrome.tabs
    .get(tabId)
    .then((tab) => {
      if (tab.url) close(tab.url);
      return refreshTabs();
    })
    .catch(() => {});
}

async function handleExtensionRpc(id: string, method: string, params: Record<string, unknown>): Promise<void> {
  try {
    if (method === "tabs.list") {
      await refreshTabs();
      sendWs({ type: "rpc.response", id, ok: true, result: { tabs: syncedTabs() } });
      return;
    }

    if (method === "tab.highlight") {
      const tabId = Number(params.tabId);
      const label = String(params.label ?? "agent");
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url || !isWorkspaceTab(tab.url)) {
        throw new Error("Target tab is not a localhost, private-LAN or preview-domain URL.");
      }
      await sendToContent(tabId, { type: "TAB_HIGHLIGHT", label });
      sendWs({ type: "rpc.response", id, ok: true, result: { shown: true } });
      return;
    }

    if (method === "tab.snapshot") {
      const tabId = Number(params.tabId);
      const includeDom = params.includeDom !== false;
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const snapshot = await agentControl.snapshot(tabId, includeDom);
      assertAgentTab(tabId, snapshot.url);
      const cap = await captureAgentTabPng(tabId, snapshot.url);
      // A Stop or revoke that landed during the capture withholds the whole snapshot.
      assertAgentTab(tabId, (await chrome.tabs.get(tabId)).url ?? "");
      sendWs({
        type: "rpc.response",
        id,
        ok: true,
        result: {
          ...snapshot,
          screenshotPngBase64: cap.ok ? cap.dataUrl : null,
          ...(cap.ok ? {} : { screenshotError: cap.reason }),
        },
      });
      return;
    }

    if (method === "tab.diagnostics") {
      const tabId = Number(params.tabId);
      const clear: DiagnosticsBuffer | null = params.clear === "console" || params.clear === "network" ? params.clear : null;
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const diagnostics = await agentControl.diagnostics(tabId, clear);
      assertAgentTab(tabId, diagnostics.url);
      sendWs({ type: "rpc.response", id, ok: true, result: diagnostics });
      return;
    }

    if (method === "tab.act") {
      const tabId = Number(params.tabId);
      const label = typeof params.label === "string" && params.label.trim() ? params.label.trim() : "cuddy agent";
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const outcome = await agentControl.act(tabId, params.action as BrowserAction, label);
      const after = await chrome.tabs.get(tabId);
      const url = after.url ?? "";
      assertAgentTab(tabId, url);
      sendWs({ type: "rpc.response", id, ok: true, result: { ...outcome, url, title: after.title ?? "", tabId } });
      return;
    }

    sendWs({
      type: "rpc.response",
      id,
      ok: false,
      error: { code: "UNKNOWN_METHOD", message: `Unsupported extension RPC method: ${method}` },
    });
  } catch (err) {
    sendWs({
      type: "rpc.response",
      id,
      ok: false,
      error: {
        code: err instanceof AgentActionError ? err.code : "RPC_FAILED",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

// ── Tab tracking & picker control ───────────────────────────────────────────

function toChromeTab(t: chrome.tabs.Tab): ChromeTab | null {
  if (typeof t.id !== "number" || typeof t.windowId !== "number") return null;
  const url = t.url ?? t.pendingUrl ?? "";
  if (!url && t.active !== true) return null;
  return {
    tabId: t.id,
    windowId: t.windowId,
    url,
    title: t.title ?? "",
    active: Boolean(t.active),
    updatedAt: Date.now(),
  };
}

async function refreshTabs(opts?: { syncTabIds?: number[]; preferredWindowId?: number }): Promise<void> {
  const seq = ++refreshTabsSeq;
  const all = await chrome.tabs.query({});
  if (seq !== refreshTabsSeq) return;
  const nextAllowed: ChromeTab[] = [];
  const nextGranted: ChromeTab[] = [];
  const nextStatuses = new Map<number, string>();
  const nextTabsById = new Map<number, ChromeTab>();
  const openTabIds = new Set<number>();
  let nextPolicy = agentPolicy;
  let currentActive: ChromeTab | null = null;
  for (const t of all) {
    if (typeof t.id === "number") {
      openTabIds.add(t.id);
      if (typeof t.status === "string") nextStatuses.set(t.id, t.status);
      // Catches navigations the worker slept through: a grant never follows a tab to another origin.
      if (typeof t.url === "string") nextPolicy = followAgentNavigation(nextPolicy, t.id, t.url);
    }
    const mapped = toChromeTab(t);
    if (!mapped) continue;
    nextTabsById.set(mapped.tabId, mapped);
    if (agentAccessState(nextPolicy, mapped.tabId, mapped.url) === "granted") {
      nextGranted.push({ ...mapped, agentGrantOrigin: httpOriginOf(mapped.url)! });
    }
    if (isWorkspaceTab(mapped.url)) {
      nextAllowed.push(mapped);
      try {
        const origin = new URL(mapped.url).origin;
        const prevOrigin = tabWorkspaceOrigins.get(mapped.tabId);
        if (prevOrigin && prevOrigin !== origin) {
          // Navigating a workspace tab to a different origin (another project's app) clears the old project's tab binding.
          removeTabSession(mapped.tabId);
        }
        tabWorkspaceOrigins.set(mapped.tabId, origin);
      } catch {
        // Ignore malformed URL.
      }
    } else {
      tabWorkspaceOrigins.delete(mapped.tabId);
    }
  }

  // Prune stale tabSessions & annotationDrafts entries for closed tabs ONLY after storage finishes loading.
  const prunedResult = pruneClosedTabSessions(tabSessions, openTabIds, storageLoaded);
  if (prunedResult.pruned) {
    tabSessions = prunedResult.tabSessions;
    persistTabSessions();
  }
  const prunedDrafts = pruneAnnotationDrafts(annotationDrafts, { openTabIds, storageLoaded });
  if (prunedDrafts.pruned) {
    annotationDrafts = prunedDrafts.drafts;
    persistAnnotationDrafts();
  }
  if (storageLoaded) nextPolicy = pruneAgentPolicy(nextPolicy, openTabIds);
  setAgentPolicy(nextPolicy);

  const hasPreferred =
    typeof opts?.preferredWindowId === "number" &&
    all.some((t) => t.active === true && t.windowId === opts.preferredWindowId);
  const focusedList = hasPreferred
    ? []
    : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (seq !== refreshTabsSeq) return;
  const focused = selectActiveTabCandidate({
    allTabs: all,
    lastFocusedTabs: focusedList,
    preferredWindowId: opts?.preferredWindowId,
    previousActiveTabId: activeTab?.tabId ?? null,
  });
  tabStatuses.clear();
  for (const [id, status] of nextStatuses) tabStatuses.set(id, status);

  if (focused) {
    currentActive = toChromeTab(focused) ?? (activeTab && focused.id === activeTab.tabId ? activeTab : null);
  }
  allowedTabs = nextAllowed;
  grantedTabs = nextGranted;
  openTabsById = nextTabsById;
  activeTab = currentActive;
  if (pickerTabId !== null && (!activeTab || activeTab.tabId !== pickerTabId || !isAnnotatablePage(activeTab.url))) {
    pickerTabId = null;
  }
  sendWs({ type: "tabs.sync", tabs: syncedTabs() });

  const synced = new Set<number>();
  if (activeTab && isAnnotatablePage(activeTab.url) && tabStatuses.get(activeTab.tabId) !== "loading") {
    synced.add(activeTab.tabId);
    void syncThreadsToTab(activeTab, tabStatuses.get(activeTab.tabId));
  }
  if (opts?.syncTabIds) {
    for (const id of opts.syncTabIds) {
      if (synced.has(id) || tabStatuses.get(id) === "loading") continue;
      const target = openTabsById.get(id);
      if (target) {
        synced.add(id);
        void syncThreadsToTab(target, tabStatuses.get(id));
      }
    }
  }
  broadcastState();
}

/**
 * Show a web page its pins and restore his unsent draft there. The page
 * script goes in only when there is one (or it is the hub's Ticket page), so
 * a site he never annotated never gets it; a page that already has it is
 * told it has none left.
 */
async function syncThreadsToTab(tab: ChromeTab, status?: string): Promise<void> {
  if (!isAnnotatablePage(tab.url)) return;
  const effectiveStatus = status ?? tabStatuses.get(tab.tabId);
  // Never inject into an unstyled loading document or wipe a departing page before unload/BFCache.
  if (effectiveStatus === "loading") return;

  const pageKey = normalizePageKey(tab.url);
  const matched = activeThreadsForPage(pagePins(), tab.url);
  const savedDraft = restorableDraft(shouldRestoreDraftOnComplete(annotationDrafts, tab.tabId, tab.url), annotationSends.withheld);
  // A Ticket page's "Open workspace in Chrome" is handled by the content script, in the click's gesture.
  if (matched.length > 0 || savedDraft || isHubTicketPage(tab.url, hubBaseUrl())) {
    try {
      await ensureContentScript(tab.tabId);
      await chrome.tabs.sendMessage(tab.tabId, { type: "THREADS_SYNC", threads: matched, pageKey } satisfies BgToContentMessage);
      if (savedDraft) {
        if (activeTab?.tabId === tab.tabId && pickerTabId !== tab.tabId) {
          pickerTabId = tab.tabId;
          broadcastState();
        }
        await chrome.tabs.sendMessage(tab.tabId, {
          type: "PICKER_SET",
          active: true,
          pageKey,
          targetSessionLabel: targetSessionLabelForTab(tab.tabId, tab.url),
          workspace: workspaceForUrl(tab.url),
          includeScreenshot: savedDraft.includeScreenshot,
          restoreDraft: savedDraft,
        } satisfies BgToContentMessage);
      }
    } catch {
      // Tab navigated away, or Chrome holds no host permission for it yet: its pins show once he clicks Annotate there.
    }
  } else {
    // Only message an already-loaded content script to clear badges; never inject unnecessarily.
    await chrome.tabs.sendMessage(tab.tabId, { type: "THREADS_SYNC", threads: [], pageKey } satisfies BgToContentMessage).catch(() => {});
  }
}

async function syncThreadsToAllTabs(): Promise<void> {
  for (const tab of openTabsById.values()) {
    await syncThreadsToTab(tab, tabStatuses.get(tab.tabId));
  }
}

chrome.tabs.onActivated.addListener((info) => {
  bumpWindowSeq(info.windowId);
  void ready.then(() => refreshTabs({ preferredWindowId: info.windowId }));
});
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void ready.then(() => refreshTabs({ preferredWindowId: windowId }));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  bumpWindowSeq();
  agentControl.tabClosed(tabId);
  void ready.then(() => {
    setAgentPolicy(forgetAgentTab(agentPolicy, tabId));
    tabStatuses.delete(tabId);
    tabWorkspaceOrigins.delete(tabId);
    tabPinStates.delete(tabId);
    removeTabSession(tabId);
    clearTabDraft(tabId);
    if (pickerTabId === tabId) pickerTabId = null;
    return refreshTabs();
  });
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) bumpWindowSeq(tab?.windowId);
  void ready.then(() => {
    if (changeInfo.url) {
      setAgentPolicy(followAgentNavigation(agentPolicy, tabId, changeInfo.url));
      // A tab that left for a page agents may not use is let go at once.
      if (agentControl.isAttached(tabId) && !isAgentOpen(agentAccessState(agentPolicy, tabId, changeInfo.url))) {
        void agentControl.release(tabId, new AgentActionError("PAGE_NAVIGATED", "The tab moved to a page agents may not use."));
      }
    }
    if (typeof changeInfo.status === "string") {
      tabStatuses.set(tabId, changeInfo.status);
    }
    // A new document on a tab agents may read: start recording as early as Chrome lets us (again on complete, in
    // case "loading" fired before the new document existed). Injecting twice is a no-op.
    const navigatedUrl = changeInfo.url ?? tab?.url;
    if ((changeInfo.status === "loading" || changeInfo.status === "complete") && navigatedUrl && isCapturableTab(tabId, navigatedUrl)) {
      void injectPageDiagnostics(tabId);
    }
    if (pickerTabId === tabId && changeInfo.status === "loading") {
      pickerTabId = null;
    }
    const effectiveStatus = changeInfo.status ?? tab?.status ?? tabStatuses.get(tabId);
    const readyToSync =
      changeInfo.status === "complete" ||
      (Boolean(changeInfo.url) && effectiveStatus !== "loading");
    if (changeInfo.url || changeInfo.status === "complete" || changeInfo.title || changeInfo.status === "loading") {
      return refreshTabs(readyToSync ? { syncTabIds: [tabId] } : undefined);
    }
  });
});

/**
 * Turn the element picker on or off on the active tab, any web page. False
 * when it couldn't, having told that tab's panel why (or the next one to open
 * there).
 */
async function setPickerMode(forceState?: boolean): Promise<boolean> {
  await refreshTabs();
  const tab = activeTab;
  if (!tab || !isAnnotatablePage(tab.url)) {
    broadcastPanel({ type: "TOAST", tone: "warn", message: ANNOTATE_WEB_PAGE_HINT });
    return false;
  }
  const next = forceState === undefined ? pickerTabId !== tab.tabId : forceState;
  const pageKey = normalizePageKey(tab.url);
  if (!next) {
    clearTabDraft(tab.tabId, pageKey);
  }
  const savedDraft = next ? restorableDraft(getAnnotationDraft(annotationDrafts, tab.tabId, pageKey), annotationSends.withheld) : null;
  const msg: BgToContentMessage = {
    type: "PICKER_SET",
    active: next,
    pageKey,
    targetSessionLabel: targetSessionLabelForTab(tab.tabId, tab.url),
    workspace: workspaceForUrl(tab.url),
    includeScreenshot: savedDraft ? savedDraft.includeScreenshot : includeShotDefault,
    ...(savedDraft ? { restoreDraft: savedDraft } : {}),
  };
  let ok = true;
  try {
    // Turning it off never puts the page script into a page that hasn't got it: there is no picker there to close.
    await (next ? sendToContent(tab.tabId, msg) : chrome.tabs.sendMessage(tab.tabId, msg).catch(() => {}));
    pickerTabId = next ? tab.tabId : null;
  } catch (err) {
    pickerTabId = null;
    ok = false;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const hint = /cannot access|permission/i.test(rawMsg)
      ? `Click Annotate in the Side Panel to grant Chrome access to ${formatTabHost(tab.url)}.`
      : `Couldn't attach annotator to this tab: ${rawMsg}`;
    postToTabPanels(tab.tabId, { type: "TOAST", tone: "error", message: hint });
  }
  broadcastState();
  return ok;
}

chrome.commands?.onCommand?.addListener((cmd, tab) => {
  if (cmd === "toggle-picker") {
    void ready.then(() => setPickerMode());
  } else if (cmd === "toggle-panel" && typeof tab?.id === "number") {
    togglePanel(tab.id);
  }
});

// ── Right-click menu (context-menus.ts) ─────────────────────────────────────

chrome.runtime.onInstalled?.addListener(() => {
  void registerContextMenus().catch((err) => console.warn("[cuddy] context menu registration failed:", err));
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SEND_SELECTION) sendSelectionFromMenu(info, tab);
  else if (info.menuItemId === MENU_ANNOTATE_PAGE) annotateFromMenu(tab);
});

/**
 * Show `message` in `tabId`'s Side Panel, opening it. Chrome opens the panel
 * only while it still counts the user's click, so call this before any await.
 */
function openPanelWithToast(tabId: number, tone: "info" | "warn" | "error", message: string): void {
  runPanelOps(openPanelOps(sidePanelMode, tabId));
  postToTabPanels(tabId, { type: "TOAST", tone, message });
}

/**
 * A two-second ✓ or ! on the toolbar icon for this tab: the answer to a
 * selection sent while the panel is closed. Text only, reset to null, so the
 * tab falls back to whatever the window-wide badge shows; a per-tab colour
 * would outlive the flash, and Chrome has no way to clear one.
 */
function flashBadge(tabId: number, ok: boolean): void {
  void chrome.action.setBadgeText({ tabId, text: ok ? "✓" : "!" }).catch(() => {});
  setTimeout(() => void chrome.action.setBadgeText({ tabId, text: null }).catch(() => {}), 2_000);
}

function currentSelectionTarget(tab: chrome.tabs.Tab, pageUrl: string): ChromeSessionSummary | null {
  return selectionTarget({
    tab: typeof tab.id === "number" ? { tabId: tab.id, url: pageUrl } : null,
    tabSessions,
    bindings,
    workspaces,
    previewDomains,
    localHosts: hubHosts(hubBaseUrl()),
    preferredSessions,
    selectedSessionKey,
    sessions,
  });
}

/**
 * "Send selection to cuddy": the selected text goes to the tab's agent as a
 * tracked note thread. It doesn't open the panel over the page the user is
 * reading: a panel showing this tab toasts the result, otherwise the tab's
 * toolbar badge flashes. Only when there is no agent to send to does the
 * panel open, to pick one.
 */
function sendSelectionFromMenu(info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab | undefined): void {
  const tabId = tab?.id;
  const pageUrl = webPageUrl(info.pageUrl ?? tab?.url ?? "");
  const text = info.selectionText ?? "";
  if (!tab || typeof tabId !== "number" || !pageUrl || !text.trim()) return;

  // Decide now while the state is warm, so a missing agent can still open the panel on this click.
  const warm = storageLoaded && connection === "connected";
  const known = warm ? currentSelectionTarget(tab, pageUrl) : null;
  if ((warm && !known) || (storageLoaded && !settings.token)) {
    openPanelWithToast(tabId, "warn", NO_SELECTION_TARGET_HINT);
    return;
  }

  void ready.then(async () => {
    // The worker just woke or the socket is reconnecting: wait for the hub's sessions.
    const target = known ?? ((await waitForWsConnected()) ? currentSelectionTarget(tab, pageUrl) : null);
    if (!target) {
      // Past the click now, so Chrome may refuse to open the panel: the badge still answers.
      openPanelWithToast(tabId, "warn", NO_SELECTION_TARGET_HINT);
      flashBadge(tabId, false);
      return;
    }
    const res = await dispatchUserSend(
      (requestId) => ({
        type: "selection.send",
        requestId,
        selection: { sessionKey: target.key, text, pageUrl, pageTitle: tab.title ?? "" },
      }),
      {
        noun: "selection",
        tabId: null,
        pageKey: "",
        targetLabel: shortSessionLabel(target),
        screenshotAttached: false,
        screenshotWarning: null,
      },
    );
    if (panelsShowingTab(tabId).length > 0) return;
    flashBadge(tabId, res.ok);
    if (!res.ok && res.message) postToTabPanels(tabId, { type: "TOAST", tone: "error", message: res.message });
  });
}

/**
 * "Annotate with cuddy": the element picker on any web page, the same as
 * Annotate and Alt+Shift+P; elsewhere, why not. When the page script can't go
 * in (Chrome holds no access to that host), the panel opens to say how to
 * grant it; past the click Chrome may refuse that, so the badge answers too.
 */
function annotateFromMenu(tab: chrome.tabs.Tab | undefined): void {
  const tabId = tab?.id;
  if (typeof tabId !== "number") return;
  if (!isAnnotatablePage(tab?.url ?? "")) {
    openPanelWithToast(tabId, "info", ANNOTATE_WEB_PAGE_HINT);
    return;
  }
  void ready.then(async () => {
    if (await setPickerMode(true)) return;
    runPanelOps(openPanelOps(sidePanelMode, tabId));
    flashBadge(tabId, false);
  });
}

// ── Immediate in-page annotation dispatch ───────────────────────────────────

async function handleAnnotationSend(
  draft: PinDraft,
  includeScreenshot: boolean,
  senderTab: chrome.tabs.Tab | undefined,
  pageErrors: PageErrorDigest | null,
): Promise<AnnotationSendResponse> {
  const tabId = senderTab?.id;
  const winId = senderTab?.windowId;
  const tabUrl = senderTab?.url ?? "";
  if (
    typeof tabId !== "number" ||
    typeof winId !== "number" ||
    !tabUrl ||
    !isAnnotatablePage(tabUrl) ||
    !isAnnotatablePage(draft.url)
  ) {
    return { ok: false, status: "error", message: "Annotations are sent only from web pages (http/https)." };
  }

  setIncludeShotDefault(includeScreenshot);

  const note = draft.note.trim();
  if (!note) {
    return { ok: false, status: "error", message: "Write a comment before sending." };
  }

  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForWsConnected();
  }
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    const msg = `Not connected to cuddy serve on ${settings.host}:${settings.port}.`;
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }

  const target = resolveTargetSessionForTab(tabId, tabUrl);
  if (!target) {
    const msg = "No session picked yet — pick one in the cuddy Side Panel.";
    broadcastPanel({ type: "TOAST", tone: "warn", message: msg });
    return { ok: false, status: "no_session", message: msg };
  }
  if (!target.controllable) {
    const msg = "Selected session has no reachable Herdr Core terminal.";
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }
  if (target.kind === "shell") {
    const msg = "Plain shell terminals don't accept cuddy comments — select an AI agent session in the Side Panel.";
    broadcastPanel({ type: "TOAST", tone: "warn", message: msg });
    return { ok: false, status: "error", message: msg };
  }
  // A session waiting on a prompt still gets the comment: the hub saves and queues it for his Send.

  // A workspace tab is bound, here and on the hub, to the session it annotates to, so its agent's tools reach it; no other tab is bound.
  if (isWorkspaceTab(tabUrl) && !bindings.some((b) => b.tabId === tabId && b.boundBy === "user" && b.sessionKey === target.key)) {
    setTabSession(tabId, target.key);
    rememberSiteSession(tabUrl, target.key);
    sendWs({
      type: "session.bind",
      tabId,
      sessionKey: target.key,
      url: tabUrl,
      title: senderTab?.title ?? draft.title,
    });
  }

  let cropPngBase64: string | null = null;
  let viewportPngBase64: string | null = null;
  let screenshotWarning: string | null = null;

  const pin: FeedbackPin = {
    id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    index: 1,
    kind: draft.kind,
    url: draft.url,
    title: draft.title,
    viewport: draft.viewport,
    note,
    elements: draft.elements,
    regionRect: draft.regionRect,
    cropPngBase64: null,
    createdAt: Date.now(),
  };

  if (includeScreenshot) {
    const capture = await captureAllowedTabPng(winId, tabId, draft.url, { allowAnyWebPage: true });
    // The page hid its pins for this capture; let it show them while the crop, annotation and hub send run.
    void chrome.tabs.sendMessage(tabId, { type: "ANNOTATION_CAPTURE_DONE" } satisfies BgToContentMessage).catch(() => {});
    if (!capture.ok) {
      screenshotWarning = formatScreenshotCaptureWarning(capture.reason);
    } else {
      try {
        cropPngBase64 = await cropElementPng(capture.dataUrl, draft.regionRect, draft.viewport.dpr);
        pin.cropPngBase64 = cropPngBase64;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn("[cuddy] cropElementPng failed:", detail);
        screenshotWarning = `Element crop failed (${detail}).`;
      }
      try {
        viewportPngBase64 = await annotateViewportPng(capture.dataUrl, [pin], draft.url, draft.viewport.dpr);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn("[cuddy] annotateViewportPng failed:", detail);
        viewportPngBase64 = capture.dataUrl;
        screenshotWarning = screenshotWarning
          ? `${screenshotWarning} Viewport annotation failed (${detail}).`
          : `Viewport annotation failed (${detail}).`;
      }
    }
  }

  // A pin on a workspace's app is a task of its ticket (the hub routes the same way when it isn't named).
  const ticketSlug = workspaceForUrl(tabUrl)?.ticketSlug ?? null;
  const batch: FeedbackBatch = {
    // The draft's id, so the hub answers a retry of this comment instead of filing it twice.
    id: draft.draftId,
    sessionKey: target.key,
    tabId,
    url: draft.url,
    title: draft.title,
    viewport: draft.viewport,
    message: note,
    pins: [pin],
    viewportPngBase64,
    ...(ticketSlug ? { ticketSlug } : {}),
    ...(pageErrors ? { pageErrors } : {}),
  };
  return await dispatchUserSend((requestId) => ({ type: "feedback.send", requestId, batch }), {
    noun: "comment",
    tabId,
    pageKey: normalizePageKey(draft.url),
    targetLabel: shortSessionLabel(target),
    screenshotAttached: Boolean(viewportPngBase64 || cropPngBase64),
    screenshotWarning,
  });
}

/**
 * Send one user Send (`feedback.send` or `selection.send`) over the bridge and
 * wait for the hub's verdict: `feedback.result` toasts every panel and
 * resolves the promise, a timeout or a closed socket resolves it as an error.
 */
async function dispatchUserSend(
  wire: (requestId: string) => Extract<ClientMessage, { type: "feedback.send" | "selection.send" }>,
  meta: Omit<PendingAnnotation, "timer" | "resolve">,
): Promise<AnnotationSendResponse> {
  const requestId = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const wireMsg = wire(requestId);
  if (new TextEncoder().encode(JSON.stringify(wireMsg)).byteLength > MAX_WS_BATCH_BYTES) {
    const msg =
      wireMsg.type === "feedback.send"
        ? "Screenshot exceeds the 20 MB socket limit — uncheck Shot and try again."
        : "Selection exceeds the 20 MB socket limit — select less text and try again.";
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }

  return await new Promise<AnnotationSendResponse>((resolve) => {
    const timer = setTimeout(() => {
      pendingAnnotations.delete(requestId);
      const msg = `Timed out waiting for cuddy serve to dispatch ${meta.noun}.`;
      broadcastPanel({ type: "TOAST", tone: "error", message: msg });
      resolve({ ok: false, status: "error", message: msg });
    }, ANNOTATION_TIMEOUT_MS);

    pendingAnnotations.set(requestId, { ...meta, timer, resolve });

    if (!sendWs(wireMsg)) {
      clearTimeout(timer);
      pendingAnnotations.delete(requestId);
      const msg = `Not connected to cuddy serve on ${settings.host}:${settings.port}.`;
      broadcastPanel({ type: "TOAST", tone: "error", message: msg });
      resolve({ ok: false, status: "error", message: msg });
    }
  });
}

function estimateBase64Bytes(dataUrlOrB64: string): number {
  const b64 = dataUrlOrB64.startsWith(PNG_DATA_URL_PREFIX)
    ? dataUrlOrB64.slice(PNG_DATA_URL_PREFIX.length)
    : dataUrlOrB64;
  return Math.floor((b64.length * 3) / 4);
}

/**
 * An annotation of the Side Panel itself (panel-annotator.ts), pending for
 * its agent's triage like any pin: its page is the hub's
 * `/cuddy-sidepanel/<view>`, a local URL the bridge accepts that no real page
 * shares, so its pin never lands on the Deck. When the Side Panel captured a
 * client-side DOM PNG (`draft.panelPngDataUrl`), we crop & annotate it with
 * the exact same `cropElementPng` / `annotateViewportPng` pipeline webpage
 * pins use, degrading cleanly to DOM-only metadata when capture failed.
 */
async function handlePanelAnnotationSend(
  msg: Extract<PanelToBgMessage, { type: "PANEL_ANNOTATION_SEND" }>,
): Promise<AnnotationSendResponse> {
  const fail = (message: string): AnnotationSendResponse => {
    broadcastPanel({ type: "TOAST", tone: "error", message });
    return { ok: false, status: "error", message };
  };
  const appendWarning = (current: string | null, next: string): string => (current ? `${current} ${next}` : next);
  const { draft } = msg;
  const note = draft.note.trim();
  if (!note) return { ok: false, status: "error", message: "Write a comment before sending." };
  const target = sessions.find((s) => s.key === msg.sessionKey);
  if (!target) return fail("That session is no longer running — pick another in the panel annotator.");
  if (target.kind === "shell" || !target.controllable) return fail("Panel annotations go to an AI agent session with a reachable terminal.");
  const url = panelPageUrl(hubBaseUrl(), draft.view);
  if (!isLocalOrLanUrl(url)) return fail(`The hub's host ${settings.host} isn't localhost or private-LAN, so cuddy can't file panel annotations against it.`);
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) await waitForWsConnected();
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    return fail(`Not connected to cuddy serve on ${settings.host}:${settings.port}.`);
  }
  const title = `cuddy Side Panel · ${draft.view}`;
  const pin: FeedbackPin = {
    id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    index: 1,
    kind: "element",
    url,
    title,
    viewport: draft.viewport,
    note,
    elements: [draft.element],
    regionRect: draft.element.rect,
    cropPngBase64: null,
    createdAt: Date.now(),
  };

  let cropPngBase64: string | null = null;
  let viewportPngBase64: string | null = null;
  let screenshotWarning: string | null = draft.captureWarning?.trim() || null;

  const hasProvidedPng = draft.panelPngDataUrl != null && draft.panelPngDataUrl !== "";
  const rawPanelPng =
    typeof draft.panelPngDataUrl === "string" && draft.panelPngDataUrl.startsWith(PNG_DATA_URL_MAGIC)
      ? draft.panelPngDataUrl
      : null;
  if (hasProvidedPng && !rawPanelPng && !screenshotWarning) {
    screenshotWarning = "Side Panel screenshot was invalid — sent without screenshot.";
  }

  if (rawPanelPng) {
    const captureScale =
      typeof draft.panelPngScale === "number" && Number.isFinite(draft.panelPngScale) && draft.panelPngScale > 0
        ? draft.panelPngScale
        : draft.viewport.dpr;
    let cropFailed = false;
    try {
      cropPngBase64 = await cropElementPng(rawPanelPng, draft.element.rect, captureScale);
    } catch (err) {
      cropFailed = true;
      const detail = err instanceof Error ? err.message : String(err);
      console.warn("[cuddy] panel cropElementPng failed:", detail);
      screenshotWarning = appendWarning(screenshotWarning, `Element crop failed (${detail}).`);
    }
    try {
      viewportPngBase64 = await annotateViewportPng(rawPanelPng, [pin], url, captureScale);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn("[cuddy] panel annotateViewportPng failed:", detail);
      // Only fall back to raw bytes when crop decoded them cleanly; otherwise avoid failing the batch on corrupt bytes.
      viewportPngBase64 = cropFailed ? null : rawPanelPng;
      screenshotWarning = appendWarning(screenshotWarning, `Viewport annotation failed (${detail}).`);
    }
  }

  if (cropPngBase64 && estimateBase64Bytes(cropPngBase64) > MAX_PANEL_IMAGE_BYTES) {
    cropPngBase64 = null;
    screenshotWarning = appendWarning(screenshotWarning, "Side Panel element crop exceeded the 10 MB image limit.");
  }
  if (viewportPngBase64 && estimateBase64Bytes(viewportPngBase64) > MAX_PANEL_IMAGE_BYTES) {
    viewportPngBase64 = null;
    screenshotWarning = appendWarning(screenshotWarning, "Side Panel viewport screenshot exceeded the 10 MB image limit.");
  }

  const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const buildWire = (requestId: string): Extract<ClientMessage, { type: "feedback.send" }> => {
    pin.cropPngBase64 = cropPngBase64;
    const attached = Boolean(viewportPngBase64 || cropPngBase64);
    return {
      type: "feedback.send",
      requestId,
      batch: {
        id: batchId,
        sessionKey: target.key,
        tabId: null,
        url,
        title,
        viewport: draft.viewport,
        message: panelAnnotationMessage(note, draft.view, { hasScreenshot: attached, screenshotWarning }),
        pins: [pin],
        viewportPngBase64,
      },
    };
  };
  const wireByteLength = () => new TextEncoder().encode(JSON.stringify(buildWire("ann-9999999999999-zzzz"))).byteLength;

  if (wireByteLength() > MAX_WS_BATCH_BYTES) {
    if (cropPngBase64) {
      cropPngBase64 = null;
      screenshotWarning = appendWarning(
        screenshotWarning,
        "Side Panel element crop was dropped to stay within the socket size limit — sent viewport screenshot only.",
      );
    }
    if (viewportPngBase64 && wireByteLength() > MAX_WS_BATCH_BYTES) {
      viewportPngBase64 = null;
      screenshotWarning = "Side Panel screenshot exceeded the socket size limit — sent without screenshot.";
    }
  }

  pin.cropPngBase64 = cropPngBase64;
  const screenshotAttached = Boolean(viewportPngBase64 || cropPngBase64);
  return await dispatchUserSend(buildWire, {
    noun: "comment",
    tabId: null,
    pageKey: normalizePageKey(url),
    targetLabel: shortSessionLabel(target),
    screenshotAttached,
    screenshotWarning,
  });
}

interface ReplyShots {
  viewportPngBase64: string;
  cropPngBase64: string | null;
}

/**
 * Fresh screenshots of a pinned thread's page as the user replies: only when
 * that page (any web page) is the focused window's active tab, with Shot
 * enabled and capture permitted. The viewport is annotated with the thread's
 * `#N` callout at its target's current bounds; the crop frames that target.
 */
async function captureThreadReplyShots(threadId: string): Promise<ReplyShots | null> {
  const thread = threads.find((t) => t.id === threadId);
  if (!thread || thread.kind === "note" || !includeShotDefault) return null;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (
    typeof tab?.id !== "number" ||
    typeof tab.windowId !== "number" ||
    !tab.url ||
    !isAnnotatablePage(tab.url) ||
    normalizePageKey(tab.url) !== thread.pageKey
  ) {
    return null;
  }
  const workspaceTab = isWorkspaceTab(tab.url);
  if (!workspaceTab && !sameWebDocument(tab.url, thread.pageUrl)) {
    return null;
  }
  const live = await sendToContent<{ rect?: ElementRect | null; dpr?: number }>(tab.id, { type: "THREAD_RECT", thread }).catch(
    () => null,
  );
  if (!workspaceTab && live && live.rect === null) {
    return null;
  }
  const rect = live ? (live.rect ?? null) : thread.anchor.rect.width > 0 ? thread.anchor.rect : null;
  if (!workspaceTab && !rect) {
    return null;
  }
  const dpr = live?.dpr ?? thread.anchor.viewport.dpr;
  const capture = await captureAllowedTabPng(tab.windowId, tab.id, tab.url, { allowAnyWebPage: true });
  if (!capture.ok) return null;
  if (!rect) return { viewportPngBase64: capture.dataUrl, cropPngBase64: null };
  // The number it will carry once this reply reopens it (a resolved thread has none yet).
  const index =
    pageThreadIndexMap(
      [
        ...threads.map((t) => (t.id === thread.id ? { ...t, status: "open" as const } : t)),
        ...pendingAnnotationPins(annotations),
      ],
      tab.url,
    ).get(thread.id) ?? 1;
  const pin: FeedbackPin = {
    id: `reply-${thread.id}`,
    index,
    kind: thread.anchor.pinKind ?? (thread.kind === "region" ? "region" : "element"),
    url: tab.url,
    title: tab.title ?? thread.pageTitle,
    viewport: { ...thread.anchor.viewport, dpr },
    note: "",
    elements: [],
    regionRect: rect,
    createdAt: Date.now(),
  };
  return {
    viewportPngBase64: await annotateViewportPng(capture.dataUrl, [pin], tab.url, dpr),
    cropPngBase64: await cropElementPng(capture.dataUrl, rect, dpr),
  };
}

/** `captureThreadReplyShots`, but never throwing and never slower than `REPLY_SHOT_TIMEOUT_MS`. */
async function replyShotsWithin(threadId: string): Promise<ReplyShots | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REPLY_SHOT_TIMEOUT_MS);
  });
  const shots = captureThreadReplyShots(threadId).catch((err) => {
    console.warn("[cuddy] reply screenshot skipped:", err instanceof Error ? err.message : String(err));
    return null;
  });
  try {
    return await Promise.race([shots, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function replyToThreadFromPanel(req: Extract<PanelToBgMessage, { type: "THREAD_REPLY" }>): Promise<void> {
  // Captured first, so the pictures show the page as the user saw it when pressing Send.
  const shots = await replyShotsWithin(req.threadId);
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForWsConnected();
  }
  // His own attached screenshot always goes; the page's fresh captures only while the frame stays under the bridge's limit.
  const textOnly: ClientMessage = {
    type: "thread.reply",
    requestId: req.requestId,
    threadId: req.threadId,
    body: req.body,
    sessionId: req.sessionId,
    ...(req.imageBase64 !== undefined ? { imageBase64: req.imageBase64, imageMime: req.imageMime } : {}),
  };
  const withShots: ClientMessage | null = shots ? { ...textOnly, ...shots } : null;
  const fits = withShots !== null && new TextEncoder().encode(JSON.stringify(withShots)).byteLength <= MAX_WS_BATCH_BYTES;
  if (!sendWs(fits ? withShots : textOnly)) {
    broadcastPanel({
      type: "THREAD_REPLY_RESULT",
      requestId: req.requestId,
      status: "error",
      thread: null,
      briefPath: null,
      message: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
    });
  }
}

/** The bridge message asking the hub for `req`. */
function hubRequestWire(req: PanelHubRequest): ClientMessage {
  switch (req.type) {
    case "PROMPT_READ":
      return { type: "session.prompt.read", requestId: req.requestId, sessionKey: req.sessionKey };
    case "PROMPT_RESPOND": {
      const { type: _type, ...answer } = req;
      return { type: "session.prompt.respond", ...answer };
    }
    case "THREAD_DELIVER":
      return { type: "thread.deliver", requestId: req.requestId, threadId: req.threadId, ...(req.force ? { force: true } : {}) };
    case "TASK_CHANGE": {
      const { requestId, change } = req;
      if (change.op === "create") return { type: "task.create", requestId, ticketSlug: change.ticketSlug, title: change.title, ...(change.body ? { body: change.body } : {}) };
      if (change.op === "rename") return { type: "task.update", requestId, taskId: change.taskId, title: change.title };
      if (change.op === "status") return { type: "task.status", requestId, taskId: change.taskId, action: change.action };
      const { op: _op, ...reply } = change;
      return { type: "task.reply", requestId, ...reply };
    }
    case "TASK_UNBLOCK_REPLY": {
      const { type: _type, ...reply } = req;
      return { type: "task.unblock_reply", ...reply };
    }
    case "LOOP_ACTION":
      return { type: "loop.action", requestId: req.requestId, ticketSlug: req.ticketSlug, ...req.action };
    case "ANNOTATION_TRIAGE": {
      const { type: _type, ...triage } = req;
      return { type: "annotation.triage", ...triage };
    }
    case "TICKETS_LIST": {
      const { type: _type, ...query } = req;
      return { type: "tickets.list", ...query };
    }
    case "TICKET_GET":
      return { type: "ticket.get", requestId: req.requestId, slug: req.slug };
    case "INSIGHTS_GET":
      return { type: "insights.get", requestId: req.requestId, rangeDays: req.rangeDays, project: req.project };
    case "INSIGHTS_CONFIG": {
      const { type: _type, ...change } = req;
      return { type: "insights.config", ...change };
    }
    case "INSIGHTS_CLEAR":
      return { type: "insights.clear", requestId: req.requestId };
    case "INSIGHTS_TICKET":
      return { type: "insights.ticket", requestId: req.requestId, slug: req.slug };
    case "SESSION_ADOPT_DRAFT":
      return {
        type: "session.adopt_draft",
        requestId: req.requestId,
        sessionKey: req.sessionKey,
        ...(req.initialTask ? { initialTask: req.initialTask } : {}),
        ...(req.features ? { features: req.features } : {}),
      };
    case "SESSION_CONFIGURE":
      return { type: "session.configure", requestId: req.requestId, sessionKey: req.sessionKey, features: req.features };
    case "SESSION_DETACH":
      return { type: "session.detach", requestId: req.requestId, sessionKey: req.sessionKey };
    case "SESSION_BRIEF":
      return { type: "session.brief", requestId: req.requestId, sessionKey: req.sessionKey };
    case "TICKET_PROMOTE":
      return { type: "ticket.promote", requestId: req.requestId, slug: req.slug, ...(req.project ? { project: req.project } : {}) };
    case "TICKET_WORKSPACE_CREATE":
      return { type: "ticket.workspace_create", requestId: req.requestId, slug: req.slug };
    case "TICKET_START":
      return {
        type: "ticket.start",
        requestId: req.requestId,
        slug: req.slug,
        ...(req.harness ? { harness: req.harness } : {}),
        ...(req.machine !== undefined ? { machine: req.machine } : {}),
        ...(typeof req.tabId === "number" ? { tabId: req.tabId } : {}),
      };
    case "BACKEND_SELECT":
      return { type: "backend.select", requestId: req.requestId, backend: req.backend };
    case "SETTINGS_CONFIG_GET":
      return { type: "settings.config.get", requestId: req.requestId };
    case "SETTINGS_CONFIG_SET":
      return { type: "settings.config.set", requestId: req.requestId, updates: req.updates };
    case "SETTINGS_PROJECTS_LIST":
      return { type: "settings.projects.list", requestId: req.requestId };
    case "SETTINGS_PROJECT_ADD":
      return {
        type: "settings.project.add",
        requestId: req.requestId,
        source: req.source,
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.dir !== undefined ? { dir: req.dir } : {}),
      };
    case "SETTINGS_PROJECT_EDIT":
      return {
        type: "settings.project.edit",
        requestId: req.requestId,
        project: req.project,
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.repo !== undefined ? { repo: req.repo } : {}),
      };
    case "SETTINGS_PROJECT_ARCHIVE":
      return { type: "settings.project.archive", requestId: req.requestId, name: req.name, archived: req.archived };
    case "SETTINGS_PROJECT_YAML_GET":
      return { type: "settings.project.yaml.get", requestId: req.requestId, project: req.project };
    case "SETTINGS_PROJECT_YAML_SAVE":
      return { type: "settings.project.yaml.save", requestId: req.requestId, project: req.project, text: req.text, was: req.was };
    case "SETTINGS_DOCTOR_RUN":
      return { type: "settings.doctor.run", requestId: req.requestId, ...(req.fresh !== undefined ? { fresh: req.fresh } : {}) };
  }
}

/** `req`'s result when the hub never answered it. */
function hubRequestFailure(req: PanelHubRequest, message: string): PanelHubResult {
  switch (req.type) {
    case "PROMPT_READ":
      return { type: "PROMPT_READ_RESULT", requestId: req.requestId, ok: false, error: message };
    case "PROMPT_RESPOND":
      return { type: "PROMPT_RESPOND_RESULT", requestId: req.requestId, ok: false, status: "error", message };
    case "THREAD_DELIVER":
      return { type: "THREAD_DELIVER_RESULT", requestId: req.requestId, ok: false, status: "error", message };
    case "TASK_CHANGE":
      return { type: "TASK_CHANGE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "TASK_UNBLOCK_REPLY":
      return { type: "TASK_UNBLOCK_REPLY_RESULT", requestId: req.requestId, ok: false, error: message };
    case "LOOP_ACTION":
      return { type: "LOOP_ACTION_RESULT", requestId: req.requestId, ok: false, error: message };
    case "ANNOTATION_TRIAGE":
      return { type: "ANNOTATION_TRIAGE_RESULT", requestId: req.requestId, ok: false, status: "error", error: message };
    case "TICKETS_LIST":
      return { type: "TICKETS_LIST_RESULT", requestId: req.requestId, ok: false, error: message };
    case "TICKET_GET":
      return { type: "TICKET_GET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "INSIGHTS_GET":
      return { type: "INSIGHTS_GET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "INSIGHTS_CONFIG":
      return { type: "INSIGHTS_CONFIG_RESULT", requestId: req.requestId, ok: false, error: message };
    case "INSIGHTS_CLEAR":
      return { type: "INSIGHTS_CLEAR_RESULT", requestId: req.requestId, ok: false, error: message };
    case "INSIGHTS_TICKET":
      return { type: "INSIGHTS_TICKET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SESSION_ADOPT_DRAFT":
      return { type: "SESSION_ADOPT_DRAFT_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SESSION_CONFIGURE":
      return { type: "SESSION_CONFIGURE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SESSION_DETACH":
      return { type: "SESSION_DETACH_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SESSION_BRIEF":
      return { type: "SESSION_BRIEF_RESULT", requestId: req.requestId, ok: false, status: "error", message };
    case "TICKET_PROMOTE":
      return { type: "TICKET_PROMOTE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "TICKET_WORKSPACE_CREATE":
      return { type: "TICKET_WORKSPACE_CREATE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "TICKET_START":
      return { type: "TICKET_START_RESULT", requestId: req.requestId, ok: false, slug: req.slug, error: message };
    case "BACKEND_SELECT":
      return { type: "BACKEND_SELECT_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_CONFIG_GET":
      return { type: "SETTINGS_CONFIG_GET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_CONFIG_SET":
      return { type: "SETTINGS_CONFIG_SET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECTS_LIST":
      return { type: "SETTINGS_PROJECTS_LIST_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECT_ADD":
      return { type: "SETTINGS_PROJECT_ADD_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECT_EDIT":
      return { type: "SETTINGS_PROJECT_EDIT_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECT_ARCHIVE":
      return { type: "SETTINGS_PROJECT_ARCHIVE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECT_YAML_GET":
      return { type: "SETTINGS_PROJECT_YAML_GET_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_PROJECT_YAML_SAVE":
      return { type: "SETTINGS_PROJECT_YAML_SAVE_RESULT", requestId: req.requestId, ok: false, error: message };
    case "SETTINGS_DOCTOR_RUN":
      return { type: "SETTINGS_DOCTOR_RUN_RESULT", requestId: req.requestId, ok: false, error: message };
  }
}

/** How long a forwarded hub request waits before failing with a timeout. */
function hubRequestTimeoutMs(type: PanelHubRequest["type"]): number {
  if (type === "TASK_UNBLOCK_REPLY") return UNBLOCK_REPLY_TIMEOUT_MS;
  if (type === "TICKET_WORKSPACE_CREATE" || type === "TICKET_START") return WORKSPACE_CREATE_TIMEOUT_MS;
  if (type === "SETTINGS_PROJECT_ADD") return PROJECT_ADD_TIMEOUT_MS;
  if (type === "SETTINGS_DOCTOR_RUN") return DOCTOR_TIMEOUT_MS;
  if (
    type === "SETTINGS_CONFIG_SET" ||
    type === "SETTINGS_PROJECT_EDIT" ||
    type === "SETTINGS_PROJECT_ARCHIVE" ||
    type === "SETTINGS_PROJECT_YAML_SAVE"
  ) {
    return SETTINGS_MUTATION_TIMEOUT_MS;
  }
  return HUB_REQUEST_TIMEOUT_MS;
}

/** The pending Side Panel hub request entry `requestId` answers while it was still waiting (null otherwise); it is settled either way. */
function settleHubRequest(requestId: string): PendingHubRequestEntry | null {
  const pending = pendingHubRequests.get(requestId);
  if (!pending) return null;
  clearTimeout(pending.timer);
  pendingHubRequests.delete(requestId);
  return pending;
}

/** Ask the hub for a Side Panel request; its `*.result`, or a failure, goes back to the panels by `requestId`. */
async function forwardHubRequest(req: PanelHubRequest): Promise<void> {
  const fail = (message: string) => broadcastPanel(hubRequestFailure(req, message));
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) await waitForWsConnected();
  const timer = setTimeout(() => {
    if (pendingHubRequests.delete(req.requestId)) fail("Timed out waiting for cuddy serve.");
  }, hubRequestTimeoutMs(req.type));
  pendingHubRequests.set(req.requestId, {
    req,
    timer,
    fail,
    sessionsVersion,
    ...(req.type === "SESSION_CONFIGURE" ? { configuredFeatures: req.features } : {}),
  });
  if (!sendWs(hubRequestWire(req))) {
    settleHubRequest(req.requestId);
    fail(`Not connected to cuddy serve on ${settings.host}:${settings.port}.`);
  }
}

/** Launch or restart a project orchestrator from the panel, waiting for cold-wake connect and guarding against timeouts. */
async function startOrchestratorFromPanel(msg: Extract<PanelToBgMessage, { type: "ORCHESTRATOR_START" }>): Promise<void> {
  const allowServerBind = !msg.preserveSelection && Boolean(msg.url && isWorkspaceTab(msg.url) && typeof msg.tabId === "number");
  const localTabId = msg.preserveSelection ? undefined : activeTab?.tabId;
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForWsConnected();
  }
  const timer = setTimeout(() => {
    if (!pendingOrchestratorStarts.delete(msg.requestId)) return;
    broadcastPanel({
      type: "ORCHESTRATOR_START_RESULT",
      requestId: msg.requestId,
      ok: false,
      error: "Timed out waiting for cuddy serve to start orchestrator.",
    });
  }, ORCHESTRATOR_START_TIMEOUT_MS);
  pendingOrchestratorStarts.set(msg.requestId, {
    tabId: allowServerBind ? msg.tabId : undefined,
    localTabId,
    url: allowServerBind ? msg.url : undefined,
    title: allowServerBind ? msg.title : undefined,
    preserveSelection: msg.preserveSelection === true,
    timer,
  });
  if (
    !sendWs({
      type: "orchestrator.start",
      requestId: msg.requestId,
      project: msg.project,
      ...(allowServerBind ? { tabId: msg.tabId, url: msg.url, title: msg.title } : {}),
    })
  ) {
    clearTimeout(timer);
    pendingOrchestratorStarts.delete(msg.requestId);
    broadcastPanel({
      type: "ORCHESTRATOR_START_RESULT",
      requestId: msg.requestId,
      ok: false,
      error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
    });
  }
}

// ── "Open workspace in Chrome" from a Ticket page ────────────

/** The synchronous half, in the click's gesture: cuddy's panel opens where the workspace's tab is, or will be. */
function openPanelForWorkspaceTab(senderTabId: number, existingTabId: number | null): void {
  runPanelOps(workspaceTabPanelOps(sidePanelMode, senderTabId, existingTabId));
}

/**
 * The asynchronous half: bring the workspace's open tab forward, or open it,
 * and bind that tab to the workspace's agent (the hub's word for it, else the
 * page's), so its panel, terminal and pins go there with nothing picked.
 */
async function focusOrOpenWorkspaceTab(req: WorkspaceTabRequest, senderWindowId: number | null): Promise<void> {
  try {
    const open = (await chrome.tabs.query({})).map(toChromeTab).filter((t): t is ChromeTab => t !== null);
    const existing = existingWorkspaceTab(open, req.url, workspaces, senderWindowId, workspaceMatch());
    let tabId: number;
    if (existing) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      await chrome.tabs.update(existing.tabId, { active: true });
      tabId = existing.tabId;
    } else {
      const created = await chrome.tabs.create({ url: req.url, active: true });
      if (typeof created.id !== "number") return;
      tabId = created.id;
      // A per-tab panel can't be opened in the click's gesture for a tab not made yet: asked now, Chrome may refuse it.
      if (sidePanelMode === "per-tab") runPanelOps(openPanelOps(sidePanelMode, tabId));
    }
    const ws = workspaceForUrl(req.url);
    const sessionId = ws?.sessionId ?? req.sessionId;
    if (sessionId) setTabSession(tabId, sessionId);
    postToTabPanels(tabId, { type: "SHOW_TASKS", ticketSlug: ws?.ticketSlug ?? req.ticketSlug });
    await refreshTabs();
    broadcastState();
  } catch (err) {
    broadcastPanel({ type: "TOAST", tone: "error", message: `Couldn't open the workspace's tab: ${err instanceof Error ? err.message : String(err)}` });
  }
}

chrome.runtime.onStartup?.addListener(() => storedSettings.retryNow());

chrome.runtime.onMessage.addListener((msg: ContentToBgMessage | { type: typeof STORAGE_READY }, sender, sendResponse) => {
  storedSettings.retryNow();
  if (msg.type === STORAGE_READY) {
    void storedSettings.settled().then(sendResponse);
    return true;
  }
  if (msg.type === "PICKER_EXITED") {
    void ready.then(() => {
      if (typeof sender.tab?.id === "number") {
        const pageKey = sender.tab.url ? normalizePageKey(sender.tab.url) : undefined;
        clearTabDraft(sender.tab.id, pageKey);
      }
      if (sender.tab?.id === pickerTabId) pickerTabId = null;
      broadcastState();
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "DRAFT_SAVE") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url ?? "";
      if (typeof tabId === "number" && tabUrl && isAnnotatablePage(tabUrl) && msg.draft && !annotationSends.wasSent(msg.draft.draftId)) {
        const pageKey = normalizePageKey(msg.draft.pageKey || tabUrl);
        if (pageKey && isAnnotatablePage(pageKey)) {
          saveTabDraft(tabId, { ...msg.draft, pageKey, updatedAt: Date.now() });
        }
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "DRAFT_CLEAR") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      if (typeof tabId === "number") {
        const pageKey = msg.pageKey ? normalizePageKey(msg.pageKey) : sender.tab?.url ? normalizePageKey(sender.tab.url) : undefined;
        clearTabDraft(tabId, pageKey);
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "ANNOTATION_SEND") {
    void ready
      .then(() => annotationSends.send(msg.draft.draftId, () => handleAnnotationSend(msg.draft, Boolean(msg.includeScreenshot), sender.tab, msg.pageErrors ?? null)))
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        } satisfies AnnotationSendResponse),
      );
    return true;
  }
  if (msg.type === "SHOT_PREF_SET") {
    void ready.then(() => {
      const tabUrl = sender.tab?.url ?? "";
      if (tabUrl && isAnnotatablePage(tabUrl)) {
        setIncludeShotDefault(Boolean(msg.includeScreenshot));
        broadcastState();
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "PIN_STATES") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url ?? "";
      const states = msg.states && typeof msg.states === "object" ? msg.states : {};
      if (typeof tabId === "number" && tabUrl && isAnnotatablePage(tabUrl) && typeof msg.pageKey === "string") {
        tabPinStates.set(tabId, { pageKey: normalizePageKey(msg.pageKey), states });
        broadcastState();
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "THREADS_REQUEST") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url ?? "";
      const allowed = Boolean(tabUrl && isAnnotatablePage(tabUrl));
      const pageKey = allowed ? normalizePageKey(tabUrl) : "";
      const matched = allowed ? activeThreadsForPage(pagePins(), tabUrl) : [];
      const targetSessionLabel = allowed ? targetSessionLabelForTab(tabId, tabUrl) : null;
      const draft = allowed ? restorableDraft(getAnnotationDraft(annotationDrafts, tabId, pageKey), annotationSends.withheld) : null;
      if (draft && typeof tabId === "number" && activeTab?.tabId === tabId && pickerTabId !== tabId) {
        pickerTabId = tabId;
        broadcastState();
      }
      sendResponse({
        ok: true,
        threads: matched,
        pageKey,
        targetSessionLabel,
        workspace: allowed ? workspaceForUrl(tabUrl) : null,
        includeScreenshot: draft ? draft.includeScreenshot : includeShotDefault,
        pickerActive: Boolean(allowed && typeof tabId === "number" && (pickerTabId === tabId || draft)),
        draft,
      });
    });
    return true;
  }
  if (msg.type === "THREAD_RESOLVE") {
    void ready.then(async () => {
      const tabUrl = sender.tab?.url ?? "";
      if (tabUrl && isAnnotatablePage(tabUrl) && typeof msg.threadId === "string" && msg.threadId.trim()) {
        if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
          await waitForWsConnected();
        }
        sendWs({ type: "thread.resolve", requestId: `res-${Date.now()}`, threadId: msg.threadId.trim() });
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "THREAD_OPEN_PANEL") {
    // Keep synchronous so chrome.sidePanel.open preserves the user click gesture.
    const tabUrl = sender.tab?.url ?? "";
    if (tabUrl && isAnnotatablePage(tabUrl) && typeof msg.threadId === "string" && msg.threadId.trim()) {
      const threadId = msg.threadId.trim();
      const tabId = sender.tab?.id;
      if (typeof tabId === "number") {
        runPanelOps(openPanelOps(sidePanelMode, tabId));
        postToTabPanels(tabId, { type: "THREAD_FOCUS_PANEL", threadId });
      }
    }
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OPEN_WORKSPACE_TAB") {
    const req = workspaceTabRequest(sender.tab?.url, msg);
    const senderTab = sender.tab;
    if (!req || typeof senderTab?.id !== "number") {
      sendResponse({ ok: false });
      return false;
    }
    // Synchronous, before any await: sidePanel.open needs this click's gesture, which ends with this turn.
    const known = existingWorkspaceTab([...openTabsById.values()], req.url, workspaces, senderTab.windowId ?? null, workspaceMatch());
    openPanelForWorkspaceTab(senderTab.id, known?.tabId ?? null);
    void ready.then(() => focusOrOpenWorkspaceTab(req, senderTab.windowId ?? null));
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OPEN_TICKET") {
    void ready.then(() => {
      const tabUrl = sender.tab?.url ?? "";
      const slug = typeof msg.ticketSlug === "string" ? msg.ticketSlug.trim() : "";
      if (tabUrl && isAnnotatablePage(tabUrl) && slug && SAFE_TICKET_SLUG.test(slug)) {
        const url = `${hubBaseUrl()}/t/${encodeURIComponent(slug)}`;
        void chrome.tabs.create({ url, active: true }).catch(() => {});
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});

// ── Side Panel port communication ───────────────────────────────────────────

/** The state one panel renders: `tab` is the tab that panel shows (see `panelTab`). */
function snapshotState(tab: ChromeTab | null): ExtensionStateSnapshot {
  return {
    connection,
    connectionError,
    settings,
    clientVersion: CLIENT_VERSION,
    clientBuildId: CLIENT_BUILD_ID,
    serverExtensionVersion,
    serverBuildId,
    updateAvailable: isUpdateAvailable(CLIENT_BUILD_ID, serverBuildId),
    autoReloadOnUpdate,
    staleReloadFor: reloadFor,
    activeTab: tab,
    activeTabAllowed: Boolean(tab && isWorkspaceTab(tab.url)),
    pickerActive: Boolean(tab && pickerTabId === tab.tabId),
    selectedSessionKey,
    includeScreenshot: includeShotDefault,
    sessions,
    projects,
    tabs: allowedTabs,
    bindings,
    threads,
    tickets,
    tasks,
    loops,
    annotations,
    workspaces,
    activeWorkspace: tab ? workspaceForUrl(tab.url) : null,
    previewDomains,
    preferredSessions,
    tabSessions,
    terminalBackend,
    sea,
    telemetry: telemetrySettings,
    waitingNotificationsEnabled: waitingAlertsEnabled,
    activeTabAgentAccess: tab ? agentAccessState(agentPolicy, tab.tabId, tab.url) : null,
    sidePanelMode,
    activePinStates: pinStatesOf(tab),
  };
}

function postToPanel(port: chrome.runtime.Port, msg: BgToPanelMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    panelPorts.delete(port);
  }
}

function broadcastPanel(msg: BgToPanelMessage): void {
  for (const port of [...panelPorts.keys()]) postToPanel(port, msg);
}

/** The connected panels showing `tabId`: its own, or the window-wide one (never the full tab). */
function panelsShowingTab(tabId: number): chrome.runtime.Port[] {
  return [...panelPorts].filter(([, scope]) => panelShowsTab(scope, tabId)).map(([port]) => port);
}

/** Tell the panels showing `tabId`, or the next one to open there when none is. */
function postToTabPanels(tabId: number, msg: BgToPanelMessage): void {
  const showing = panelsShowingTab(tabId);
  if (showing.length > 0) {
    for (const port of showing) postToPanel(port, msg);
    return;
  }
  pendingPanelMessages = [...pendingPanelMessages.filter((p) => p.tabId !== tabId || p.msg.type !== msg.type), { tabId, msg }];
}

/** The state a page of `scope` shows: a tab's own panel its tab's; the window-wide panel and the full tab the active tab's. */
function panelState(scope: PanelScope): ExtensionStateSnapshot {
  return snapshotState(panelTab(scope === "full-tab" ? null : scope, activeTab, openTabsById));
}

/** Publishes the state everywhere it shows: each Side Panel and full tab, and the toolbar badge and alerts for when none is open. */
function broadcastState(): void {
  if (!storageLoaded) return;
  for (const [port, scope] of [...panelPorts]) postToPanel(port, { type: "STATE_SNAPSHOT", state: panelState(scope) });
  syncAttention();
}

// ── Toolbar badge & desktop alerts (notifications.ts) ───────────────────────

function syncAttention(): void {
  const input = { connection, sessions, sea, threads };
  const badge = badgeState(input);
  if (!sameBadge(shownBadge, badge)) {
    shownBadge = badge;
    applyBadge(badge);
  }
  // A dropped bridge forgets who was waiting, so the first state after reconnecting seeds silently.
  if (connection !== "connected") {
    alertTracker = UNSEEDED_TRACKER;
    return;
  }
  const { tracker, alerts } = trackAlerts(alertTracker, waitingSessions(input), {
    enabled: waitingAlertsEnabled,
    now: Date.now(),
  });
  alertTracker = tracker;
  const index = alerts.length > 0 ? sessionTabIndex(syncedTabs()) : null;
  for (const s of alerts) {
    const boundTabId = index?.bySession.get(s.key)?.[0]?.tabId;
    void showAlert(alertId(s.key), alertContent(s), {
      sessionKey: s.key,
      hubUrl: hubBaseUrl(),
      ...(boundTabId !== undefined ? { boundTabId } : {}),
      ...(s.ticketSlug ? { ticketSlug: s.ticketSlug } : {}),
    }).catch(() => {});
  }
}

function applyBadge(badge: BadgeState): void {
  const action = chrome.action;
  void action?.setBadgeText?.({ text: badge.text }).catch(() => {});
  void action?.setTitle?.({ title: badge.title }).catch(() => {});
  if (!badge.color) return;
  void action?.setBadgeBackgroundColor?.({ color: badge.color }).catch(() => {});
  void action?.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR }).catch(() => {});
}

async function showAlert(id: string, content: { title: string; message: string }, target: AlertTarget): Promise<void> {
  if (!chrome.notifications) throw new Error("Chrome notifications are unavailable in this browser.");
  setAlertTargets(rememberAlertTarget(alertTargets, id, target));
  await chrome.notifications.create(id, { type: "basic", iconUrl: "icons/icon.png", ...content });
}

async function sendTestAlert(): Promise<void> {
  try {
    await showAlert(
      alertId("test"),
      { title: "cuddy desktop alerts are on", message: "An agent waiting on you will show up like this. Click to open the Deck." },
      { sessionKey: "", hubUrl: hubBaseUrl() },
    );
    broadcastPanel({ type: "TOAST", tone: "info", message: "Test alert sent. Nothing showed? Check your OS notification settings for Chrome." });
  } catch (err) {
    broadcastPanel({ type: "TOAST", tone: "error", message: `Couldn't show a desktop alert: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function jumpToAlert(id: string): Promise<void> {
  void chrome.notifications?.clear(id).catch(() => {});
  const target = alertTargets[id];
  if (!target) return;
  const { [id]: _, ...rest } = alertTargets;
  setAlertTargets(rest);
  // Every open tab: the index keeps those a chat owns (workspace tabs; no other tab is bound to one), and the Deck's.
  const openTabs = (await chrome.tabs.query({})).map(toChromeTab).filter((t): t is ChromeTab => t !== null);
  const plan = planJump(target, sessionTabIndex(openTabs), openTabs);
  if (plan.kind === "open") {
    const tab = await chrome.tabs.create({ url: plan.url, active: true });
    if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return;
  }
  await chrome.windows.update(plan.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(plan.tabId, { active: true }).catch(() => {});
  // Chrome may not count an alert click as the user gesture `sidePanel.open` needs; the tab is focused either way.
  if (plan.openPanel) runPanelOps(openPanelOps(sidePanelMode, plan.tabId));
}

chrome.notifications?.onClicked.addListener((id) => {
  if (!id.startsWith(ALERT_ID_PREFIX)) return;
  void ready.then(() => jumpToAlert(id)).catch(() => {});
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT_NAME) return;
  // A tab's own panel is opened at `sidepanel.html?tabId=<id>` (see `openPanelOps`); the full tab at `app.html`.
  const scope = panelScopeFromUrl(port.sender?.url);
  panelPorts.set(port, scope);
  let disconnected = false;

  // Attach port listeners synchronously so early messages (e.g. STATE_GET) are never dropped before `ready` resolves.
  port.onMessage.addListener((msg: PanelToBgMessage) => {
    storedSettings.retryNow();
    if (msg.type === "SIDE_PANEL_MODE_SET") {
      // Synchronous, not behind `ready`: opening the current tab's own panel needs this click's gesture.
      setSidePanelMode(normalizeSidePanelMode(msg.mode), typeof msg.tabId === "number" ? msg.tabId : null);
      return;
    }
    void ready.then(() => {
      if (disconnected) return;
      handlePanelMessage(msg);
    });
  });

  port.onDisconnect.addListener(() => {
    disconnected = true;
    panelPorts.delete(port);
    syncDiskBuildWatch();
  });

  void ready.then(() => {
    if (disconnected || !panelPorts.has(port)) return;
    syncDiskBuildWatch();
    if (settings.token && connection === "disconnected" && !ws && !reconnectTimer) {
      connectWs();
    }
    postToPanel(port, { type: "STATE_SNAPSHOT", state: panelState(scope) });
    const forThisPanel = pendingPanelMessages.filter((p) => panelShowsTab(scope, p.tabId));
    pendingPanelMessages = pendingPanelMessages.filter((p) => !forThisPanel.includes(p));
    for (const p of forThisPanel) postToPanel(port, p.msg);
  });
});

function handlePanelMessage(msg: PanelToBgMessage): void {
  switch (msg.type) {
    case "STATE_GET":
      if (settings.token && connection === "disconnected" && !ws && !reconnectTimer) {
        connectWs();
      }
      void refreshTabs();
      return;
    case "BACKEND_REFRESH":
      sendWs({ type: "backend.refresh" });
      return;
    case "BACKEND_DAEMON": {
      pendingBackendActions.set(msg.requestId, { action: "daemon", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.daemon", requestId: msg.requestId, action: msg.action })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "daemon",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_ADD": {
      pendingBackendActions.set(msg.requestId, { action: "machine.add", localTabId: activeTab?.tabId });
      if (
        !sendWs({
          type: "backend.machine.add",
          requestId: msg.requestId,
          target: msg.target,
          ...(msg.name ? { name: msg.name } : {}),
          ...(msg.interactive ? { interactive: true } : {}),
        })
      ) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.add",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_LOGIN": {
      pendingBackendActions.set(msg.requestId, { action: "machine.login", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.login", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.login",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_UPDATE": {
      pendingBackendActions.set(msg.requestId, { action: "machine.update", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.update", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.update",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_RENAME": {
      pendingBackendActions.set(msg.requestId, { action: "machine.rename", localTabId: activeTab?.tabId });
      if (
        !sendWs({
          type: "backend.machine.rename",
          requestId: msg.requestId,
          name: msg.name,
          nextName: msg.nextName,
        })
      ) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.rename",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_REMOVE": {
      pendingBackendActions.set(msg.requestId, { action: "machine.remove", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.remove", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.remove",
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "TERMINAL_LAUNCH": {
      const allowServerBind = Boolean(msg.url && isWorkspaceTab(msg.url) && typeof msg.tabId === "number");
      pendingTerminalLaunches.set(msg.requestId, {
        tabId: allowServerBind ? msg.tabId : undefined,
        localTabId: activeTab?.tabId,
        url: allowServerBind ? msg.url : undefined,
        title: allowServerBind ? msg.title : undefined,
      });
      if (
        !sendWs({
          type: "terminal.launch",
          requestId: msg.requestId,
          machine: msg.machine,
          mode: msg.mode,
          ...(msg.cwd ? { cwd: msg.cwd } : {}),
          ...(msg.harness ? { harness: msg.harness } : {}),
          ...(msg.name ? { name: msg.name } : {}),
          ...(msg.enableHarness ? { enableHarness: true } : {}),
          ...(msg.features ? { features: msg.features } : {}),
          ...(allowServerBind ? { tabId: msg.tabId, url: msg.url, title: msg.title } : {}),
        })
      ) {
        pendingTerminalLaunches.delete(msg.requestId);
        broadcastPanel({
          type: "TERMINAL_LAUNCH_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "SETTINGS_SAVE":
      settings = {
        host: normalizeHost(msg.settings.host),
        port: normalizePort(msg.settings.port),
        token: msg.settings.token.trim(),
      };
      setLocal(() => ({ [STORAGE_SETTINGS]: settings }));
      void registerPageDiagnostics();
      reconnectAttempt = 0;
      connectWs();
      return;
    case "WAITING_ALERTS_SET":
      waitingAlertsEnabled = msg.enabled;
      setLocal(() => ({ [STORAGE_WAITING_ALERTS]: waitingAlertsEnabled }));
      broadcastState();
      return;
    case "WAITING_ALERTS_TEST":
      void sendTestAlert();
      return;
    case "AUTO_RELOAD_SET":
      autoReloadOnUpdate = msg.enabled;
      setLocal(() => ({ [STORAGE_AUTO_RELOAD]: autoReloadOnUpdate }));
      syncDiskBuildWatch();
      broadcastState();
      return;
    case "EXTENSION_RELOAD":
      void reloadExtension(isUpdateAvailable(CLIENT_BUILD_ID, serverBuildId) ? serverBuildId : null, null);
      return;
    case "PICKER_TOGGLE":
      void setPickerMode(msg.active);
      return;
    case "SESSION_SELECT":
      setSelectedSessionKey(msg.sessionKey);
      broadcastState();
      return;
    case "SESSION_BIND":
      // His pick follows him to every tab with no session of its own; a workspace tab also keeps it as its own, here and on the hub.
      setSelectedSessionKey(msg.sessionKey);
      if (isWorkspaceTab(msg.url)) {
        setTabSession(msg.tabId, msg.sessionKey);
        rememberSiteSession(msg.url, msg.sessionKey);
        // Optimistically update local user binding so immediate tab queries stay in sync before server echo.
        bindings = [
          ...bindings.filter((b) => b.tabId !== msg.tabId),
          {
            tabId: msg.tabId,
            sessionKey: msg.sessionKey,
            boundBy: "user",
            boundAt: Date.now(),
            url: msg.url,
            title: msg.title,
          },
        ];
        sendWs({ type: "session.bind", tabId: msg.tabId, sessionKey: msg.sessionKey, url: msg.url, title: msg.title });
      }
      void pushPickerContext();
      broadcastState();
      return;
    case "ORCHESTRATOR_START":
      void startOrchestratorFromPanel(msg);
      return;
    case "TASK_CHANGE":
    case "TASK_UNBLOCK_REPLY":
    case "LOOP_ACTION":
    case "ANNOTATION_TRIAGE":
    case "TICKETS_LIST":
    case "TICKET_GET":
    case "INSIGHTS_GET":
    case "INSIGHTS_CONFIG":
    case "INSIGHTS_CLEAR":
    case "INSIGHTS_TICKET":
    case "SESSION_ADOPT_DRAFT":
    case "SESSION_CONFIGURE":
    case "SESSION_DETACH":
    case "SESSION_BRIEF":
    case "TICKET_PROMOTE":
    case "TICKET_WORKSPACE_CREATE":
    case "TICKET_START":
    case "BACKEND_SELECT":
    case "SETTINGS_CONFIG_GET":
    case "SETTINGS_CONFIG_SET":
    case "SETTINGS_PROJECTS_LIST":
    case "SETTINGS_PROJECT_ADD":
    case "SETTINGS_PROJECT_EDIT":
    case "SETTINGS_PROJECT_ARCHIVE":
    case "SETTINGS_PROJECT_YAML_GET":
    case "SETTINGS_PROJECT_YAML_SAVE":
    case "SETTINGS_DOCTOR_RUN":
    case "PROMPT_READ":
    case "PROMPT_RESPOND":
    case "THREAD_DELIVER":
      void forwardHubRequest(msg);
      return;
    case "THREAD_REPLY":
      void replyToThreadFromPanel(msg);
      return;
    case "SESSION_SET_PROJECT":
      pendingProjectMaps.add(msg.requestId);
      if (!sendWs({ type: "session.setProject", requestId: msg.requestId, target: msg.target, project: msg.project })) {
        pendingProjectMaps.delete(msg.requestId);
        broadcastPanel({
          type: "SESSION_SET_PROJECT_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "PANEL_ANNOTATION_SEND":
      void handlePanelAnnotationSend(msg).then((response) =>
        broadcastPanel({ type: "PANEL_ANNOTATION_RESULT", requestId: msg.requestId, response }),
      );
      return;
    case "THREAD_RESOLVE":
      if (!sendWs({ type: "thread.resolve", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_REOPEN":
      if (!sendWs({ type: "thread.reopen", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_DELETE":
      if (!sendWs({ type: "thread.delete", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to cuddy serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_HIGHLIGHT_PAGE":
      if (activeTab && mayInjectForPins(activeTab)) {
        void sendToContent(activeTab.tabId, { type: "THREAD_FOCUS", threadId: msg.threadId }).catch(() => {});
      }
      return;
    case "THREAD_SELECT_PAGE":
      if (activeTab && isAnnotatablePage(activeTab.url) && tabStatuses.get(activeTab.tabId) !== "loading") {
        const selected: BgToContentMessage = { type: "THREAD_SELECTED", threadId: msg.threadId };
        // Selecting a pin may bring the page script to a page with pins; clearing one only reaches a page that has it.
        void (msg.threadId && mayInjectForPins(activeTab) ? sendToContent(activeTab.tabId, selected) : chrome.tabs.sendMessage(activeTab.tabId, selected)).catch(
          () => {},
        );
      }
      return;
    case "THREAD_HOVER_PAGE":
      if (activeTab && isAnnotatablePage(activeTab.url) && tabStatuses.get(activeTab.tabId) !== "loading") {
        void chrome.tabs
          .sendMessage(activeTab.tabId, { type: "THREAD_HOVER", threadId: msg.threadId } satisfies BgToContentMessage)
          .catch(() => {});
      }
      return;
    case "THREAD_OPEN_PAGE":
      if (typeof msg.url === "string" && isAnnotatablePage(msg.url)) {
        if (activeTab) {
          void chrome.tabs.update(activeTab.tabId, { url: msg.url, active: true }).catch(() => {});
        } else {
          void chrome.tabs.create({ url: msg.url, active: true }).catch(() => {});
        }
      }
      return;
    case "AGENT_ACCESS_SET":
      void setAgentAccessFromPanel(msg.tabId, msg.url, msg.allowed);
      return;
    case "GROUP_PROJECT_TABS":
      void groupProjectTabs(msg.requestId);
      return;
  }
}

/**
 * The Sea tab's "Group tabs": one Chrome tab group per (window, project),
 * titled with the project and colored by it, joining a group of that title
 * already in the window instead of making a second one.
 */
/** Which of `tabs` belong to which chat and project, and which are the Deck's, from the bridge's current state. */
function sessionTabIndex(tabs: readonly ChromeTab[]): OpenTabIndex {
  return openTabIndex({ tabs, tabSessions, bindings, workspaces, previewDomains, preferredSessions, sessions, sea, hubOrigin: new URL(hubBaseUrl()).origin });
}

async function groupProjectTabs(requestId: string): Promise<void> {
  const reply = (r: { ok: boolean; groupedTabs?: number; groups?: number; projects?: number; error?: string }) =>
    broadcastPanel({ type: "GROUP_PROJECT_TABS_RESULT", requestId, groupedTabs: 0, groups: 0, projects: 0, ...r });
  try {
    await refreshTabs();
    const index = sessionTabIndex(allowedTabs);
    const plan = tabGroupPlan(index.byProject, await chrome.tabGroups.query({}));
    for (const step of plan) {
      const groupId = await chrome.tabs.group(
        step.groupId !== null ? { tabIds: step.tabIds, groupId: step.groupId } : { tabIds: step.tabIds, createProperties: { windowId: step.windowId } },
      );
      await chrome.tabGroups.update(groupId, { title: step.project, color: step.color });
    }
    reply({
      ok: true,
      groupedTabs: plan.reduce((n, step) => n + step.tabIds.length, 0),
      groups: plan.length,
      projects: new Set(plan.map((step) => step.project)).size,
    });
  } catch (err) {
    reply({ ok: false, error: `Couldn't group tabs: ${err instanceof Error ? err.message : String(err)}` });
  }
}

/**
 * The Side Panel's "Allow agent on this site" switch (or, on a stopped
 * localhost tab, "Allow again"). The panel has already asked Chrome for the
 * one origin's host permission inside the click; this re-checks the live tab
 * still shows that origin and that Chrome granted it before opening the tab.
 */
async function setAgentAccessFromPanel(tabId: number, requestedUrl: string, allowed: boolean): Promise<void> {
  const warn = (message: string) => broadcastPanel({ type: "TOAST", tone: "warn", message });
  let url: string;
  try {
    url = (await chrome.tabs.get(tabId)).url ?? "";
  } catch {
    warn("That tab is closed.");
    return;
  }
  const origin = httpOriginOf(url);
  if (!origin || origin !== httpOriginOf(requestedUrl)) {
    warn("The tab moved to another site. Try again on the page you want the agent on.");
    await refreshTabs();
    return;
  }
  if (agentAccessState(agentPolicy, tabId, url) === "unavailable") {
    warn("Agents can't use this page.");
    return;
  }
  if (allowed && !isLocalOrLanUrl(url)) {
    const granted = await chrome.permissions.contains({ origins: [originPermissionPattern(origin)] }).catch(() => false);
    if (!granted) {
      warn(`Chrome didn't grant access to ${origin}, so the agent stays off.`);
      return;
    }
  }
  setAgentPolicy(setAgentAccess(agentPolicy, tabId, url, allowed));
  if (allowed) {
    agentControl.reopened(tabId);
    // Record from now, so the page's requests are there when the agent first reads them.
    void injectPageDiagnostics(tabId);
  } else {
    await agentControl.release(tabId);
  }
  await refreshTabs();
}
