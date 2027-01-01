/**
 * In-memory hub bridging `cuddy serve` (and `cuddy mcp`) with the local Chrome
 * extension over a bidirectional WebSocket.
 *
 * Responsibilities:
 * - Track open localhost tabs synced from the extension (filtering out any
 *   non-localhost URL server-side as defense in depth).
 * - Hold silent `tabId ↔ sessionKey` bindings (no unsolicited prompts fired on
 *   connect; context flows on user Send or agent MCP call).
 * - Subscribe lazily to `hc` events only while an extension is connected,
 *   pushing live session status updates to the Side Panel.
 * - Dispatch user feedback briefs + annotated PNGs to Herdr sessions via
 *   `hc.send()` strictly on explicit Send press: never auto-drains
 *   delayed messages while `working`, and never forces past `blocked`.
 * - Push the live workspaces a tab's URL resolves to (ticket, agent session),
 *   so a pin on a workspace's app is filed as a pending annotation of its
 *   ticket for its agent to triage (core/annotations.ts); every task in
 *   cuddy.db, which the Side Panel adds to and moves; and every pending
 *   annotation, which it triages by hand. None of that types into a
 *   terminal; a queued annotation's Send now is his explicit Send.
 * - Relay typed RPC requests (`tabs.list`, `tab.snapshot`, `tab.highlight`,
 *   `tab.act`, `tab.diagnostics`) from `cuddy mcp` to the extension, letting
 *   agents read and drive localhost/LAN tabs, and other sites only while the
 *   extension reports the user's per-tab grant for that origin.
 */
import { spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { existsSync, rmSync, statSync, watch, type FSWatcher } from "fs";
import { homedir, uptime } from "os";
import { basename, join, resolve } from "path";
import { HARNESS, harnessOf } from "./agents/harness";
import type { Started } from "./agents/launch";
import { runlessLaunch } from "./agents/runless";
import { hcAddress, sanitizeTerminalName, validateMachineName } from "./agents/terminal-hc";
import {
  isHostAuthTerminal,
  isOrchestratorTerminal,
  matchRun,
  ORCHESTRATOR_ROLE,
  orchestratorProjectOf,
  parseTerminalAddress,
  projectLabelOf,
  ROLE_LABEL,
  RUN_LABEL,
  type ParsedTerminalAddress,
  type Terminal,
  type TerminalBackendId,
  type TerminalEvent,
  type TerminalFacts,
  type TerminalRef,
} from "./agents/terminal";
import {
  annotationNotFound,
  attachAnnotationToTask,
  createAnnotations,
  createTaskForAnnotation,
  dismissAnnotation,
  getAnnotation,
  listAnnotations,
  markAnnotationDelivered,
  markAnnotationQueued,
  newAnnotationId,
  type Annotation,
} from "./annotations";
import { hasVisibleModalDialog, isModalBlockedPrompt, type BlockedPromptSnapshot } from "./blocked-prompt";
import { readBlockedPrompt, respondToBlockedTerminal, type BlockedRespondRequest, type BlockedRespondResult } from "./blocked-respond";
import { agentTabAccess, UNTRUSTED_PAGE_DATA_NOTICE, type BrowserAction, type BrowserActionResult } from "./chrome-actions";
import {
  diagnosticsView,
  sanitizePageDiagnostics,
  stripUnsafeChars,
  type ConsoleView,
  type DiagnosticsQuery,
  type NetworkView,
} from "./chrome-diagnostics";
import { readExtensionBuildInfo, type ExtensionBuildInfo } from "./chrome-extension-pkg";
import {
  captureAttachments,
  clampSelection,
  decodeReplyImage,
  discardReplyImage,
  feedbackAttachmentFile,
  feedbackRootDir,
  formatAgentPrompt,
  formatAnnotationPrompt,
  formatSelectionPrompt,
  formatSelectionThreadBody,
  formatThreadReplyPrompt,
  formatUnblockReplyPrompt,
  writeFeedbackArtifacts,
  writeReplyImage,
  writeSelectionArtifacts,
  writeSnapshotPng,
  writeThreadReplyArtifacts,
  type ThreadReplyShots,
} from "./chrome-feedback";
import {
  CHROME_PROTOCOL_VERSION,
  formatSessionBrief,
  isWorkspaceTabUrl,
  matchWorkspaceForUrl,
  normalizePreviewDomains,
  parseHarnessFeaturesPatch,
  resolveHarnessFeatures,
  webPageUrl,
  type AnnotationThread,
  type AnnotationThreadAttachment,
  type AnnotationThreadAuthor,
  type AnnotationThreadStatus,
  type BackendActionKind,
  type ChromeAnnotationSummary,
  type ChromeAnnotationTriageAction,
  type ChromeBinding,
  type ChromeDaemonStatus,
  type ChromeDoctorSnapshot,
  type ChromeInsightsSnapshot,
  type ChromeMachineDetail,
  type ChromeProjectConfigSummary,
  type ChromeProjectSummary,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeSettingsProject,
  type ChromeTab,
  type ChromeTaskAction,
  type ChromeTaskSummary,
  type ChromeTelemetrySettings,
  type ChromeTerminalBackendInfo,
  type ChromeTicketDetail,
  type ChromeTicketList,
  type ChromeTicketQuery,
  type ChromeTicketSummary,
  type ChromeTicketTimelineItem,
  type ChromeUserConfigState,
  type ChromeWorkspaceEntry,
  type DomSnapshot,
  type ExtensionRpcMethod,
  type FeedbackBatch,
  type HarnessFeatures,
  type HarnessFeaturesPatch,
  type InsightsRangeDays,
  type ReplyImage,
  type SelectionSend,
  type ServerMessage,
  type UnblockDelivery,
} from "./chrome-protocol";
import { summarizeAnnotation, summarizeTask, summarizeTicket } from "./chrome-row-summaries";
import {
  harnessStatusOf,
  inspectToolReadiness,
  matchCallerSession,
  resolveSessionName,
  sessionAgentLabel,
  summarizePlainShell,
  summarizeSession,
} from "./chrome-session-summary";
import {
  addedSettingsProject,
  checkedSettingsUpdates,
  DoctorCache,
  liveProjectRepo,
  openProjectYaml,
  parsedProjectConfig,
  projectAddArgs,
  reloadCaddyAfterYamlSave,
  settingsProjectEdit,
  settingsProjects,
  userConfigSettings,
  writeProjectYaml,
  type AddedSettingsProject,
  type ProjectYamlView,
  type SettingsProjectEdit,
} from "./chrome-settings";
import { ChromeThreadStore, pinRecord, type ListThreadsOptions } from "./chrome-threads";
import { formatTicketPage, selectTicketPage, ticketDetailOf } from "./chrome-tickets";
import { readChromeToken, readPinnedChromeOrigin, readPinnedChromeOriginStamp, tokensEqual } from "./chrome-token";
import { chromeWorkspaceEntries } from "./chrome-workspaces";
import { projectNameAt } from "./config";
import { getDb } from "./db";
import type { CheckResult } from "./doctor";
import { runDoctorSubprocess } from "./doctor-run";
import { readFacts, type Facts, type TerminalBackends } from "./facts";
import { filingRun, isFiledByOrchestrator } from "./filed-by";
import { serviceStates } from "./fleet-read";
import { DEFAULT_HARNESS, HARNESSES, type HarnessId } from "./harness-id";
import { computeInsights, computeTicketTimeline } from "./insights";
import { appendEvent } from "./ledger/events";
import { getRun, latestEndedRunInTerminal, liveRunInTerminal, liveRunOfTicket, liveRunOfWorkspace, liveRuns, runByLaunchId, TERMINAL_BACKENDS, type Run } from "./ledger/runs";
import {
  liveOrchestratorProjectsOf,
  resolveTicketLineage,
  sessionLineageFields,
  type RunTicketInfo,
  type RunTicketLookup,
} from "./lineage";
import { logInfo, logWarn, toErrorPayload } from "./logger";
import { changeLoop, readLiveLoops, readLoop, type LoopChange } from "./loop";
import type { LoopSnapshot } from "./loop-schema";
import { deck, isOpen, machineName, startable } from "./needs";
import { startOrchestrator } from "./orchestrator";
import { cuddyDir } from "./paths";
import type { AddedProject } from "./project-add";
import type { ProjectEdit } from "./project-edit";
import { listProjects } from "./registry";
import { readLanAddress } from "./previews";
import { buildSeaSnapshot, seaThreadCounts } from "./sea-snapshot";
import { mapSessionProject, type ProjectMapping } from "./session-project";
import { reachOf, sessionBackend, sessionsOf, type Session } from "./sessions";
import {
  addTaskMessage,
  completeTask,
  createTask,
  getTask,
  listTasks,
  reopenTask,
  resolveTask,
  startTask,
  unblockTask,
  unblockTaskWithReply,
  updateTask,
  type ListTasksOptions,
  type Task,
  type TaskStoreOptions,
} from "./tasks";
import { clearToolCalls, telemetrySettings, updateTelemetrySettings } from "./telemetry";
import { readTicketPage } from "./ticket-page";
import { UNDONE_NEW } from "./ticket-verbs";
import { createTicket, getTicketById, getTicketBySlug, getTicketBySlugOrThrow, listTickets, type Ticket } from "./tickets";
import type { TranscriptStore } from "./transcripts/cache";
import { loadUserConfig } from "./user-config";
import { callVerb, readArgs, verbNamed, type VerbContext, type VerbResult } from "./verbs";
import { getWorkspaceByDir, getWorkspaceByTicketId, listWorkspaces, workspaceHolding } from "./workspaces";
import { CuddyError } from "../ui";
import type { EventFeed } from "../web/live";
import pkg from "../../package.json";

const RPC_TIMEOUT_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 150;
const BACKEND_INFO_TIMEOUT_MS = 4_000;
const MAX_TICKET_SUMMARIES = 100;
const THREADS_POLL_MS = 2_000;
/** How often the hub re-reads `extension/dist/build-info.json` while an extension is connected. */
const EXTENSION_BUILD_POLL_MS = 2_000;
const MAX_SPLIT_TITLE_CHARS = 96;
const MAX_PANEL_TASK_TITLE_CHARS = 240;

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function orchSetsEqual(
  a: ReadonlySet<string> | null | undefined,
  b: ReadonlySet<string> | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return setsEqual(a, b);
}

function cloneOrchSet(s: ReadonlySet<string> | null): Set<string> | null {
  return s === null ? null : new Set(s);
}

/** What each task.status action does, as the user (core/tasks.ts). None types into a terminal. */
const TASK_ACTION: Readonly<Record<ChromeTaskAction, (id: string, opts: TaskStoreOptions) => Task>> = {
  start: (id, opts) => startTask(id, {}, opts),
  done: (id, opts) => completeTask(id, { actor: "user" }, opts),
  resolve: resolveTask,
  reopen: reopenTask,
  unblock: unblockTask,
};

function inferSplitTicketTitle(thread: AnnotationThread): string {
  const firstUser = thread.messages.find((m) => m.author === "user") ?? thread.messages[0];
  const raw = firstUser?.body?.replace(/\s+/g, " ").trim() ?? "";
  if (raw) {
    if (raw.length <= MAX_SPLIT_TITLE_CHARS) return raw;
    const cut = raw.slice(0, MAX_SPLIT_TITLE_CHARS - 1);
    const lastSpace = cut.lastIndexOf(" ");
    const clean = lastSpace >= Math.floor(MAX_SPLIT_TITLE_CHARS * 0.6) ? cut.slice(0, lastSpace) : cut;
    return `${clean.trimEnd()}…`;
  }
  if (thread.selector) return `Fix ${thread.selector}`;
  try {
    const u = new URL(thread.pageKey || thread.pageUrl);
    return `Visual feedback on ${u.pathname || "/"}`;
  } catch {
    return "Visual feedback";
  }
}

/** A draft's title when he gave none: the chat's own name (resolveSessionName), else where it works, kept to one short line. */
function draftTitleOf(s: Session | null, address: string): string {
  const named = s ? resolveSessionName(s).name?.replace(/\s+/g, " ").trim() : null;
  const title = named || (s ? `Chat in ${basename(s.folder) || s.folder}` : `Chat in ${address}`);
  return title.length <= MAX_SPLIT_TITLE_CHARS ? title : `${title.slice(0, MAX_SPLIT_TITLE_CHARS - 1).trimEnd()}…`;
}

function urlOriginOf(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return u.origin && u.origin !== "null" ? u.origin.toLowerCase() : "";
  } catch {
    return "";
  }
}

export interface ChromeClientHandle {
  id: string;
  extensionId: string | null;
  push(msg: ServerMessage): void;
  close(code?: number, reason?: string): void;
}

export interface RevocableChromeSocket {
  id: string;
  expectedToken: string;
  requestOrigin: string | null;
  originStamp: string | null;
  revoke(reason: string): void;
}

export interface ResolvedBridgeSession {
  summary: ChromeSessionSummary;
  ref: TerminalRef | null;
  backend: TerminalBackendId;
}

/** A session with a reachable live terminal cuddy can type into. */
type ControllableSession = ResolvedBridgeSession & { ref: TerminalRef };

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ChromeBridgeOptions {
  backends: TerminalBackends;
  transcripts: () => TranscriptStore | null;
  feed: EventFeed;
  now?: () => number;
  rpcTimeoutMs?: number;
  /** Default: one on getDb()'s ledger. */
  threadStore?: ChromeThreadStore;
  onThreadsChanged?: () => void;
  /** Default: config.yaml's preview_domains. Normalized either way. */
  previewDomains?: readonly string[];
  /** How often to re-read the extension build while one is connected, to push `extension.build`; 0 never does. Default 2000. */
  extensionBuildPollMs?: number;
  /** Default: `extension/dist/build-info.json` (readExtensionBuildInfo). */
  readExtensionBuild?: () => ExtensionBuildInfo | null;
  /** Optional host boot epoch ms seam for tests; defaults to `now() - Math.floor(uptime() * 1000)`. */
  bootTimeMs?: () => number;
  /** Optional local pane/server start-time probe for tests (used when `liveTerminal.startedAt` is null, e.g. tmux). */
  localTerminalStartedAt?: (backend: TerminalBackendId, terminal: TerminalFacts) => number | null;
  /** On-demand doctor runner (default: runDoctorSubprocess). Strictly invoked only via `settings.doctor.run`. */
  runDoctor?: (opts?: { signal?: AbortSignal }) => Promise<CheckResult[]>;
}

/**
 * Best-effort start epoch ms for a local tmux pane (when `TerminalFacts.startedAt` is null):
 * reads `/proc/<pid>` mtime on Linux (pane process creation time) without spawning subprocesses,
 * falling back to `tmux display-message -p -t <id> #{start_time}` (server start time) on other platforms.
 */
function defaultLocalTerminalStartedAt(backend: TerminalBackendId, terminal: TerminalFacts): number | null {
  if (backend !== "tmux" || terminal.ref.machine !== null) return null;
  if (terminal.pid !== null && process.platform === "linux") {
    try {
      return Math.floor(statSync(`/proc/${terminal.pid}`).mtimeMs);
    } catch {
      // Fall through to tmux server start_time if /proc/<pid> is unavailable.
    }
  }
  try {
    const res = spawnSync("tmux", ["display-message", "-p", "-t", terminal.ref.id, "#{start_time}"], {
      encoding: "utf8",
      timeout: 1_000,
    });
    if (res.status === 0) {
      const secs = Number(res.stdout.trim());
      if (Number.isFinite(secs) && secs > 0) return Math.floor(secs * 1000);
    }
  } catch {
    // tmux unavailable or pane not on default server; bootTimeMs still guards host reboots.
  }
  return null;
}

/**
 * The hosts that reach this machine, where the workspaces' ports are: its
 * loopback and its LAN address. A pin on another machine's
 * `192.168.x.y:<port>` is that machine's service, never filed under the
 * workspace here that has the same port.
 */
export function thisMachineHosts(): string[] {
  const lan = readLanAddress();
  return ["127.0.0.1", ...(lan ? [lan] : [])];
}

export { formatSessionBrief } from "./chrome-protocol";

const TASKS_OFF_FOR_SESSION_MESSAGE =
  "Tasks & Pins are off for this session — enable them in the Harness menu to send page pins.";

/** What his queued comments wait for, said wherever one is queued. */
export const QUEUED_MESSAGE = "Saved & queued — session is waiting on a prompt. Approve it, then click Send.";

export interface FeedbackDispatchResult {
  /**
   * "queued": saved with its threads (or annotations) while the session waits on a prompt, sent later by his
   * explicit Send; for annotations, also when the send failed, `message` saying why.
   */
  status: "sent" | "queued" | "blocked" | "gone" | "error";
  briefPath: string | null;
  threadIds?: string[];
  /** The pending annotations its pins were filed as (fileAnnotations). */
  annotationIds?: string[];
  message?: string;
}

/** How his triage of an annotation from the Side Panel or Ticket page went (annotation.triage). */
export interface AnnotationTriageResult {
  ok: boolean;
  /** `deliver`'s: whether its prompt went, or why it still waits. */
  status?: "sent" | "blocked" | "gone" | "error";
  annotation?: ChromeAnnotationSummary;
  task?: ChromeTaskSummary;
  error?: string;
}

/** The reason a dismiss from the Side Panel or Ticket page records when he gives none. */
export const DISMISSED_BY_HAND = "Dismissed by hand: no task needed.";

export interface ThreadDeliverResult {
  status: "sent" | "blocked" | "gone" | "error";
  thread?: AnnotationThread;
  message?: string;
}

/** How long a sent `batch.id` answers repeats with its first result instead of filing again. */
export const FEEDBACK_DEDUP_TTL_MS = 60_000;
const FEEDBACK_DEDUP_MAX = 100;

interface FeedbackDispatchRecord {
  result: Promise<FeedbackDispatchResult>;
  /** Null while in flight; set once the batch was sent. Failures are forgotten so a retry can go. */
  sentAt: number | null;
}

export interface ThreadReplyDispatchResult {
  status: "sent" | "queued" | "blocked" | "gone" | "error";
  thread: AnnotationThread | null;
  briefPath: string | null;
  message?: string;
}

export interface SessionBriefResult {
  ok: boolean;
  status: "sent" | "blocked" | "gone" | "error";
  briefText?: string;
  message?: string;
}

export interface TicketStartResult {
  ok: boolean;
  slug: string;
  session?: ChromeSessionSummary;
  runId?: number;
  workspaceDir?: string;
  createdWorkspace?: boolean;
  error?: string;
  code?: string;
}

export interface BackendActionDispatchResult {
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

export class ChromeBridge {
  private readonly backends: TerminalBackends;
  private readonly transcripts: () => TranscriptStore | null;
  private readonly feed: EventFeed;
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly threads: ChromeThreadStore;
  private readonly onThreadsChanged: (() => void) | null;
  /** config.yaml's preview_domains, read once like the rest of its file-only settings: tabs on their subdomains are workspace tabs. */
  private readonly previewDomains: string[];
  private readonly extensionBuildPollMs: number;
  private readonly readExtensionBuild: () => ExtensionBuildInfo | null;
  private readonly bootTimeMs: () => number;
  private readonly localTerminalStartedAt: (backend: TerminalBackendId, terminal: TerminalFacts) => number | null;
  private readonly shutdownAbort = new AbortController();
  /** On-demand `settings.doctor.run` only: never run on connect or on a timer. */
  private readonly doctor: DoctorCache;

  private readonly clients = new Map<string, ChromeClientHandle>();
  private readonly revocableSockets = new Map<string, RevocableChromeSocket>();
  private readonly tabs = new Map<number, ChromeTab>();
  private readonly bindings = new Map<number, ChromeBinding>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly feedbackDispatches = new Map<string, FeedbackDispatchRecord>();
  /** Queued prompts being sent now, by prompt: a second Send waits for the first instead of sending again. */
  private readonly deliveries = new Map<string, Promise<ThreadDeliverResult>>();
  /** The same, for annotations' queued prompts. */
  private readonly annotationDeliveries = new Map<string, Promise<AnnotationTriageResult>>();

  private stopFeed: (() => void) | null = null;
  private credWatcher: FSWatcher | null = null;
  private threadsPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastThreadsMark: string | null = null;
  private extensionBuildTimer: ReturnType<typeof setInterval> | null = null;
  /** The build the connected extensions last heard of (welcome or `extension.build`), as `extension.build` carries it. */
  private lastExtensionBuild: { extensionBuildId: string | null; extensionVersion: string | null } | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;
  private refreshAgain = false;
  private stopped = false;
  /** Projects with a live reachable orchestrator observed on the most recent reachable `hc` read (`null` before first poll or while `hc` is unreachable). */
  private lastLiveOrchestratorProjects: Set<string> | null = null;
  /** Snapshot of `lastLiveOrchestratorProjects` last pushed to connected clients in `welcome` or `threads.updated` (`undefined` when no client has received a push). */
  private lastBroadcastOrchProjects: Set<string> | null | undefined = undefined;

  constructor(opts: ChromeBridgeOptions) {
    this.backends = opts.backends;
    this.transcripts = opts.transcripts;
    this.feed = opts.feed;
    this.now = opts.now ?? Date.now;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.onThreadsChanged = opts.onThreadsChanged ?? null;
    this.threads = opts.threadStore ?? new ChromeThreadStore({ now: this.now });
    this.previewDomains = normalizePreviewDomains(opts.previewDomains ?? loadUserConfig().preview_domains);
    this.extensionBuildPollMs = opts.extensionBuildPollMs ?? EXTENSION_BUILD_POLL_MS;
    this.readExtensionBuild = opts.readExtensionBuild ?? (() => readExtensionBuildInfo());
    this.bootTimeMs = opts.bootTimeMs ?? (() => this.now() - Math.floor(uptime() * 1000));
    this.localTerminalStartedAt = opts.localTerminalStartedAt ?? defaultLocalTerminalStartedAt;
    this.doctor = new DoctorCache({
      runDoctor: opts.runDoctor ?? ((o) => runDoctorSubprocess({ signal: o?.signal })),
      now: this.now,
      signal: this.shutdownAbort.signal,
    });
  }

  /** Whether at least one authenticated Chrome extension is connected. */
  isConnected(): boolean {
    return this.clients.size > 0;
  }

  /** The facts every live read here starts from: terminals, ledger and transcripts. */
  private readLiveFacts(): Promise<Facts> {
    return readFacts({ terminals: this.backends, transcripts: this.transcripts, now: this.now() });
  }

  /** Read live cuddy agent sessions plus unclaimed attachable plain-shell terminals for Canvas (without polluting Deck's `sessionsOf()`). */
  async listResolvedSessions(): Promise<ResolvedBridgeSession[]> {
    return this.resolvedFrom(await this.readLiveFacts());
  }

  /**
   * Batch-loaded `runId -> { ticketSlug, ticketTitle }` lookup backed by Facts
   * (when provided) and one chunked SQLite join over all distinct `agent:<runId>`
   * references in `tickets`, avoiding N+1 queries.
   */
  private makeRunTicketLookup(
    facts?: Pick<Facts, "runs" | "tickets">,
    tickets?: readonly { filed_by?: string }[],
  ): RunTicketLookup {
    const cache = new Map<number, RunTicketInfo | null>();
    const factRuns = facts ? new Map(facts.runs.map((r) => [r.id, r])) : null;
    const factTickets = facts ? new Map(facts.tickets.map((t) => [t.id, t])) : null;

    const sourceTickets = tickets ?? facts?.tickets;
    if (sourceTickets && sourceTickets.length > 0) {
      const missingIds = new Set<number>();
      for (const t of sourceTickets) {
        if (!t.filed_by) continue;
        const runId = filingRun(t.filed_by);
        if (runId === null || cache.has(runId)) continue;
        const factRun = factRuns?.get(runId);
        if (factRun) {
          const factTicket = factTickets?.get(factRun.ticket_id);
          if (factTicket) {
            cache.set(runId, { ticketSlug: factTicket.slug, ticketTitle: factTicket.title });
            continue;
          }
        }
        missingIds.add(runId);
      }
      if (missingIds.size > 0) {
        const ids = [...missingIds];
        const BATCH_SIZE = 500;
        for (let i = 0; i < ids.length; i += BATCH_SIZE) {
          const chunk = ids.slice(i, i + BATCH_SIZE);
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = getDb()
            .query(
              `SELECT r.id AS run_id, t.slug AS slug, t.title AS title
               FROM runs r
               LEFT JOIN tickets t ON t.id = r.ticket_id
               WHERE r.id IN (${placeholders})`,
            )
            .all(...chunk) as { run_id: number; slug: string | null; title: string | null }[];
          for (const row of rows) {
            cache.set(row.run_id, row.slug ? { ticketSlug: row.slug, ticketTitle: row.title ?? "" } : null);
          }
        }
        for (const id of ids) {
          if (!cache.has(id)) cache.set(id, null);
        }
      }
    }

    return (runId: number): RunTicketInfo | null => {
      if (cache.has(runId)) return cache.get(runId)!;
      const run = factRuns?.get(runId) ?? getRun(runId);
      const ticket = run ? (factTickets?.get(run.ticket_id) ?? getTicketById(run.ticket_id)) : null;
      const info = ticket ? { ticketSlug: ticket.slug, ticketTitle: ticket.title } : null;
      cache.set(runId, info);
      return info;
    };
  }

  /**
   * Projects with a live reachable orchestrator in `facts`, or `null` when
   * home `hc` is out of reach (unknown liveness — never false-positive gone).
   */
  private liveOrchestratorProjectsFromFacts(facts: Facts): Set<string> | null {
    if (reachOf(facts, "hc", null) !== "reachable") return null;
    return liveOrchestratorProjectsOf(
      facts.terminals
        .filter((t) => t.backend === "hc" && t.facts.state === "live" && isOrchestratorTerminal(t.facts))
        .map((t) => {
          const src = facts.sources.find((s) => s.backend === "hc" && s.machine === t.facts.ref.machine);
          return {
            role: "orchestrator" as const,
            project: orchestratorProjectOf(t.facts),
            reachable: src?.reach !== "out-of-reach",
          };
        }),
    );
  }

  private async readLiveOrchestratorProjects(): Promise<Set<string> | null> {
    try {
      const live = await this.backends.hc.list({ machine: "*", labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE } });
      const projects = new Set<string>();
      for (const t of live) {
        if (t.state !== "live" || !isOrchestratorTerminal(t)) continue;
        const project = orchestratorProjectOf(t);
        if (project) projects.add(project);
      }
      this.lastLiveOrchestratorProjects = projects;
      return projects;
    } catch {
      this.lastLiveOrchestratorProjects = null;
      return null;
    }
  }

  private resolvedFrom(facts: Facts): ResolvedBridgeSession[] {
    const agentSessions = sessionsOf(facts);
    const liveOrchProjects = this.liveOrchestratorProjectsFromFacts(facts);
    this.lastLiveOrchestratorProjects = liveOrchProjects;
    const lookupRun = this.makeRunTicketLookup(
      facts,
      agentSessions.flatMap((s) => (s.ticket ? [s.ticket] : [])),
    );
    const claimed = new Set<string>();
    const resolved: ResolvedBridgeSession[] = agentSessions.map((s) => {
      const backendId: TerminalBackendId = sessionBackend(s);
      const backend = this.backendFor(backendId);
      const canAttach = Boolean(backend?.can.attach && backend.attach);
      const reachableTmux = backendId === "tmux" && Boolean(s.terminal && s.terminal.state === "live" && s.reach !== "out-of-reach");
      if (s.terminal) {
        claimed.add(`${backendId}:${hcAddress(s.terminal.ref)}`);
      }
      const lineage = s.ticket ? resolveTicketLineage(s.ticket.filed_by, lookupRun, liveOrchProjects) : null;
      return {
        summary: summarizeSession(s, machineName(facts, s.machine), this.backends, lineage),
        ref: s.terminal && (canAttach || reachableTmux) ? s.terminal.ref : null,
        backend: backendId,
      };
    });

    for (const listed of facts.terminals) {
      if (listed.facts.state !== "live") continue;
      const backend = this.backendFor(listed.backend);
      if (!backend?.can.attach || !backend.attach) continue;
      if (reachOf(facts, listed.backend, listed.facts.ref.machine) === "out-of-reach") continue;
      // A terminal carrying a live run's label belongs to that run, not a standalone shell.
      const owner = listed.facts.labels[RUN_LABEL];
      if (owner !== undefined && facts.runs.some((r) => r.launch_id === owner && r.ended_at === null)) continue;
      const claimKey = `${listed.backend}:${hcAddress(listed.facts.ref)}`;
      if (claimed.has(claimKey)) continue;
      claimed.add(claimKey);
      resolved.push({
        summary: summarizePlainShell(listed.facts, listed.backend, machineName(facts, listed.facts.ref.machine), backend),
        ref: listed.facts.ref,
        backend: listed.backend,
      });
    }

    return resolved;
  }

  private backendFor(id: TerminalBackendId): Terminal | undefined {
    if (id === "hc") return this.backends.hc;
    if (id === "tmux") return this.backends.tmux;
    return undefined;
  }

  /** The backend new terminals start in: the one he chose in config.yaml (terminal_backend), read now, so a change elsewhere counts at once. */
  private chosenBackend(): Terminal {
    return this.backends[loadUserConfig().terminal_backend ?? "hc"];
  }

  /** Read the chosen backend's capabilities, daemon status and connected machines, and what may be chosen, for Canvas Settings. */
  async readTerminalBackendInfo(): Promise<ChromeTerminalBackendInfo> {
    const primary = this.chosenBackend();
    const signal = AbortSignal.timeout(BACKEND_INFO_TIMEOUT_MS);

    const readDaemon = async (): Promise<ChromeDaemonStatus | null> => {
      if (!primary.can.daemonControl || !primary.hostControl?.daemonStatus) return null;
      try {
        return await primary.hostControl.daemonStatus(signal);
      } catch (err) {
        return {
          running: false,
          version: null,
          homeHost: null,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const readMachines = async (): Promise<ChromeMachineDetail[]> => {
      if (!primary.can.machines) return [];
      try {
        if (primary.hostControl?.machineDetails) {
          return await primary.hostControl.machineDetails(signal);
        }
        if (primary.machines) {
          return await primary.machines(signal);
        }
      } catch {
        // Leave empty when machine listing is temporarily unreachable.
      }
      return [];
    };

    const [daemon, machines] = await Promise.all([readDaemon(), readMachines()]);
    return {
      id: primary.id,
      label: primary.label,
      version: daemon?.version ?? null,
      capabilities: { ...primary.can },
      daemon,
      machines,
      availableBackends: TERMINAL_BACKENDS,
    };
  }

  /**
   * His choice of the backend new terminals start in, saved to config.yaml
   * through `config set` (checked there), then told to every Side Panel.
   * Runs already started keep theirs; nothing is typed anywhere.
   */
  async selectTerminalBackend(backend: string): Promise<ChromeTerminalBackendInfo> {
    await this.callVerbAsHim("config.set", { terminal_backend: backend });
    this.doctor.invalidate();
    const terminalBackend = await this.readTerminalBackendInfo();
    this.broadcast({ type: "backend.updated", terminalBackend });
    // tmux's terminals are read only while it is chosen (facts.ts readTerminals): the sessions may change with it.
    this.scheduleSessionBroadcast();
    return terminalBackend;
  }

  /** A verb run as him, from the Side Panel: through the verb table's one door (callVerb), as the command line and pages run it. */
  private async callVerbAsHim(name: string, args: Record<string, unknown>): Promise<VerbResult> {
    const verb = verbNamed(name);
    const ctx: VerbContext = {
      actor: "you",
      actorRef: null,
      cwd: null,
      interactive: null,
      backends: this.backends,
      transcripts: this.transcripts,
      tidy: { doctor: () => [] },
      signal: this.shutdownAbort.signal,
      now: this.now,
    };
    return callVerb(verb, ctx, () => readArgs(verb, args, (a) => `${name} needs ${a.name}.`));
  }

  async listSessions(): Promise<ChromeSessionSummary[]> {
    return (await this.listResolvedSessions()).map((r) => r.summary);
  }

  /** The Deck's sea as the Side Panel's Sea tab reads it (sea-snapshot.ts), from one read of the facts. */
  async seaSnapshot(): Promise<ChromeSeaSnapshot> {
    return this.seaFrom(await this.readLiveFacts());
  }

  private seaFrom(facts: Facts): ChromeSeaSnapshot {
    const d = deck(facts);
    let active: AnnotationThread[] = [];
    try {
      active = this.threads.listThreads({ status: "active" });
    } catch (err) {
      logWarn("chrome", "sea_threads_read_failed", toErrorPayload(err));
    }
    const boatSlugs = new Set<string>();
    for (const r of d.sea) {
      if (r.rock) for (const b of r.rock.boats) if (b.ticket) boatSlugs.add(b.ticket);
      for (const s of r.stops) for (const b of s.boats) if (b.ticket) boatSlugs.add(b.ticket);
      for (const b of r.boats) if (b.ticket) boatSlugs.add(b.ticket);
    }
    const seaTickets = boatSlugs.size > 0 ? facts.tickets.filter((t) => boatSlugs.has(t.slug)) : [];
    return buildSeaSnapshot({
      deck: d,
      routeThreads: seaThreadCounts(active, facts.tickets, d.sea),
      projects: this.mappableProjects(),
      now: facts.now,
      tickets: facts.tickets,
      runTicket: this.makeRunTicketLookup(facts, seaTickets),
      liveOrchestratorProjects: this.liveOrchestratorProjectsFromFacts(facts),
    });
  }

  /**
   * The live workspaces a tab's URL is matched to (chrome-workspaces.ts), from
   * one read of the facts: home's, whose services' pid files and cuddy.yaml
   * cuddy can read. Empty when they can't be read, which matches no tab.
   */
  private workspacesFrom(facts: Facts): ChromeWorkspaceEntry[] {
    try {
      const home = facts.workspaces.filter((w) => w.machine === null && w.present !== false);
      return chromeWorkspaceEntries({
        workspaces: facts.workspaces,
        tickets: facts.tickets,
        sessions: sessionsOf(facts),
        services: serviceStates(home),
        slugs: new Map(listWorkspaces().map((w) => [w.uid, w.slug])),
        previewDomains: this.previewDomains,
      });
    } catch (err) {
      logWarn("chrome", "workspaces_read_failed", toErrorPayload(err));
      return [];
    }
  }

  /** What a chat may be mapped to: the registered projects. */
  private mappableProjects(): string[] {
    try {
      return Object.keys(listProjects()).sort();
    } catch {
      return [];
    }
  }

  /**
   * Map the chat in terminal `target` to `project`, or take it off one with
   * null (session-project.ts, as `cuddy map` and the Deck's picker do), then
   * tell the Deck and every Side Panel.
   */
  async setSessionProject(target: string, project: string | null): Promise<ProjectMapping> {
    const mapped = await mapSessionProject(await this.readLiveFacts(), this.backends, target, project, this.mappableProjects());
    logInfo("chrome", "session_project_mapped", { ...mapped });
    this.onThreadsChanged?.();
    this.scheduleSessionBroadcast();
    return mapped;
  }

  // ── Drafts and workspaces from the Side Panel: cuddy.db and the project's repo, never a terminal ──

  /**
   * The chat `sessionKey` names (`hc:t4`, `hc:<machine>/t4`, `tmux:%12`, a
   * bare address, or its `run:<id>`) on a ticket: the run and ticket it has
   * already, else a new draft agent.adopt makes for it (in `project`, else its
   * mapped project, else its folder's, else DRAFT_PROJECT), titled `title`,
   * else the task's, else after the chat. With `initialTask`, his task on that
   * ticket. Asking again answers with the same run and ticket.
   */
  async adoptDraftSession(input: {
    sessionKey: string;
    title?: string;
    project?: string | null;
    harness?: HarnessId;
    initialTask?: { title: string; body?: string };
    features?: HarnessFeaturesPatch;
  }): Promise<{ ticket: ChromeTicketSummary; runId: number; task?: ChromeTaskSummary; features: HarnessFeatures }> {
    const key = input.sessionKey.trim();
    const runNamed = /^run:(\d+)$/.exec(key);
    const parsed = runNamed ? null : parseTerminalAddress(key);
    if (!runNamed && !parsed) {
      throw new CuddyError(`"${key}" isn't a session or terminal address.`, "USAGE");
    }
    const held = runNamed ? getRun(Number(runNamed[1])) : liveRunInTerminal(parsed!.backend, parsed!.ref);
    if (runNamed && (!held || held.ended_at !== null)) throw new CuddyError(`No live session matches "${key}".`, "SESSION_NOT_FOUND");
    let run = held;
    let made = false;
    if (!run) {
      const adoptTarget = parsed!.backend === "hc" ? parsed!.address : parsed!.key;
      try {
        const adopted = await this.adoptAsDraft(parsed!, adoptTarget, input);
        run = adopted.run;
        made = adopted.made;
      } catch (err) {
        // Two concurrent adopt_draft calls for the same terminal can race past the initial check;
        // recover the winner's run idempotently instead of failing with RUN_CLAIMED.
        if (err instanceof CuddyError && err.code === "RUN_CLAIMED") {
          const raced = liveRunInTerminal(parsed!.backend, parsed!.ref);
          if (raced) run = raced;
          else throw err;
        } else {
          throw err;
        }
      }
    }
    const ticket = getTicketById(run.ticket_id);
    if (!ticket) throw new CuddyError(`Run #${run.id}'s ticket is gone.`, "TICKET_NOT_FOUND");
    const features = resolveHarnessFeatures(run.features_json, { isDraft: ticket.draft });
    // Migrate persisted pending annotations, task session references, and ALL tab bindings (including agent
    // browser_connect bindings, preserving boundBy) from the old terminal key (`<backend>:<addr>`) to `run:<id>`.
    let bindingsMigrated = false;
    if (parsed) {
      const fromKey = parsed.key;
      const toKey = `run:${run.id}`;
      const ts = this.now();
      const db = this.threads.taskOptions().db ?? getDb();
      db.transaction(() => {
        db.query(
          "UPDATE annotations SET session_id = ?, ticket_slug = COALESCE(ticket_slug, ?), updated_at = ? WHERE session_id = ? AND triage_state = 'pending' AND (ticket_slug IS NULL OR ticket_slug = ?)",
        ).run(toKey, ticket.slug, ts, fromKey, ticket.slug);
        db.query(
          "UPDATE tasks SET session_id = ?, updated_at = ? WHERE session_id = ? AND ticket_slug = ?",
        ).run(toKey, ts, fromKey, ticket.slug);
      }).immediate();
      for (const [tabId, binding] of this.bindings) {
        if (binding.sessionKey === fromKey) {
          this.bindings.set(tabId, { ...binding, sessionKey: toKey });
          bindingsMigrated = true;
        }
      }
    }
    const task = input.initialTask
      ? summarizeTask(createTask({ ticketSlug: ticket.slug, title: input.initialTask.title, body: input.initialTask.body ?? null, source: "human" }, this.threads.taskOptions()))
      : undefined;
    logInfo("chrome", "session_adopted_draft", { session: key, run: run.id, ticket: ticket.slug, made, task: task?.id ?? null });
    if (bindingsMigrated) this.broadcastBindings();
    this.broadcastThreads(true, false);
    await this.broadcastSessions();
    return {
      ticket: summarizeTicket(ticket, this.makeRunTicketLookup(undefined, [ticket]), this.lastLiveOrchestratorProjects),
      runId: run.id,
      ...(task ? { task } : {}),
      features,
    };
  }

  /**
   * Reattach a previously detached open draft on the same terminal & folder
   * when eligible, otherwise run `agent.adopt --draft` to mint a fresh draft.
   */
  private async adoptAsDraft(
    parsed: ParsedTerminalAddress,
    adoptTarget: string,
    input: {
      sessionKey: string;
      title?: string;
      project?: string | null;
      harness?: HarnessId;
      initialTask?: { title: string };
      features?: HarnessFeaturesPatch;
    },
  ): Promise<{ run: Run; made: boolean }> {
    const facts = await this.readLiveFacts();
    const session =
      sessionsOf(facts).find(
        (s) =>
          s.terminal !== null &&
          sessionBackend(s) === parsed.backend &&
          s.terminal.ref.machine === parsed.ref.machine &&
          s.terminal.ref.id === parsed.ref.id,
      ) ?? null;
    const liveTerminal = session?.terminal ?? (await this.backends[parsed.backend].get(parsed.ref));
    const liveCwd = liveTerminal?.cwd ?? null;
    const requestedProject = input.project?.trim() || null;
    const mapped = liveTerminal ? projectLabelOf(liveTerminal) : null;
    const effectiveRequestedProject =
      requestedProject || (mapped && Object.hasOwn(listProjects(), mapped) ? mapped : null);

    const ended = latestEndedRunInTerminal(parsed.backend, parsed.ref);
    if (ended && ended.end_reason === "detached" && ended.ticket_id !== null && liveTerminal && liveCwd && ended.folder) {
      const terminalStartedAt =
        liveTerminal.startedAt ?? this.localTerminalStartedAt(parsed.backend, liveTerminal);
      const staleByStart =
        terminalStartedAt !== null && ended.ended_at !== null && terminalStartedAt > ended.ended_at;
      const staleByBoot =
        parsed.ref.machine === null && ended.ended_at !== null && ended.ended_at < this.bootTimeMs();
      const prevTicket = !staleByStart && !staleByBoot ? getTicketById(ended.ticket_id) : null;
      if (
        prevTicket &&
        prevTicket.draft === true &&
        isOpen(prevTicket.status) &&
        resolve(liveCwd) === resolve(ended.folder) &&
        liveRunOfTicket(prevTicket.id) === null &&
        (!effectiveRequestedProject || effectiveRequestedProject === prevTicket.project)
      ) {
        const mergedFeatures: HarnessFeaturesPatch = {
          ...parseHarnessFeaturesPatch(ended.features_json),
          ...(input.features ?? {}),
        };
        const hasMergedFeatures = Object.keys(mergedFeatures).length > 0;
        try {
          const reattached = await this.callVerbAsHim("agent.adopt", {
            terminal: adoptTarget,
            ticket: prevTicket.slug,
            ...(input.harness ? { harness: input.harness } : {}),
            ...(hasMergedFeatures ? { features: mergedFeatures } : {}),
          });
          return { run: reattached.run as Run, made: false };
        } catch (err) {
          if (
            !(
              err instanceof CuddyError &&
              (err.code === "RUN_CLAIMED" || err.code === "PROJECT_MISMATCH") &&
              liveRunInTerminal(parsed.backend, parsed.ref) === null
            )
          ) {
            throw err;
          }
        }
      }
    }

    const project = effectiveRequestedProject;
    const title = input.title?.trim() || input.initialTask?.title.trim() || draftTitleOf(session, adoptTarget);
    const hasFeatures = input.features !== undefined && Object.keys(input.features).length > 0;
    const adopted = await this.callVerbAsHim("agent.adopt", {
      terminal: adoptTarget,
      title,
      draft: true,
      ...(project ? { project } : {}),
      ...(input.harness ? { harness: input.harness } : {}),
      ...(hasFeatures ? { features: input.features } : {}),
    });
    return { run: adopted.run as Run, made: true };
  }

  /**
   * Configure per-session harness features (`tasks`, `loop`, `telemetry`) on
   * any live run (adopted or workspace) via the human-only `run.configure` verb.
   * Refuses shells, orchestrators, and untracked terminals cleanly; never types
   * into a terminal.
   */
  async configureSession(input: {
    sessionKey: string;
    features: HarnessFeaturesPatch;
  }): Promise<{ runId: number; features: HarnessFeatures }> {
    const key = input.sessionKey.trim();
    if (!key) throw new CuddyError("session.configure requires a non-empty sessionKey.", "USAGE");
    const toggleArgs: Record<string, string> = {};
    if (typeof input.features.tasks === "boolean") toggleArgs.tasks = input.features.tasks ? "on" : "off";
    if (typeof input.features.loop === "boolean") toggleArgs.loop = input.features.loop ? "on" : "off";
    if (typeof input.features.telemetry === "boolean") toggleArgs.telemetry = input.features.telemetry ? "on" : "off";
    if (Object.keys(toggleArgs).length === 0) {
      throw new CuddyError("Specify at least one feature to configure (tasks, loop, or telemetry).", "USAGE");
    }

    const runNamed = /^run:(\d+)$/.exec(key);
    let verbArgs: Record<string, unknown>;
    if (runNamed) {
      verbArgs = { run: Number(runNamed[1]) };
    } else {
      const parsed = parseTerminalAddress(key);
      if (parsed) {
        let liveRun = liveRunInTerminal(parsed.backend, parsed.ref);
        if (!liveRun) {
          const liveTerminal = await this.backends[parsed.backend].get(parsed.ref).catch(() => null);
          if (liveTerminal) {
            const labelRun = liveTerminal.labels[RUN_LABEL] ? runByLaunchId(liveTerminal.labels[RUN_LABEL]) : null;
            if (labelRun && labelRun.ended_at === null) {
              liveRun = labelRun;
            } else if (isOrchestratorTerminal(liveTerminal)) {
              throw new CuddyError("Orchestrator terminals don't use per-session Harness features.", "NOT_CONFIGURABLE");
            } else if (isHostAuthTerminal(liveTerminal)) {
              throw new CuddyError("Host login terminals don't use per-session Harness features.", "NOT_CONFIGURABLE");
            } else if (harnessOf(liveTerminal) === null) {
              throw new CuddyError("Plain shell terminals can't be configured with Harness features.", "NOT_CONFIGURABLE");
            }
          }
          if (!liveRun) {
            throw new CuddyError("Turn on cuddy tracking for this terminal before configuring Harness features.", "RUN_NOT_FOUND");
          }
        }
        verbArgs = { run: liveRun.id };
      } else {
        verbArgs = { ticket: key };
      }
    }

    const result = await this.callVerbAsHim("run.configure", { ...verbArgs, ...toggleArgs });
    const run = result.run as Run;
    const features = result.features as HarnessFeatures;
    logInfo("chrome", "session_configured", { session: key, run: run.id, features });
    await this.broadcastSessions();
    this.broadcastThreads(true, false);
    return { runId: run.id, features };
  }

  /**
   * Detach cuddy's harness tracking from a live run (`run.detach`), migrate any
   * tab bindings from `run:<id>` back to `<backend>:<id>`, and push fresh
   * bindings, threads, and sessions. Never kills the terminal and never types
   * into it.
   */
  async detachSession(sessionKey: string): Promise<{ terminalKey: string | null }> {
    const key = sessionKey.trim();
    if (!key) throw new CuddyError("session.detach requires a non-empty sessionKey.", "USAGE");
    const runNamed = /^run:(\d+)$/.exec(key);
    let verbArgs: Record<string, unknown>;
    if (runNamed) {
      verbArgs = { run: Number(runNamed[1]) };
    } else {
      const parsed = parseTerminalAddress(key);
      verbArgs = parsed ? { terminal: parsed.backend === "hc" ? parsed.address : parsed.key } : { ticket: key };
    }
    const result = await this.callVerbAsHim("run.detach", verbArgs);
    const run = result.run as Run;
    const terminalKey = (result.terminal as string | null) ?? null;
    const fromKey = `run:${run.id}`;
    const didDetach = result.detached === true;
    let bindingsMigrated = false;
    if (didDetach && terminalKey) {
      const ts = this.now();
      const db = this.threads.taskOptions().db ?? getDb();
      db.transaction(() => {
        db.query(
          "UPDATE annotations SET session_id = ?, updated_at = ? WHERE session_id = ? AND triage_state = 'pending'",
        ).run(terminalKey, ts, fromKey);
        db.query(
          "UPDATE tasks SET session_id = ?, updated_at = ? WHERE session_id = ? AND status != 'done'",
        ).run(terminalKey, ts, fromKey);
      }).immediate();
      for (const [tabId, binding] of this.bindings) {
        if (binding.sessionKey === fromKey) {
          this.bindings.set(tabId, { ...binding, sessionKey: terminalKey });
          bindingsMigrated = true;
        }
      }
    }
    logInfo("chrome", "session_detached", { session: key, run: run.id, detached: didDetach, terminalKey });
    if (bindingsMigrated) this.broadcastBindings();
    if (didDetach) {
      this.broadcastThreads();
      await this.broadcastSessions();
    }
    return { terminalKey };
  }

  /**
   * Explicit user-clicked CLI orientation for a tracked terminal.
   * Requires a live run and ticket; sends via the single explicit-Send seam
   * without forcing past visible prompts, and returns `briefText` so the UI can
   * offer a Copy fallback when blocked or on tmux.
   */
  async briefSession(sessionKey: string): Promise<SessionBriefResult> {
    const key = sessionKey.trim();
    if (!key) return { ok: false, status: "error", message: "session.brief requires a non-empty sessionKey." };
    const facts = await this.readLiveFacts();
    const live = this.resolvedFrom(facts);
    const resolved = await this.resolveSession(key, live);
    if (!resolved) {
      return { ok: false, status: "gone", message: `Session "${key}" is no longer running.` };
    }
    const runMatch = /^run:(\d+)$/.exec(resolved.summary.key);
    const liveRun = runMatch ? getRun(Number(runMatch[1])) : null;
    if (!liveRun || liveRun.ended_at !== null) {
      return { ok: false, status: "error", message: "Turn on cuddy tracking for this terminal before briefing it." };
    }
    const ticket = getTicketById(liveRun.ticket_id);
    if (!ticket) {
      return { ok: false, status: "error", message: `Run #${liveRun.id}'s ticket is gone.` };
    }
    const features = resolveHarnessFeatures(liveRun.features_json, { isDraft: ticket.draft });
    if (!features.tasks && !features.loop) {
      return {
        ok: false,
        status: "error",
        message: "Tasks & Pins and Dev Loop are both off for this session — enable at least one before briefing the agent.",
      };
    }
    const briefText = formatSessionBrief(ticket.slug, features);
    const target = await this.resolvableAgentSession(
      resolved.summary.key,
      "Plain shell terminals don't accept agent briefs — select a tracked AI agent session.",
      live,
    );
    if (!target.ok) {
      return { ok: false, status: target.status, briefText, message: target.message };
    }
    let outcome: "sent" | "blocked" | "gone";
    try {
      outcome = await this.sendPromptForUser(target.resolved, briefText, false);
    } catch (err) {
      return { ok: false, status: "error", briefText, message: `Could not send brief: ${err instanceof Error ? err.message : String(err)}` };
    }
    logInfo("chrome", outcome === "sent" ? "session_brief_sent" : "session_brief_not_sent", {
      session: target.resolved.summary.key,
      ticket: ticket.slug,
      outcome,
    });
    if (outcome === "sent") return { ok: true, status: "sent", briefText };
    if (outcome === "blocked") {
      return {
        ok: false,
        status: "blocked",
        briefText,
        message: target.resolved.summary.message ?? "Session is waiting on a prompt — approve it first, or copy the brief.",
      };
    }
    return { ok: false, status: "gone", briefText, message: "Session terminal is gone." };
  }

  /** His promotion of a draft onto his backlog (ticket.promote), then told to every Side Panel. */
  async promoteDraftTicket(input: { slug: string; project?: string; title?: string }): Promise<ChromeTicketSummary> {
    const result = await this.callVerbAsHim("ticket.promote", { ticket: input.slug, ...(input.project?.trim() ? { project: input.project } : {}), ...(input.title !== undefined ? { title: input.title } : {}) });
    this.broadcastThreads(true, false);
    await this.broadcastSessions();
    const promoted = result.ticket as Ticket;
    return summarizeTicket(promoted, this.makeRunTicketLookup(undefined, [promoted]), this.lastLiveOrchestratorProjects);
  }

  /**
   * Make a ticket's workspace (`cuddy workspace create <slug> --project
   * <its project> --ticket <slug>`): every check the verb makes (a
   * registered project with its repo and cuddy.yaml, max_workspaces, the
   * branch free) is its own. A ticket that has a workspace already, or
   * whose project isn't his, is refused first, saying so.
   */
  async createTicketWorkspace(slug: string): Promise<ChromeWorkspaceEntry> {
    const ticket = getTicketBySlugOrThrow(slug.trim());
    const existing = getWorkspaceByTicketId(ticket.id);
    if (existing) {
      throw new CuddyError(`${ticket.slug} has a workspace already: ${existing.branch} (${existing.dir}).`, "WORKSPACE_EXISTS", { hint: "Open it, or remove it first (cuddy workspace cleanup)." });
    }
    if (!Object.hasOwn(listProjects(), ticket.project)) {
      throw new CuddyError(`${ticket.slug} is in ${ticket.project}, which is no registered project, so it has no repo to make a workspace in.`, "PROJECT_NOT_FOUND", {
        field: "project",
        hint: ticket.draft ? `Promote it into one of your projects first: cuddy ticket promote ${ticket.slug} --project <name>.` : "cuddy projects list names them.",
      });
    }
    const created = await this.callVerbAsHim("workspace.create", { branch: ticket.slug, project: ticket.project, ticket: ticket.slug });
    const ws = getWorkspaceByDir(created.dir as string);
    if (!ws) throw new CuddyError(`cuddy made ${created.dir as string}, but has no workspace there.`, "WORKSPACE_NOT_FOUND");
    logInfo("chrome", "ticket_workspace_created", { ticket: ticket.slug, workspace: ws.uid });
    this.broadcastThreads();
    const entry = this.workspacesFrom(await this.readLiveFacts()).find((w) => w.uid === ws.uid);
    // A workspace with no addressable service matches no tab's URL, so the live list leaves it out: said bare instead.
    return entry ?? { uid: ws.uid, slug: ws.slug ?? "", project: ws.project, branch: ws.branch, dir: ws.dir, ticketSlug: ticket.slug, ticketTitle: ticket.title, sessionId: null, ports: [], hosts: [] };
  }

  /**
   * One-click start of a ticket's Ticket Workspace + agent session from the
   * Chrome Side Panel, strictly human-only via the shared
   * `agent.start` verb. Reuses workspace creation, WIP cap enforcement,
   * terminal backend selection, harness wiring, and telemetry automatically.
   */
  async startTicket(input: {
    slug: string;
    harness?: HarnessId;
    machine?: string | null;
    tabId?: number;
  }): Promise<TicketStartResult> {
    const slug = input.slug.trim();
    if (!slug) {
      return { ok: false, slug: "", error: "ticket.start requires a non-empty slug.", code: "USAGE" };
    }
    try {
      const ticket = getTicketBySlugOrThrow(slug);
      if (ticket.draft) {
        return {
          ok: false,
          slug: ticket.slug,
          code: "TICKET_DRAFT",
          error: `Ticket ${ticket.slug} is still a draft. Promote it to a registered project before starting a workspace.`,
        };
      }
      if (!Object.hasOwn(listProjects(), ticket.project)) {
        throw new CuddyError(
          `${ticket.slug} is in ${ticket.project}, which is no registered project, so it has no repo to start a workspace in.`,
          "PROJECT_NOT_FOUND",
          {
            field: "project",
            hint: "Register the project first (`cuddy projects list` names registered projects).",
          },
        );
      }
      if (!isOpen(ticket.status)) {
        throw new CuddyError(`${ticket.slug} is ${ticket.status}: reopen it before starting an agent.`, "TICKET_CLOSED", { field: "slug" });
      }
      if (!startable(ticket.status)) {
        throw new CuddyError(`${ticket.slug} is ${ticket.status}: unblock it before starting an agent.`, "TICKET_BLOCKED", { field: "slug" });
      }
      const cleanMachine = input.machine?.trim() || null;
      const args: Record<string, unknown> = {
        ticket: ticket.slug,
        ...(input.harness ? { harness: input.harness } : {}),
        ...(cleanMachine ? { on: cleanMachine } : {}),
      };
      const started = (await this.callVerbAsHim("agent.start", args)) as unknown as Started;
      const facts = await this.readLiveFacts();
      const resolvedList = this.resolvedFrom(facts);
      const runKey = `run:${started.run.id}`;
      const found = resolvedList.find((r) => r.summary.key === runKey) ?? null;
      const backendId: TerminalBackendId = started.run.terminal_backend;
      const backend = this.backendFor(backendId);
      const canAttach = Boolean(backend?.can.attach && backend.attach);
      const ref: TerminalRef | null = started.run.terminal_id ? { machine: started.run.machine, id: started.run.terminal_id } : null;
      const terminalAddress = ref ? hcAddress(ref) : started.terminal || null;
      const latestRun = getRun(started.run.id) ?? started.run;
      const matchingTerminal = matchRun(
        facts.terminals.filter((t) => t.backend === backendId).map((t) => t.facts),
        { id: started.run.launch_id, ref },
      );
      const exitedImmediately = latestRun.ended_at !== null || matchingTerminal?.state === "finished";
      const latestTicket = getTicketById(started.run.ticket_id) ?? ticket;
      const lineage = sessionLineageFields(
        resolveTicketLineage(latestTicket.filed_by, this.makeRunTicketLookup(facts, [latestTicket]), this.lastLiveOrchestratorProjects),
      );

      let session: ChromeSessionSummary | undefined;
      let resolvedForBind: ResolvedBridgeSession | null = null;
      let sessions: ChromeSessionSummary[] = resolvedList.map((r) => r.summary);

      if (exitedImmediately) {
        // Terminal exited (or run ended) before `readLiveFacts()` completed: never
        // synthesize a fake live controllable session and never bind `tabId` to it.
        session = undefined;
        resolvedForBind = null;
      } else if (found) {
        if (found.ref === null && ref !== null) {
          // Listing lag: `sessionsOf` returned the run with `terminal: null` before `hc` listed it.
          // Enrich `found` with the launched terminal's address/ref so the UI can attach immediately.
          const enriched: ChromeSessionSummary = {
            ...found.summary,
            target: terminalAddress ?? found.summary.target,
            terminalAddress,
            hcAddress: backendId === "hc" ? terminalAddress : null,
            controllable: backendId === "hc" && canAttach,
            reachable: true,
            harnessStatus: "workspace",
            ...lineage,
          };
          session = enriched;
          resolvedForBind = { summary: enriched, ref, backend: backendId };
          sessions = resolvedList.map((r) => (r.summary.key === runKey ? enriched : r.summary));
        } else {
          session = found.summary;
          resolvedForBind = found;
        }
      } else {
        const synthesized: ChromeSessionSummary = {
          key: runKey,
          target: terminalAddress ?? String(started.run.id),
          backend: backendId,
          kind: "agent",
          isHome: started.run.machine === null,
          terminalAddress,
          hcAddress: backendId === "hc" ? terminalAddress : null,
          name: started.name,
          where: `${started.ticket.project} / ${started.ticket.title}`,
          role: null,
          project: started.ticket.project,
          harness: started.harness,
          machine: started.machine,
          folder: started.workspace.dir,
          ticketSlug: started.ticket.slug,
          ticketTitle: started.ticket.title,
          status: "unknown",
          blockedKind: null,
          message: null,
          controllable: backendId === "hc" && canAttach && ref !== null,
          reachable: true,
          harnessStatus: "workspace",
          features: resolveHarnessFeatures(started.run.features_json, { isDraft: latestTicket.draft }),
          toolReadiness: inspectToolReadiness({ kind: "agent", harness: started.harness, run: started.run, folder: started.workspace.dir }),
          statusAt: null,
          statusMessage: null,
          turnCount: null,
          ...lineage,
        };
        session = synthesized;
        resolvedForBind = { summary: synthesized, ref, backend: backendId };
        sessions = [...sessions, synthesized];
      }

      this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
      this.broadcast({ type: "sea.updated", sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts), previewDomains: this.previewDomains });
      this.broadcastThreads(true, false);

      // Only bind tabId when explicitly requested AND the session is live; never hijack an unrelated browser tab or bind to an exited session.
      if (resolvedForBind && typeof input.tabId === "number" && Number.isInteger(input.tabId) && input.tabId >= 0) {
        const tab = this.tabs.get(input.tabId);
        const url = tab?.url ?? "";
        if (isWorkspaceTabUrl(url, this.previewDomains)) {
          await this.bindTab(input.tabId, resolvedForBind.summary.key, "user", {
            url,
            title: tab?.title ?? "",
            resolved: resolvedForBind,
          });
        }
      }

      logInfo("chrome", "ticket_started", {
        ticket: started.ticket.slug,
        runId: started.run.id,
        harness: started.harness,
        createdWorkspace: started.workspace.made,
        exitedImmediately,
        tabId: input.tabId ?? null,
      });
      return {
        ok: true,
        slug: started.ticket.slug,
        ...(session ? { session } : {}),
        runId: started.run.id,
        workspaceDir: started.workspace.dir,
        createdWorkspace: started.workspace.made,
      };
    } catch (err) {
      if (err instanceof CuddyError) {
        return { ok: false, slug, error: err.message, code: err.code };
      }
      return { ok: false, slug, error: err instanceof Error ? err.message : String(err), code: "START_FAILED" };
    }
  }

  /** Registered cuddy projects sorted alphabetically for the Canvas Side Panel. */
  listRegisteredProjects(): ChromeProjectSummary[] {
    try {
      const projects = listProjects();
      return Object.entries(projects)
        .map(([name, p]) => ({ name, path: p.repo }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  /** Look up one live ticket summary by slug from the ledger, or null if absent. */
  getTicketSummary(slug: string): ChromeTicketSummary | null {
    const clean = slug.trim();
    if (!clean) return null;
    try {
      const found = getTicketBySlug(clean);
      return found ? summarizeTicket(found, this.makeRunTicketLookup(undefined, [found]), this.lastLiveOrchestratorProjects) : null;
    } catch {
      return null;
    }
  }

  /**
   * Read live ticket summaries from `cuddy.db` for Chrome Canvas: up to ~100
   * most recent non-archived tickets of his backlog PLUS every ticket a task
   * (a thread is one) is on and every ticket a live run is on, so every
   * linked task and every live chat always has its live title & status, a
   * draft's (an adopted chat's) included.
   */
  listTicketSummaries(referenced?: readonly { ticketSlug: string | null }[]): ChromeTicketSummary[] {
    try {
      const collected = new Map<string, Ticket>();
      for (const t of listTickets()) {
        if (t.status === "archived") continue;
        if (collected.size >= MAX_TICKET_SUMMARIES) break;
        collected.set(t.slug, t);
      }
      for (const { ticketSlug } of referenced ?? this.listTaskSummaries()) {
        const ticket = ticketSlug && !collected.has(ticketSlug) ? getTicketBySlug(ticketSlug) : null;
        if (ticket) collected.set(ticket.slug, ticket);
      }
      for (const { ticket_id } of liveRuns()) {
        const ticket = getTicketById(ticket_id);
        if (ticket && !collected.has(ticket.slug)) collected.set(ticket.slug, ticket);
      }
      const tickets = [...collected.values()];
      const lookupRun = this.makeRunTicketLookup(undefined, tickets);
      const liveOrch = this.lastLiveOrchestratorProjects;
      return tickets.map((t) => summarizeTicket(t, lookupRun, liveOrch));
    } catch {
      return [];
    }
  }

  /** A page of tickets for the Sea tab's project view (chrome-tickets.ts); throws INVALID_TICKET_QUERY. Reads only. */
  listTicketPage(query: ChromeTicketQuery, liveOrchestratorProjects?: ReadonlySet<string> | null): ChromeTicketList {
    const selected = selectTicketPage(listTickets(query.project ? { project: query.project } : {}), query, this.now());
    const threadsOn = (ticketSlug: string) => this.threads.listThreads({ ticketSlug, status: "active", limit: Number.MAX_SAFE_INTEGER }).length;
    return formatTicketPage(selected, threadsOn, {
      lookupRun: this.makeRunTicketLookup(undefined, selected.page),
      liveOrchestratorProjects: liveOrchestratorProjects !== undefined ? liveOrchestratorProjects : this.lastLiveOrchestratorProjects,
    });
  }

  /**
   * Async variant of `listTicketPage` for the WebSocket `tickets.list` RPC:
   * filters and slices the page first, and only queries live `hc` orchestrator
   * liveness when at least one ticket on the returned page is orchestrator-filed
   * (zero `hc` spawns for pages without orchestrator proposals).
   */
  async listTicketPageLive(query: ChromeTicketQuery): Promise<ChromeTicketList> {
    const all = listTickets(query.project ? { project: query.project } : {});
    const selected = selectTicketPage(all, query, this.now());
    const needsOrch = selected.page.some((t) => t.filed_by !== undefined && isFiledByOrchestrator(t.filed_by));
    const liveOrch = needsOrch
      ? await this.readLiveOrchestratorProjects()
      : this.lastLiveOrchestratorProjects;
    const threadsOn = (ticketSlug: string) => this.threads.listThreads({ ticketSlug, status: "active", limit: Number.MAX_SAFE_INTEGER }).length;
    return formatTicketPage(selected, threadsOn, {
      lookupRun: this.makeRunTicketLookup(undefined, selected.page),
      liveOrchestratorProjects: liveOrch,
    });
  }

  /** One ticket whole for the Sea tab's ticket view, from the Ticket page's own reader; throws TICKET_NOT_FOUND. Reads only. */
  async getTicketDetail(slug: string): Promise<ChromeTicketDetail> {
    const store = this.threads.taskOptions();
    const ticket = getTicketBySlugOrThrow(slug.trim());
    const facts = await this.readLiveFacts();
    const liveOrchProjects = this.liveOrchestratorProjectsFromFacts(facts);
    this.lastLiveOrchestratorProjects = liveOrchProjects;
    const page = readTicketPage(facts, ticket);
    const lineage = resolveTicketLineage(ticket.filed_by, this.makeRunTicketLookup(facts, [ticket]), liveOrchProjects);
    return ticketDetailOf(page, {
      loop: readLoop(ticket.slug, store),
      tasks: this.listTaskSummaries({ ticketSlug: ticket.slug, includeDone: true }),
      annotations: listAnnotations({ ticketSlug: ticket.slug, state: "pending" }, store).map(summarizeAnnotation),
      lineage,
    });
  }

  /** Push fresh live ticket statuses & titles to connected Chrome extensions after a ledger mutation. */
  notifyTicketsChanged(): void {
    if (this.stopped || this.clients.size === 0) return;
    this.broadcastThreads(false);
  }

  /** The session a key, target or terminal address names, in `live` when given (one read of the facts already made), else read now. */
  async resolveSession(keyOrTarget: string, live?: readonly ResolvedBridgeSession[]): Promise<ResolvedBridgeSession | null> {
    const all = live ?? (await this.listResolvedSessions());
    const parsed = parseTerminalAddress(keyOrTarget);
    return (
      all.find(
        (r) =>
          r.summary.key === keyOrTarget ||
          r.summary.target === keyOrTarget ||
          (r.summary.terminalAddress !== null && r.summary.terminalAddress === keyOrTarget) ||
          (r.summary.hcAddress !== null && r.summary.hcAddress === keyOrTarget) ||
          (parsed !== null &&
            r.backend === parsed.backend &&
            r.ref !== null &&
            r.ref.machine === parsed.ref.machine &&
            r.ref.id === parsed.ref.id),
      ) ?? null
    );
  }

  async attachClient(client: ChromeClientHandle): Promise<void> {
    if (this.stopped) {
      client.close(1001, "server stopping");
      return;
    }
    this.clients.set(client.id, client);
    this.ensureFeed();
    this.ensureThreadsWatcher();
    const [live, terminalBackend] = await Promise.all([
      this.readLiveFacts()
        .then((facts) => ({ sessions: this.resolvedFrom(facts).map((r) => r.summary), sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts) }))
        .catch((err) => {
          logWarn("chrome", "sessions_read_failed", toErrorPayload(err));
          this.lastLiveOrchestratorProjects = null;
          return { sessions: [] as ChromeSessionSummary[], sea: undefined, workspaces: [] as ChromeWorkspaceEntry[] };
        }),
      this.readTerminalBackendInfo().catch((err) => {
        logWarn("chrome", "backend_info_read_failed", toErrorPayload(err));
        return undefined;
      }),
    ]);
    const extInfo = this.readExtensionBuild();
    const welcomeBuild = {
      extensionBuildId: extInfo?.buildId ?? null,
      extensionVersion: extInfo?.versionName ?? null,
    };
    this.ensureExtensionBuildWatcher(welcomeBuild);
    const threads = this.threads.listThreads({ includeResolved: true });
    const tasks = this.listTaskSummaries();
    const tickets = this.listTicketSummaries(tasks);
    const loops = this.listLiveLoops();
    const annotations = this.listAnnotationSummaries();
    this.lastThreadsMark = this.readThreadsMark();
    if (this.lastBroadcastOrchProjects === undefined) {
      this.lastBroadcastOrchProjects = cloneOrchSet(this.lastLiveOrchestratorProjects);
    }
    client.push({
      type: "welcome",
      protocolVersion: CHROME_PROTOCOL_VERSION,
      serverVersion: pkg.version,
      extensionBuildId: extInfo?.buildId ?? null,
      extensionVersion: extInfo?.versionName ?? null,
      ...(terminalBackend ? { terminalBackend } : {}),
      sessions: live.sessions,
      ...(live.sea ? { sea: live.sea } : {}),
      projects: this.listRegisteredProjects(),
      bindings: this.listBindings(),
      threads,
      tickets,
      tasks,
      ...(loops ? { loops } : {}),
      annotations,
      workspaces: live.workspaces,
      previewDomains: this.previewDomains,
      telemetry: telemetrySettings(),
    });
    logInfo("chrome", "extension_connected", { clientId: client.id, extensionId: client.extensionId });
  }

  detachClient(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    logInfo("chrome", "extension_disconnected", { clientId, remaining: this.clients.size });
    if (this.clients.size === 0) {
      this.stopFeed?.();
      this.stopFeed = null;
      this.stopThreadsWatcher();
      this.stopExtensionBuildWatcher();
      this.lastBroadcastOrchProjects = undefined;
      this.tabs.clear();
      this.rejectAllPendingRpcs("Chrome extension disconnected.");
    }
  }

  /**
   * Register any authenticated `/chrome/*` WebSocket (`/chrome/ws` or
   * `/chrome/terminal/*`) so rotating `~/.cuddy/chrome-token` or changing
   * `~/.cuddy/chrome-origin` closes it immediately.
   */
  registerChromeSocket(handle: RevocableChromeSocket): () => void {
    if (this.stopped) {
      handle.revoke("server stopping");
      return () => {};
    }
    this.revocableSockets.set(handle.id, handle);
    this.ensureCredentialWatcher();
    return () => {
      this.revocableSockets.delete(handle.id);
      if (this.revocableSockets.size === 0) this.stopCredentialWatcher();
    };
  }

  /** Re-check every live Chrome socket against disk credentials and close any whose token or origin pin changed. */
  checkSocketCredentials(): void {
    if (this.revocableSockets.size === 0) return;
    try {
      const currentToken = readChromeToken();
      const currentPinned = readPinnedChromeOrigin();
      const currentStamp = readPinnedChromeOriginStamp();
      for (const sock of [...this.revocableSockets.values()]) {
        const tokenOk = currentToken !== null && tokensEqual(sock.expectedToken, currentToken);
        const originOk =
          !sock.requestOrigin ||
          (currentPinned !== null &&
            currentPinned.toLowerCase() === sock.requestOrigin.toLowerCase() &&
            (sock.originStamp === null || currentStamp === sock.originStamp));
        if (!tokenOk || !originOk) {
          this.revocableSockets.delete(sock.id);
          try {
            sock.revoke(!tokenOk ? "token rotated" : "origin not pinned");
          } catch (err) {
            logWarn("chrome", "socket_revoke_error", toErrorPayload(err));
          }
        }
      }
      if (this.revocableSockets.size === 0) this.stopCredentialWatcher();
    } catch (err) {
      logWarn("chrome", "credential_check_error", toErrorPayload(err));
    }
  }

  private ensureCredentialWatcher(): void {
    if (this.credWatcher || this.stopped) return;
    const dir = cuddyDir();
    if (!existsSync(dir)) return;
    try {
      this.credWatcher = watch(dir, (_event, filename) => {
        try {
          if (!filename || filename === "chrome-token" || filename === "chrome-origin") {
            this.checkSocketCredentials();
          }
        } catch (err) {
          logWarn("chrome", "credential_watch_error", toErrorPayload(err));
        }
      });
      this.credWatcher.on?.("error", (err) => {
        logWarn("chrome", "credential_watcher_error", toErrorPayload(err));
        this.stopCredentialWatcher();
      });
      this.credWatcher.unref?.();
    } catch {
      // Fall back to synchronous per-frame checks when fs.watch is unavailable.
      this.credWatcher = null;
    }
  }

  private stopCredentialWatcher(): void {
    if (!this.credWatcher) return;
    try {
      this.credWatcher.close();
    } catch {
      // Ignore close race.
    }
    this.credWatcher = null;
  }

  /**
   * Sync open tabs reported by the extension: local/LAN and preview-domain
   * tabs, plus public sites only while their `agentGrantOrigin` matches the
   * URL. Drops closed and ungranted tabs and prunes stale bindings. A
   * preview-domain tab is kept for its binding and annotations; agents read
   * and drive it only once granted, as any other site (agentTabAccess).
   */
  syncTabs(incoming: readonly ChromeTab[]): void {
    const nextIds = new Set<number>();
    let bindingsChanged = false;
    for (const tab of incoming) {
      if (!tab || typeof tab !== "object") continue;
      if (!Number.isInteger(tab.tabId) || typeof tab.url !== "string") continue;
      const grantOrigin = typeof tab.agentGrantOrigin === "string" ? tab.agentGrantOrigin : null;
      const access = agentTabAccess(tab.url, grantOrigin);
      if (!access && !isWorkspaceTabUrl(tab.url, this.previewDomains)) continue;
      nextIds.add(tab.tabId);
      this.tabs.set(tab.tabId, {
        tabId: tab.tabId,
        windowId: typeof tab.windowId === "number" && Number.isInteger(tab.windowId) ? tab.windowId : 0,
        url: tab.url,
        title: typeof tab.title === "string" ? tab.title : "",
        active: Boolean(tab.active),
        updatedAt: typeof tab.updatedAt === "number" && Number.isFinite(tab.updatedAt) ? tab.updatedAt : this.now(),
        ...(access === "granted" && grantOrigin ? { agentGrantOrigin: grantOrigin } : {}),
      });
      const existing = this.bindings.get(tab.tabId);
      if (existing && (existing.url !== tab.url || existing.title !== tab.title)) {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(existing.url).origin === new URL(tab.url).origin;
        } catch {
          sameOrigin = false;
        }
        if (sameOrigin) {
          this.bindings.set(tab.tabId, { ...existing, url: tab.url, title: tab.title });
        } else {
          // Navigating a tab to a different project/origin clears the previous project's binding.
          this.bindings.delete(tab.tabId);
        }
        bindingsChanged = true;
      }
    }
    for (const id of [...this.tabs.keys()]) {
      if (!nextIds.has(id)) this.tabs.delete(id);
    }
    for (const id of [...this.bindings.keys()]) {
      if (!nextIds.has(id)) {
        this.bindings.delete(id);
        bindingsChanged = true;
      }
    }
    if (bindingsChanged) this.broadcastBindings();
  }

  /**
   * Silently bind `tabId` to `sessionKey`. Never fires an unsolicited prompt
   * into the agent; context flows when the user sends feedback or when the
   * agent calls a `cuddy mcp` browser tool.
   */
  async bindTab(
    tabId: number,
    sessionKey: string,
    boundBy: "user" | "agent",
    meta?: { url?: string; title?: string; resolved?: ResolvedBridgeSession },
  ): Promise<ChromeBinding> {
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new CuddyError("tab_id must be a non-negative integer.", "USAGE");
    }
    const tab = this.tabs.get(tabId);
    const url = meta?.url ?? tab?.url ?? "";
    const title = meta?.title ?? tab?.title ?? "";
    if (!isWorkspaceTabUrl(url, this.previewDomains)) {
      throw new CuddyError(
        url
          ? `Refusing to bind non-local URL (${url}): cuddy Chrome bridge works on localhost, the private LAN, and config.yaml's preview_domains only.`
          : `Chrome tab #${tabId} isn't an open localhost, private-LAN or preview-domain tab.`,
        "NON_LOCALHOST",
      );
    }
    const resolved = meta?.resolved ?? (await this.resolveSession(sessionKey));
    if (!resolved) {
      throw new CuddyError(`No live session matches "${sessionKey}".`, "SESSION_NOT_FOUND");
    }
    const existing = this.bindings.get(tabId);
    if (boundBy === "agent" && existing && existing.boundBy === "user") {
      if (existing.sessionKey !== resolved.summary.key) {
        throw new CuddyError(
          `Tab #${tabId} is already bound by the user to ${existing.sessionKey}; unbind it in the Side Panel first.`,
          "TAB_BOUND_BY_USER",
        );
      }
      // Same session already user-bound: preserve `boundBy: "user"` so a second agent call can't downgrade and take over.
      return existing;
    }
    const binding: ChromeBinding = {
      tabId,
      sessionKey: resolved.summary.key,
      boundBy,
      boundAt: this.now(),
      url,
      title,
    };
    this.bindings.set(tabId, binding);
    this.broadcastBindings();
    if (boundBy === "agent" && this.isConnected()) {
      const label = resolved.summary.ticketSlug
        ? `${resolved.summary.harness} · ${resolved.summary.ticketSlug}`
        : `${resolved.summary.harness} · ${resolved.summary.target}`;
      // Best-effort badge flash on the tab so the user sees which agent attached.
      void this.requestExtension("tab.highlight", { tabId, label, sessionKey: resolved.summary.key }).catch(() => {});
    }
    return binding;
  }

  unbindTab(tabId: number): boolean {
    const removed = this.bindings.delete(tabId);
    if (removed) this.broadcastBindings();
    return removed;
  }

  listTabs(): ChromeTab[] {
    return [...this.tabs.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.tabId - b.tabId);
  }

  listBindings(): ChromeBinding[] {
    return [...this.bindings.values()].sort((a, b) => b.boundAt - a.boundAt);
  }

  async readSessionScreen(sessionKey: string, lines = 120): Promise<{ text: string; complete: boolean }> {
    const resolved = await this.resolveSession(sessionKey);
    if (!resolved) throw new CuddyError(`No live session matches "${sessionKey}".`, "SESSION_NOT_FOUND");
    const backend = this.backendFor(resolved.backend);
    const canRead =
      resolved.ref !== null &&
      backend !== undefined &&
      (resolved.summary.controllable || (resolved.backend === "tmux" && resolved.summary.reachable));
    if (!canRead || !resolved.ref || !backend) {
      throw new CuddyError("This session has no reachable live terminal to read.", "NOT_CONTROLLABLE");
    }
    const clamped = Math.max(10, Math.min(2_000, Math.floor(lines)));
    return backend.read(resolved.ref, { lines: clamped });
  }

  /**
   * Start (or reuse) a project's live orchestrator, refresh
   * live sessions across connected extensions, and bind `tabId` (when given on
   * an allowed local/LAN URL) as `boundBy: "user"` so the Side Panel can
   * attach immediately.
   */
  async startProjectOrchestrator(input: {
    project: string;
    tabId?: number;
    url?: string;
    title?: string;
  }): Promise<{ created: boolean; session: ChromeSessionSummary }> {
    const started = await startOrchestrator({
      project: input.project,
      backends: this.backends,
    });
    const facts = await this.readLiveFacts();
    const resolvedList = this.resolvedFrom(facts);
    const sessions = resolvedList.map((r) => r.summary);
    this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
    this.broadcast({ type: "sea.updated", sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts), previewDomains: this.previewDomains });
    if (!orchSetsEqual(this.lastBroadcastOrchProjects, this.lastLiveOrchestratorProjects)) {
      this.broadcastThreads(true, false);
    } else {
      this.onThreadsChanged?.();
    }

    const matched =
      resolvedList.find(
        (r) =>
          r.summary.hcAddress === started.terminal ||
          r.summary.key === `hc:${started.terminal}` ||
          (r.summary.role === "orchestrator" && r.summary.project === started.project),
      )?.summary ?? null;
    if (!matched) {
      throw new CuddyError(
        `Started ${started.name} (${started.terminal}), but it is not yet visible in Herdr's live sessions.`,
        "SESSION_NOT_FOUND",
      );
    }

    if (typeof input.tabId === "number" && Number.isInteger(input.tabId) && input.tabId >= 0) {
      const tab = this.tabs.get(input.tabId);
      const url = input.url ?? tab?.url ?? "";
      if (isWorkspaceTabUrl(url, this.previewDomains)) {
        await this.bindTab(input.tabId, matched.key, "user", {
          url,
          title: input.title ?? tab?.title ?? "",
        });
      }
    }

    logInfo("chrome", "orchestrator_started", {
      project: started.project,
      terminal: started.terminal,
      created: started.created,
      tabId: input.tabId ?? null,
    });
    return { created: started.created, session: matched };
  }

  /**
   * Launch a fresh plain shell or coding agent on Home (`machine: null`) or a
   * connected remote machine via the backend he chose (config.yaml
   * terminal_backend), refresh live sessions, and optionally bind the active
   * local/LAN tab. One the Side Panel can't attach to (tmux) is refused,
   * saying so, rather than started where the panel can't show it.
   */
  async launchTerminal(input: {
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
  }): Promise<{ session: ChromeSessionSummary; warning?: string }> {
    const primary = this.chosenBackend();
    if (!primary.can.attach || !primary.attach) {
      throw new CuddyError(`${primary.label} does not support interactive live terminal launch: the Side Panel can't attach to its terminals.`, "UNSUPPORTED", {
        hint: "Choose Herdr (hc) as the terminal backend in Settings to launch terminals from the Side Panel.",
      });
    }
    const cleanMachine = input.machine?.trim() ? validateMachineName(input.machine) : null;
    if (cleanMachine !== null && !primary.can.machines) {
      throw new CuddyError(`${primary.label} does not support launching terminals on remote machines.`, "TERMINAL_NO_MACHINES");
    }
    const cleanCwd = input.cwd?.trim() || undefined;
    const cleanName = input.name?.trim() ? sanitizeTerminalName(input.name) : undefined;

    // Preflight workspace ownership before spawning when harness tracking is requested so we never orphan a terminal.
    if (input.mode === "agent" && input.enableHarness === true && cleanMachine === null && cleanCwd) {
      const ws = workspaceHolding(cleanCwd);
      const holder = ws ? liveRunOfWorkspace(ws.uid) : null;
      if (ws && holder) {
        const slug = getTicketById(holder.ticket_id)?.slug ?? "a ticket";
        throw new CuddyError(
          `${cleanCwd} is in ${ws.dir}, the workspace of run #${holder.id} on ${slug}, which is live.`,
          "RUN_CLAIMED",
          { hint: "A workspace has one live run: stop that one first, or open its chat." },
        );
      }
    }

    let ref: TerminalRef;
    let launchedHarness: HarnessId | undefined;
    if (input.mode === "shell") {
      const whereLabel = cleanMachine
        ? `${cleanMachine} / ${cleanName ?? "Shell"}`
        : `Shells / ${cleanName ?? "Shell"}`;
      if (primary.runShell) {
        ref = await primary.runShell({
          machine: cleanMachine,
          cwd: cleanCwd ?? (cleanMachine === null ? homedir() : undefined),
          name: cleanName,
          labels: { where: whereLabel },
        });
      } else if (cleanMachine === null) {
        const shellBin = process.env.SHELL?.trim() || "/bin/sh";
        ref = await primary.run({
          machine: null,
          argv: [shellBin, "-l"],
          cwd: cleanCwd ?? homedir(),
          labels: { where: whereLabel },
          name: cleanName,
        });
      } else {
        throw new CuddyError(`${primary.label} cannot launch a plain shell on ${cleanMachine}.`, "UNSUPPORTED");
      }
    } else {
      const harnessId: HarnessId = input.harness && HARNESSES.includes(input.harness) ? input.harness : DEFAULT_HARNESS;
      launchedHarness = harnessId;
      const harness = HARNESS[harnessId];
      const whereLabel = cleanMachine
        ? `${cleanMachine} / ${cleanName ?? harnessId}`
        : `Sessions / ${cleanName ?? harnessId}`;
      // Here, it has the cuddy tools: wired on its own command line in a workspace, given for this process alone in any
      // other folder (home when none is named, where it runs then). On another machine, the bare binary.
      const { launch, wiring } = await runlessLaunch(harness, cleanMachine === null ? (cleanCwd ?? homedir()) : null);
      for (const skipped of wiring?.skipped ?? []) logWarn("chrome", "terminal_launch_wiring_skipped", { harness: harnessId, skipped });
      ref = await primary.run({
        machine: cleanMachine,
        argv: launch.argv,
        env: launch.env,
        unset: launch.unset,
        cwd: cleanCwd ?? (cleanMachine === null ? homedir() : ""),
        labels: { where: whereLabel },
        name: cleanName,
      });
    }

    const rawTitle = input.name?.trim() || undefined;
    const addr = hcAddress(ref);
    const terminalKey = `${primary.id}:${addr}`;
    let matched = await this.refreshAndLocateTerminal(primary, ref);
    let warning: string | undefined;
    if (input.mode === "agent" && input.enableHarness === true) {
      try {
        const adopted = await this.adoptDraftSession({
          sessionKey: terminalKey,
          harness: launchedHarness,
          ...(rawTitle ? { title: rawTitle } : {}),
          ...(input.features ? { features: input.features } : {}),
        });
        const runKey = `run:${adopted.runId}`;
        const resolvedAfter = await this.listResolvedSessions();
        const foundAfter = resolvedAfter.find((r) => r.summary.key === runKey)?.summary ?? null;
        const adoptedRun = getRun(adopted.runId);
        // Synthesize the adopted summary when backend listing lags so bindTab and the reply always use `run:<id>`.
        const adoptedSummary: ChromeSessionSummary = foundAfter ?? {
          ...matched,
          key: runKey,
          kind: "agent",
          harness: launchedHarness ?? matched.harness,
          ticketSlug: adopted.ticket.slug,
          ticketTitle: adopted.ticket.title,
          project: adopted.ticket.project,
          harnessStatus: harnessStatusOf(adoptedRun),
          features: adopted.features,
          toolReadiness:
            matched.toolReadiness === "shell"
              ? inspectToolReadiness({ kind: "agent", harness: launchedHarness, run: adoptedRun, folder: matched.folder })
              : matched.toolReadiness,
        };
        matched = adoptedSummary;
        const sessionsAfter = foundAfter
          ? resolvedAfter.map((r) => r.summary)
          : [...resolvedAfter.filter((r) => r.summary.key !== terminalKey).map((r) => r.summary), adoptedSummary];
        this.broadcast({ type: "sessions.updated", sessions: sessionsAfter, projects: this.listRegisteredProjects() });
      } catch (err) {
        warning = err instanceof Error ? err.message : String(err);
        logWarn("chrome", "terminal_launch_adopt_failed", { terminal: addr, ...toErrorPayload(err) });
      }
    }
    if (typeof input.tabId === "number" && Number.isInteger(input.tabId) && input.tabId >= 0) {
      const tab = this.tabs.get(input.tabId);
      const url = input.url ?? tab?.url ?? "";
      if (isWorkspaceTabUrl(url, this.previewDomains)) {
        await this.bindTab(input.tabId, matched.key, "user", {
          url,
          title: input.title ?? tab?.title ?? "",
          resolved: { summary: matched, ref, backend: primary.id },
        });
      }
    }

    logInfo("chrome", "terminal_launched", {
      machine: cleanMachine ?? "home",
      mode: input.mode,
      harness: input.mode === "agent" ? (input.harness ?? DEFAULT_HARNESS) : "shell",
      enableHarness: input.mode === "agent" && input.enableHarness === true,
      terminal: addr,
      ...(warning ? { warning } : {}),
    });
    return { session: matched, ...(warning ? { warning } : {}) };
  }

  private async refreshAndLocateTerminal(backend: Terminal, ref: TerminalRef): Promise<ChromeSessionSummary> {
    const addr = hcAddress(ref);
    const resolvedList = await this.listResolvedSessions();
    let matched =
      resolvedList.find(
        (r) =>
          r.summary.terminalAddress === addr ||
          r.summary.hcAddress === addr ||
          r.summary.key === `${backend.id}:${addr}`,
      )?.summary ?? null;

    if (!matched) {
      const liveFacts = await backend.get(ref).catch(() => null);
      if (liveFacts) {
        matched = summarizePlainShell(liveFacts, backend.id, ref.machine ?? "home", backend);
      }
    }
    if (!matched) {
      throw new CuddyError(
        `Launched terminal ${addr}, but it is not yet visible in ${backend.label}'s live sessions.`,
        "SESSION_NOT_FOUND",
      );
    }

    const sessions = resolvedList.some((r) => r.summary.key === matched!.key)
      ? resolvedList.map((r) => r.summary)
      : [...resolvedList.map((r) => r.summary), matched];
    this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
    return matched;
  }

  private async refreshAndBroadcastBackend(): Promise<ChromeTerminalBackendInfo | undefined> {
    try {
      const terminalBackend = await this.readTerminalBackendInfo();
      this.broadcast({ type: "backend.updated", terminalBackend });
      return terminalBackend;
    } catch (err) {
      logWarn("chrome", "backend_broadcast_failed", toErrorPayload(err));
      return undefined;
    }
  }

  // ── Capability-driven Host & Daemon controls ──────────────────

  async runDaemonAction(action: "start" | "restart"): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.daemonControl || !primary.hostControl?.daemonAction) {
      return { action: "daemon", ok: false, error: `${primary.label} does not support daemon control.` };
    }
    const res = await primary.hostControl.daemonAction(action);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    this.scheduleSessionBroadcast();
    logInfo("chrome", "daemon_action", { action, ok: res.ok, detail: res.detail ?? null, error: res.error ?? null });
    return {
      action: "daemon",
      ok: res.ok,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runAddMachine(input: { target: string; name?: string; interactive?: boolean }): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl) {
      return { action: "machine.add", ok: false, error: `${primary.label} does not support managing remote hosts.` };
    }
    if (input.interactive) {
      if (!primary.hostControl.launchInteractiveHostCommand) {
        return { action: "machine.add", ok: false, error: `${primary.label} does not support interactive host authentication.` };
      }
      try {
        const ref = await primary.hostControl.launchInteractiveHostCommand({
          kind: "add",
          targetOrName: input.target,
          name: input.name,
        });
        const authSession = await this.refreshAndLocateTerminal(primary, ref);
        const terminalBackend = await this.refreshAndBroadcastBackend();
        return {
          action: "machine.add",
          ok: true,
          detail: `Opened interactive terminal to add ${input.name?.trim() || input.target.trim()}.`,
          authSessionKey: authSession.key,
          authSession,
          ...(terminalBackend ? { terminalBackend } : {}),
        };
      } catch (err) {
        return {
          action: "machine.add",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (!primary.hostControl.addMachine) {
      return { action: "machine.add", ok: false, error: `${primary.label} does not support adding hosts.` };
    }
    const res = await primary.hostControl.addMachine({ target: input.target, name: input.name });
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.add",
      ok: res.ok,
      ...(res.ok ? { detail: `Added host ${res.machine?.name ?? input.name ?? input.target}.` } : {}),
      ...(res.needsInteractiveAuth ? { needsInteractiveAuth: true } : {}),
      ...(res.hint ? { hint: res.hint } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runLoginMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.launchInteractiveHostCommand) {
      return { action: "machine.login", ok: false, error: `${primary.label} does not support interactive host login.` };
    }
    try {
      const ref = await primary.hostControl.launchInteractiveHostCommand({ kind: "login", targetOrName: name });
      const authSession = await this.refreshAndLocateTerminal(primary, ref);
      const terminalBackend = await this.refreshAndBroadcastBackend();
      return {
        action: "machine.login",
        ok: true,
        detail: `Opened interactive SSH login terminal for ${name.trim()}.`,
        authSessionKey: authSession.key,
        authSession,
        ...(terminalBackend ? { terminalBackend } : {}),
      };
    } catch (err) {
      return { action: "machine.login", ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async runUpdateMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.updateMachine) {
      return { action: "machine.update", ok: false, error: `${primary.label} does not support updating remote hosts.` };
    }
    const res = await primary.hostControl.updateMachine(name);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    return {
      action: "machine.update",
      ok: res.ok,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runRenameMachine(name: string, nextName: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.renameMachine) {
      return { action: "machine.rename", ok: false, error: `${primary.label} does not support renaming remote hosts.` };
    }
    const res = await primary.hostControl.renameMachine(name, nextName);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.rename",
      ok: res.ok,
      ...(res.ok ? { detail: `Renamed ${name.trim()} → ${nextName.trim()}.` } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runRemoveMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.removeMachine) {
      return { action: "machine.remove", ok: false, error: `${primary.label} does not support removing remote hosts.` };
    }
    const res = await primary.hostControl.removeMachine(name);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.remove",
      ok: res.ok,
      ...(res.ok ? { detail: `Removed host ${name.trim()}.` } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  /**
   * The sole synchronous user-triggered send() call site
   * for Chrome Canvas, shared strictly by explicit user Sends: Side Panel
   * `feedback.send`, `thread.reply`, `task.unblock_reply`, `session.brief`,
   * a queued one's Send now, and the right-click `selection.send`.
   */
  private async sendPromptToSession(resolved: ControllableSession, prompt: string, opts?: { force?: boolean }): Promise<"sent" | "blocked" | "gone"> {
    const backend = this.backendFor(resolved.backend);
    if (!backend) return "gone";
    return backend.send(resolved.ref, prompt, opts);
  }

  /**
   * Whether a blocked session is safe to receive his explicit Send without
   * accidentally confirming a modal dialog:
   * - Ordinary Send (`force = false`): only positively identified conversational
   *   questions (`isModalBlockedPrompt === false`).
   * - Explicit "Send anyway" click (`force = true`): still reads the live screen
   *   and refuses any visible modal menu, `[y/N]`, confirmation dialog, auth
   *   prompt, or unreadable screen (`hasVisibleModalDialog === true`) so a queued
   *   comment can never silently approve a dialog.
   */
  private async canSendWhileBlocked(resolved: ControllableSession, opts?: { force?: boolean }): Promise<boolean> {
    const { blockedKind, harness, message } = resolved.summary;
    const force = opts?.force === true;
    if (blockedKind === "auth") return false;
    if (!force && blockedKind !== "question") return false;
    const backend = this.backendFor(resolved.backend);
    if (!backend) return false;
    let screenText = "";
    try {
      screenText = (await backend.read(resolved.ref, { lines: 60 })).text;
    } catch {
      return false;
    }
    if (!screenText.trim()) return false;
    const input = { harness, blockedKind, message, screenText };
    return force ? !hasVisibleModalDialog(input) : !isModalBlockedPrompt(input);
  }

  /**
   * Send `prompt` on his explicit Send click: normal send when not blocked;
   * when the backend cannot report status (e.g. tmux), reads the live pane first
   * and fails closed ("blocked") on unreadable screens or visible modal/confirm
   * dialogs; when hc reports blocked, checks the live screen via `canSendWhileBlocked`
   * before passing `--force` so a comment never silently approves a visible modal.
   */
  private async sendPromptForUser(resolved: ControllableSession, prompt: string, force = false): Promise<"sent" | "blocked" | "gone"> {
    const backend = this.backendFor(resolved.backend);
    if (!backend) return "gone";
    if (!backend.can.status) {
      let screenText: string | null = null;
      try {
        const read = await backend.read(resolved.ref, { lines: 60 });
        screenText = typeof read?.text === "string" ? read.text : null;
      } catch {
        return "blocked";
      }
      if (
        screenText === null ||
        hasVisibleModalDialog({
          harness: resolved.summary.harness,
          blockedKind: null,
          message: null,
          screenText,
        })
      ) {
        return "blocked";
      }
      return this.sendPromptToSession(resolved, prompt);
    }
    if (resolved.summary.status !== "blocked") {
      const outcome = await this.sendPromptToSession(resolved, prompt);
      if (outcome !== "blocked" || !force) return outcome;
      return (await this.canSendWhileBlocked(resolved, { force: true })) ? this.sendPromptToSession(resolved, prompt, { force: true }) : "blocked";
    }
    if (!(await this.canSendWhileBlocked(resolved, { force }))) return "blocked";
    return this.sendPromptToSession(resolved, prompt, { force: true });
  }

  /**
   * The agent session a user's explicit Send is for, or why there is none: it
   * must still run, sit on a reachable terminal, and be an AI agent
   * (`shellRefusal` says what a plain shell refuses). It may be waiting on a
   * prompt: what he sends then is saved and queued, not sent.
   */
  private async resolvableAgentSession(
    sessionKey: string,
    shellRefusal: string,
    live?: readonly ResolvedBridgeSession[],
  ): Promise<{ ok: true; resolved: ControllableSession } | { ok: false; status: "gone" | "error"; message: string }> {
    const resolved = await this.resolveSession(sessionKey, live);
    if (!resolved) return { ok: false, status: "gone", message: `Session "${sessionKey}" is no longer running.` };
    const canSend =
      resolved.ref !== null &&
      (resolved.summary.controllable || (resolved.backend === "tmux" && resolved.summary.reachable && Boolean(this.backendFor("tmux"))));
    if (!canSend || !resolved.ref) {
      return { ok: false, status: "error", message: "This session cannot receive prompts (requires a reachable Herdr Core or tmux terminal)." };
    }
    if (resolved.summary.kind === "shell") return { ok: false, status: "error", message: shellRefusal };
    return { ok: true, resolved: { ...resolved, ref: resolved.ref } };
  }

  /**
   * Send `prompt` for his explicit Send, unless the session waits on a modal
   * prompt: then each of `threadIds` keeps it, queued, for his Send once the
   * prompt is answered.
   */
  private async sendOrQueue(resolved: ControllableSession, prompt: string, threadIds: readonly string[], briefPath: string | null, now: number): Promise<"sent" | "queued" | "gone"> {
    const outcome = await this.sendPromptForUser(resolved, prompt);
    if (outcome !== "blocked") return outcome;
    for (const id of threadIds) this.threads.markThreadQueued(id, { prompt, briefPath, now });
    return "queued";
  }

  /**
   * The ticket what he sends from `pageUrl` is filed under: the one he named, else the ticket of the live
   * workspace the page is on (where a pin waits as its pending annotation),
   * else the receiving session's.
   */
  private ticketForPage(named: string | null | undefined, pageUrl: string, facts: Facts, resolved: ResolvedBridgeSession): string | null {
    return named?.trim() || this.workspaceForPage(pageUrl, facts)?.ticketSlug || resolved.summary.ticketSlug || null;
  }

  /** The live workspace `pageUrl` is on, by its port or host; null for any other page. */
  private workspaceForPage(pageUrl: string, facts: Facts): ChromeWorkspaceEntry | null {
    return matchWorkspaceForUrl(pageUrl, this.workspacesFrom(facts), { previewDomains: this.previewDomains, localHosts: thisMachineHosts() });
  }

  /**
   * Persist visual triage artifacts (when pins or screenshots are present)
   * and dispatch a concise prompt immediately via `hc.send()` on explicit user
   * Send click (never forces past `blocked`; working harnesses natively
   * queue incoming prompts).
   */
  async dispatchFeedback(batch: FeedbackBatch): Promise<FeedbackDispatchResult> {
    // A retry after a lost `feedback.result` (timeout, reconnect, double click)
    // carries the same `batch.id`: answer it from the first dispatch so it never
    // files a second thread, feedback folder, or prompt.
    const now = this.now();
    for (const [id, rec] of this.feedbackDispatches) {
      if (rec.sentAt !== null && now - rec.sentAt >= FEEDBACK_DEDUP_TTL_MS) this.feedbackDispatches.delete(id);
    }
    const known = this.feedbackDispatches.get(batch.id);
    if (known) return known.result;

    const record: FeedbackDispatchRecord = { result: this.fileFeedback(batch), sentAt: null };
    this.feedbackDispatches.set(batch.id, record);
    while (this.feedbackDispatches.size > FEEDBACK_DEDUP_MAX) {
      const oldest = this.feedbackDispatches.keys().next().value as string;
      this.feedbackDispatches.delete(oldest);
    }
    const forget = () => {
      if (this.feedbackDispatches.get(batch.id) === record) this.feedbackDispatches.delete(batch.id);
    };
    try {
      const result = await record.result;
      // A queued batch is filed as surely as a sent one: a retry must not file it twice.
      if (result.status === "sent" || result.status === "queued") record.sentAt = this.now();
      else forget();
      return result;
    } catch (err) {
      forget();
      throw err;
    }
  }

  /**
   * His Send from any http(s) page: he may annotate any (the extension only
   * sends on his click), while binding a tab and every agent tool stay on
   * workspace tabs and the sites he opened to agents. Every pin, wherever he
   * drops it, waits as a pending annotation for the agent he sent it to:
   * that agent decides which task it belongs to (fileAnnotations).
   */
  private async fileFeedback(batch: FeedbackBatch): Promise<FeedbackDispatchResult> {
    if (!batch.url || !webPageUrl(batch.url)) {
      return { status: "error", briefPath: null, message: "Feedback requires an http(s) page URL." };
    }
    for (const pin of batch.pins) {
      if (!webPageUrl(pin.url)) {
        return { status: "error", briefPath: null, message: `Pin #${pin.index} references an invalid page URL.` };
      }
    }
    const hasContent = batch.message.trim().length > 0 || batch.pins.length > 0 || Boolean(batch.viewportPngBase64);
    if (!hasContent) {
      return { status: "error", briefPath: null, message: "Add a note or pin at least one element before sending." };
    }

    // Pins become pending annotations, which can wait for a blocked session; a note with no pin (a screenshot alone too) has nowhere to wait.
    const filesAnnotations = batch.pins.length > 0;
    const shellRefusal = "Plain shell terminals don't accept Canvas comments — select an AI agent session, or type directly in the Terminal tab.";
    const facts = await this.readLiveFacts();
    const live = this.resolvedFrom(facts);
    const target = await this.resolvableAgentSession(batch.sessionKey, shellRefusal, live);
    if (!target.ok) return { status: target.status, briefPath: null, message: target.message };
    const { resolved } = target;
    if (filesAnnotations && resolved.summary.features?.tasks === false) {
      return { status: "error", briefPath: null, message: TASKS_OFF_FOR_SESSION_MESSAGE };
    }
    const allowBlockedSend = !filesAnnotations && resolved.summary.status === "blocked" ? await this.canSendWhileBlocked(resolved) : false;
    if (!filesAnnotations && resolved.summary.status === "blocked" && !allowBlockedSend) {
      return { status: "blocked", briefPath: null, message: resolved.summary.message ?? "Session is waiting for approval or input in Herdr." };
    }
    // The brief and prompt name the ticket its pins are filed under, when there is one, so the agent knows where they
    // belong. They name the tab for `browser_snapshot` only when agents may read it: annotating a site never opens it to them.
    const agentsMayRead = batch.tabId !== null && agentTabAccess(batch.url, this.tabs.get(batch.tabId)?.agentGrantOrigin) !== null;
    const filed: FeedbackBatch = {
      ...batch,
      tabId: agentsMayRead ? batch.tabId : null,
      ticketSlug: this.ticketForPage(batch.ticketSlug, batch.url, facts, resolved),
    };
    if (filesAnnotations) return this.fileAnnotations(filed, resolved);

    const ts = this.now();
    let briefPath: string | null = null;
    if (batch.viewportPngBase64) {
      try {
        briefPath = writeFeedbackArtifacts(filed, ts, undefined, this.threads.activeAttachmentDirs()).briefPath;
      } catch (err) {
        return { status: "error", briefPath: null, message: err instanceof Error ? err.message : String(err) };
      }
    }

    const outcome = allowBlockedSend
      ? await this.sendPromptToSession(resolved, formatAgentPrompt(filed, briefPath), { force: true })
      : await this.sendPromptForUser(resolved, formatAgentPrompt(filed, briefPath));
    if (outcome === "gone") return { status: "gone", briefPath, message: "Session terminal is gone." };
    if (outcome === "blocked") {
      return { status: "blocked", briefPath, message: resolved.summary.message ?? "Session is waiting for approval or input in Herdr." };
    }
    logInfo("chrome", "feedback_sent", { session: resolved.summary.key, pins: 0, briefPath });
    return { status: "sent", briefPath, threadIds: [] };
  }

  /**
   * His pins, on any page: each a pending
   * annotation for the agent he sent it to, under the page's ticket when it
   * has one and on no ticket otherwise, never a task on drop; the agent
   * decides which task each belongs to. The brief and screenshots are
   * written first, naming the ids drawn for the annotations; the rows
   * follow in one transaction, or the capture
   * is removed, so no brief is left that no annotation names. Then his Send
   * types the one prompt. When it can't go (the session waits on a
   * prompt, its terminal is gone, or the send throws), the annotations keep
   * it, queued, for his Send now, and the result says why: nothing he dropped
   * is lost, and he can triage it himself meanwhile.
   */
  private async fileAnnotations(batch: FeedbackBatch, resolved: ControllableSession): Promise<FeedbackDispatchResult> {
    const store = this.threads.taskOptions();
    const ts = this.now();
    const ids = new Map(batch.pins.map((pin) => [pin.id, newAnnotationId(store.db)]));
    let written: ReturnType<typeof writeFeedbackArtifacts>;
    try {
      written = writeFeedbackArtifacts(batch, ts, { as: "annotation", ids }, this.threads.activeAttachmentDirs());
    } catch (err) {
      return { status: "error", briefPath: null, message: err instanceof Error ? err.message : String(err) };
    }
    let annotationIds: string[];
    try {
      annotationIds = createAnnotations(
        batch.pins.map((pin) => {
          const { kind, pageUrl, pageKey, pageTitle, selector, targetText, anchor, comment } = pinRecord(pin, batch.message);
          return {
            id: ids.get(pin.id)!,
            ticketSlug: batch.ticketSlug,
            kind,
            sessionId: resolved.summary.key,
            pageUrl,
            pageKey,
            pageTitle,
            selector,
            targetText,
            anchor,
            comment,
            attachments: captureAttachments(written.pinCropPaths.get(pin.id) ?? null, written.viewportPath),
            briefPath: written.briefPath,
          };
        }),
        store,
      ).map((a) => a.id);
    } catch (err) {
      rmSync(written.dir, { recursive: true, force: true });
      return { status: "error", briefPath: null, message: err instanceof Error ? err.message : String(err) };
    }

    const prompt = formatAnnotationPrompt(batch, written.briefPath, annotationIds);
    let failure: string | null = null;
    try {
      const outcome = await this.sendPromptForUser(resolved, prompt);
      if (outcome === "blocked") failure = QUEUED_MESSAGE;
      else if (outcome === "gone") failure = "Saved for triage, not sent: the session's terminal is gone. Send it from the Tasks tab once its agent is back, or triage it yourself.";
    } catch (err) {
      failure = `Saved for triage, not sent: ${err instanceof Error ? err.message : String(err)}. Send it from the Tasks tab, or triage it yourself.`;
    }
    if (failure !== null) markAnnotationQueued(annotationIds, prompt, store);
    this.broadcastThreads();
    logInfo("chrome", failure === null ? "annotations_sent" : "annotations_queued", {
      session: resolved.summary.key,
      ticketSlug: batch.ticketSlug,
      annotationIds,
      briefPath: written.briefPath,
    });
    return {
      status: failure === null ? "sent" : "queued",
      briefPath: written.briefPath,
      annotationIds,
      ...(failure !== null ? { message: failure } : {}),
    };
  }

  /**
   * Text the user selected on any http(s) page and sent with Chrome's
   * right-click "Send selection to cuddy": a global `note` thread (no page URL,
   * so it pins nowhere and replies stay allowed), a brief that frames the text
   * as untrusted, and one prompt through the single `hc.send()` helper.
   * Chrome hands over only the selected text and page URL on that explicit
   * click: nothing reads or drives the page, which keeps every page tool local.
   */
  async dispatchSelection(selection: SelectionSend): Promise<FeedbackDispatchResult> {
    const pageUrl = webPageUrl(selection.pageUrl);
    if (!pageUrl) {
      return { status: "error", briefPath: null, message: "Selections can only be sent from http:// or https:// pages." };
    }
    const sel = clampSelection(selection.text);
    if (!sel) return { status: "error", briefPath: null, message: "Select some text before sending it to cuddy." };

    const facts = await this.readLiveFacts();
    const target = await this.resolvableAgentSession(
      selection.sessionKey,
      "Plain shell terminals don't accept selections — select an AI agent session in the Side Panel.",
      this.resolvedFrom(facts),
    );
    if (!target.ok) return { status: target.status, briefPath: null, message: target.message };
    const { resolved } = target;
    if (resolved.summary.features?.tasks === false) {
      return { status: "error", briefPath: null, message: TASKS_OFF_FOR_SESSION_MESSAGE };
    }

    const source = { pageUrl, pageTitle: selection.pageTitle };
    const ts = this.now();
    const thread = this.threads.createThread({
      body: formatSelectionThreadBody(source, sel),
      pageUrl: "",
      pageTitle: selection.pageTitle,
      ticketSlug: this.ticketForPage(null, pageUrl, facts, resolved),
      sessionId: resolved.summary.key,
      author: "user",
      authorLabel: "via Chrome selection",
      now: ts,
    });
    let briefPath: string;
    try {
      briefPath = writeSelectionArtifacts(source, sel, thread.id, ts, this.threads.activeAttachmentDirs()).briefPath;
    } catch (err) {
      this.threads.deleteThread(thread.id);
      return { status: "error", briefPath: null, message: err instanceof Error ? err.message : String(err) };
    }

    const outcome = await this.sendOrQueue(resolved, formatSelectionPrompt(pageUrl, briefPath, thread.id), [thread.id], briefPath, ts);
    if (outcome === "gone") {
      this.threads.deleteThread(thread.id);
      return { status: "gone", briefPath, message: "Session terminal is gone." };
    }
    this.broadcastThreads();
    logInfo("chrome", outcome === "sent" ? "selection_sent" : "selection_queued", { session: resolved.summary.key, threadId: thread.id, chars: sel.text.length, briefPath });
    return { status: outcome, briefPath, threadIds: [thread.id], ...(outcome === "queued" ? { message: QUEUED_MESSAGE } : {}) };
  }

  /**
   * Append a user follow-up reply to an annotation thread from the Side Panel
   * and dispatch a concise context prompt via the single `hc.send()` helper.
   */
  async replyToThreadFromPanel(input: {
    threadId: string;
    body: string;
    sessionId?: string | null;
    shots?: Omit<ThreadReplyShots, "image">;
    /** A screenshot he attached (ReplyImage): refused with the reason when it isn't one replies take. */
    image?: ReplyImage;
  }): Promise<ThreadReplyDispatchResult> {
    const body = input.body.trim();
    if (!body) {
      return { status: "error", thread: null, briefPath: null, message: "Write a reply before sending." };
    }
    let image: ReturnType<typeof decodeReplyImage>;
    try {
      image = decodeReplyImage(input.image ?? {});
    } catch (err) {
      return { status: "error", thread: null, briefPath: null, message: err instanceof Error ? err.message : String(err) };
    }
    const existing = this.threads.getThread(input.threadId);
    if (!existing) {
      return {
        status: "error",
        thread: null,
        briefPath: null,
        message: `Annotation thread "${input.threadId}" not found.`,
      };
    }
    // A pin he dropped on any http(s) page takes his replies; a pageless thread only when it is a note.
    if (existing.pageUrl ? !webPageUrl(existing.pageUrl) : existing.kind !== "note") {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: "Thread replies need an http(s) page URL.",
      };
    }

    const targetSessionKey = input.sessionId?.trim() || existing.sessionId;
    if (!targetSessionKey) {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: "Select a Herdr session in the Side Panel before replying.",
      };
    }

    const target = await this.resolvableAgentSession(
      targetSessionKey,
      "Plain shell terminals don't accept thread replies — select an AI agent session, or type directly in the Terminal tab.",
    );
    if (!target.ok) return { status: target.status, thread: existing, briefPath: null, message: target.message };
    const { resolved } = target;
    if (resolved.summary.features?.tasks === false) {
      return { status: "error", thread: existing, briefPath: null, message: TASKS_OFF_FOR_SESSION_MESSAGE };
    }

    const ts = this.now();
    let written: ReturnType<typeof writeThreadReplyArtifacts>;
    try {
      // Note threads have no page to picture, so any page captures sent with them are ignored; his own screenshot is kept.
      const shots = existing.kind === "note" ? {} : (input.shots ?? {});
      written = writeThreadReplyArtifacts(existing, body, ts, { ...shots, image }, this.threads.activeAttachmentDirs());
    } catch (err) {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const { briefPath } = written;
    const attachments = captureAttachments(written.cropPath, written.viewportPath, written.imagePath);
    const prompt = formatThreadReplyPrompt(existing, body, briefPath, attachments.length > 0);
    const outcome = await this.sendOrQueue(resolved, prompt, [existing.id], briefPath, ts);
    if (outcome === "gone") return { status: "gone", thread: existing, briefPath, message: "Session terminal is gone." };
    // The reply is saved either way: sent, or kept on its queued thread for his Send once the prompt is answered.
    const updated = this.threads.addReply(existing.id, {
      author: "user",
      body,
      sessionId: resolved.summary.key,
      attachments,
      now: ts,
    });
    this.broadcastThreads();
    logInfo("chrome", outcome === "sent" ? "thread_reply_sent" : "thread_reply_queued", { threadId: updated.id, session: resolved.summary.key, briefPath });
    return { status: outcome, thread: updated, briefPath, ...(outcome === "queued" ? { message: QUEUED_MESSAGE } : {}) };
  }

  // ── A blocked session's prompt, and what waited for it ──────────────────

  /** A blocked session's live terminal, or why it has none to answer from. */
  private async blockedTerminal(sessionKey: string): Promise<{ ok: true; resolved: ControllableSession; backend: Terminal } | { ok: false; status: "gone" | "not_blocked" | "error"; message: string }> {
    const resolved = await this.resolveSession(sessionKey);
    if (!resolved) return { ok: false, status: "gone", message: `Session "${sessionKey}" is no longer running.` };
    const backend = this.backendFor(resolved.backend);
    if (!resolved.ref || !resolved.summary.controllable || !backend) {
      return { ok: false, status: "error", message: "This session has no reachable live terminal to answer from." };
    }
    if (resolved.summary.status !== "blocked") return { ok: false, status: "not_blocked", message: "Session is no longer waiting on a prompt." };
    return { ok: true, resolved: { ...resolved, ref: resolved.ref }, backend };
  }

  /** What a blocked session's prompt asks and the answers it takes, read from its screen. */
  async readSessionBlockedPrompt(sessionKey: string): Promise<BlockedPromptSnapshot> {
    const t = await this.blockedTerminal(sessionKey);
    if (!t.ok) throw new CuddyError(t.message, t.status === "gone" ? "SESSION_NOT_FOUND" : t.status === "not_blocked" ? "NOT_BLOCKED" : "NOT_CONTROLLABLE");
    const { summary } = t.resolved;
    return readBlockedPrompt(t.backend, t.resolved.ref, summary, summary.harness);
  }

  /**
   * His answer to a blocked session's prompt, on his explicit click: keys
   * pressed or text typed, only while it is blocked on the prompt he saw.
   * Sessions are re-read at once, so the Side Panel sees it unblock. Nothing
   * queued is sent by it: that waits for his Send.
   */
  async respondSessionBlockedPrompt(sessionKey: string, req: BlockedRespondRequest): Promise<BlockedRespondResult> {
    const t = await this.blockedTerminal(sessionKey);
    if (!t.ok) return t;
    try {
      const result = await respondToBlockedTerminal(t.backend, t.resolved.ref, req);
      if (result.ok) {
        logInfo("chrome", "prompt_answered", { session: t.resolved.summary.key, action: req.action });
        this.scheduleSessionBroadcast();
      }
      return result;
    } catch (err) {
      return { ok: false, status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Send a queued thread's saved prompt, on his explicit Send: refused while
   * its session still waits on a prompt (never forced past). Every
   * thread queued with the same prompt (one batch's pins) is sent with it,
   * once. A second press while the first is sending gets the first's answer.
   */
  deliverQueuedThread(threadId: string, opts: { force?: boolean } = {}): Promise<ThreadDeliverResult> {
    const queued = this.threads.getQueuedDelivery(threadId);
    if (!queued) {
      const thread = this.threads.getThread(threadId);
      return Promise.resolve(
        thread
          ? { status: "sent", thread, message: "Already sent." }
          : { status: "error", message: `Annotation thread "${threadId}" not found.` },
      );
    }
    const inFlight = this.deliveries.get(queued.prompt);
    if (inFlight) return inFlight;
    const delivery = this.deliver(threadId, queued.prompt, opts.force === true).finally(() => this.deliveries.delete(queued.prompt));
    this.deliveries.set(queued.prompt, delivery);
    return delivery;
  }

  private async deliver(threadId: string, prompt: string, force: boolean): Promise<ThreadDeliverResult> {
    const thread = this.threads.getThread(threadId)!;
    if (!thread.sessionId) return { status: "error", thread, message: "This thread has no session to send to: select one and reply instead." };
    const target = await this.resolvableAgentSession(thread.sessionId, "Plain shell terminals don't accept Canvas comments.");
    if (!target.ok) return { status: target.status, thread, message: target.message };
    if (target.resolved.summary.features?.tasks === false) {
      return { status: "error", thread, message: TASKS_OFF_FOR_SESSION_MESSAGE };
    }
    const outcome = await this.sendPromptForUser(target.resolved, prompt, force);
    if (outcome !== "sent") return { status: outcome, thread, message: outcome === "blocked" ? "Approve the blocked prompt first." : "Session terminal is gone." };
    const ids = this.threads.markPromptDelivered(prompt, this.now());
    this.broadcastThreads();
    logInfo("chrome", "queued_delivered", { session: target.resolved.summary.key, threadIds: ids });
    return { status: "sent", thread: this.threads.getThread(threadId) ?? thread };
  }

  // ── Annotation thread CRUD & live sync ──────────────────────────────────

  listThreads(opts?: ListThreadsOptions): AnnotationThread[] {
    return this.threads.listThreads(opts);
  }

  getThread(threadId: string): AnnotationThread | null {
    return this.threads.getThread(threadId);
  }

  /**
   * The file behind a message's `index`th attachment, found by its stored
   * record (never a client-supplied path), or null when unknown or gone from disk.
   * `ticketSlug` additionally requires the thread to be linked to that ticket.
   */
  threadAttachmentFile(
    threadId: string,
    messageId: string,
    index: number,
    ticketSlug?: string,
  ): ReturnType<typeof feedbackAttachmentFile> {
    if (threadId.startsWith("ann-")) {
      // An annotation's screenshots are its own: it names itself as their message.
      const annotation = messageId === threadId ? getAnnotation(threadId, this.threads.taskOptions()) : null;
      if (!annotation || (ticketSlug !== undefined && annotation.ticketSlug !== ticketSlug)) return null;
      const attachment = Number.isInteger(index) && index >= 0 ? annotation.attachments[index] : undefined;
      return attachment ? feedbackAttachmentFile(attachment.relPath) : null;
    }
    if (ticketSlug !== undefined && getTask(threadId, this.threads.taskOptions())?.ticketSlug !== ticketSlug) return null;
    const attachment = this.threads.getMessageAttachment(threadId, messageId, index);
    return attachment ? feedbackAttachmentFile(attachment.relPath) : null;
  }

  resolveThread(threadId: string): AnnotationThread {
    const updated = this.threads.resolveThread(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  markThreadDone(threadId: string): AnnotationThread {
    const updated = this.threads.markThreadDone(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  /**
   * Auto-promote all `open` / `acknowledged` threads linked to `ticketSlug`
   * when that ticket transitions to `done`, broadcasting live to Chrome.
   */
  promoteThreadsForTicketDone(ticketSlug: string): { threads: AnnotationThread[]; count: number; syncedToBrowser: boolean } {
    const promoted = this.threads.markTicketThreadsDone(ticketSlug, this.now());
    if (promoted.length > 0) {
      this.broadcastThreads();
      logInfo("chrome", "threads_promoted_done", {
        ticketSlug,
        count: promoted.length,
        threadIds: promoted.map((t) => t.id),
        connected: this.isConnected(),
      });
    } else {
      // Ticket status itself still changed to `done`; push fresh ticket summaries to Canvas.
      this.notifyTicketsChanged();
    }
    return { threads: promoted, count: promoted.length, syncedToBrowser: this.isConnected() };
  }

  reopenThread(threadId: string): AnnotationThread {
    const updated = this.threads.reopenThread(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  linkThreadToTicket(threadId: string, ticketSlug: string | null): AnnotationThread {
    const updated = this.threads.linkThreadToTicket(threadId, ticketSlug, this.now());
    this.broadcastThreads();
    return updated;
  }

  /**
   * Create a dedicated new ticket for an existing annotation thread (inferring
   * title from the thread's opening user comment and project from the thread's
   * current ticket -> bound session -> registered project fallback), link the
   * thread to the new ticket slug, and broadcast fresh `threads` + `tickets`.
   * Never calls `hc.send()`.
   */
  async splitThreadToNewTicket(input: {
    threadId: string;
    title?: string;
    project?: string;
  }): Promise<{ thread: AnnotationThread; ticket: ChromeTicketSummary }> {
    const existing = this.threads.getThread(input.threadId);
    if (!existing) {
      throw new CuddyError(`Annotation thread "${input.threadId}" not found.`, "THREAD_NOT_FOUND");
    }

    const explicitTitle = input.title?.replace(/\s*[\r\n]+\s*/g, " ").trim();
    const title = explicitTitle || inferSplitTicketTitle(existing);
    const project = await this.inferProjectForThread(existing, input.project);
    const ts = this.now();

    const created = getDb()
      .transaction(() => {
        const ticket = createTicket({ project, title, status: "inbox" });
        appendEvent({
          kind: "ticket.created",
          actor: "you",
          actor_ref: null,
          project: ticket.project,
          ticket_id: ticket.id,
          data: { status: ticket.status },
          undo: {
            verb: "ticket.archive",
            args: { ticket: ticket.slug, reason: UNDONE_NEW, was: ticket.status },
          },
          at: ts,
        });
        return ticket;
      })
      .immediate();

    const thread = this.threads.linkThreadToTicket(existing.id, created.slug, ts);
    const ticketSummary = summarizeTicket(created, this.makeRunTicketLookup(undefined, [created]), this.lastLiveOrchestratorProjects);
    this.broadcastThreads();
    logInfo("chrome", "thread_split_to_ticket", {
      threadId: thread.id,
      previousTicketSlug: existing.ticketSlug,
      ticketSlug: ticketSummary.slug,
      project: ticketSummary.project,
    });
    return { thread, ticket: ticketSummary };
  }

  private async inferProjectForThread(thread: AnnotationThread, explicitProject?: string): Promise<string> {
    const explicit = explicitProject?.trim();
    if (explicit) return explicit;

    // 1. Thread's currently linked ticket project.
    if (thread.ticketSlug) {
      const currentTicket = this.getTicketSummary(thread.ticketSlug);
      if (currentTicket?.project) return currentTicket.project;
    }

    const registered = this.listRegisteredProjects();
    const matchFolderToProject = (folder: string | null | undefined): string | null => {
      if (!folder) return null;
      const fromYaml = projectNameAt(folder);
      if (fromYaml) return fromYaml;
      const normalized = folder.replace(/\/+$/, "");
      for (const p of registered) {
        const repo = p.path.replace(/\/+$/, "");
        if (normalized === repo || normalized.startsWith(`${repo}/`)) return p.name;
      }
      return null;
    };

    // 2. Thread's originating session or same-origin bound tab session.
    const liveSessions = await this.listSessions().catch(() => [] as ChromeSessionSummary[]);
    const candidateKeys: string[] = [];
    if (thread.sessionId) candidateKeys.push(thread.sessionId);
    const threadOrigin = urlOriginOf(thread.pageKey || thread.pageUrl);
    if (threadOrigin) {
      for (const b of this.listBindings()) {
        if (urlOriginOf(b.url) === threadOrigin && !candidateKeys.includes(b.sessionKey)) {
          candidateKeys.push(b.sessionKey);
        }
      }
    }
    for (const key of candidateKeys) {
      const sess = liveSessions.find((s) => s.key === key || s.target === key);
      if (!sess) continue;
      if (sess.project?.trim()) return sess.project.trim();
      if (sess.ticketSlug) {
        const t = this.getTicketSummary(sess.ticketSlug);
        if (t?.project) return t.project;
      }
      const byFolder = matchFolderToProject(sess.folder);
      if (byFolder) return byFolder;
    }

    // 3. Registered project matching page URL/title, else first registered project.
    if (registered.length > 0) {
      const hay = `${thread.pageUrl} ${thread.pageTitle}`.toLowerCase();
      const matched = registered.find((p) => hay.includes(p.name.toLowerCase()));
      return matched ? matched.name : registered[0].name;
    }

    // 4. Most recent ticket's project as final fallback before refusing.
    try {
      const recent = listTickets()[0];
      if (recent?.project) return recent.project;
    } catch {
      // Ignore ledger read failure.
    }

    throw new CuddyError(
      "Could not determine a project for the new ticket — register a project or specify one explicitly.",
      "USAGE",
    );
  }

  deleteThread(threadId: string): boolean {
    const removed = this.threads.deleteThread(threadId);
    if (removed) this.broadcastThreads();
    return removed;
  }

  // ── Tasks from the Side Panel: cuddy.db only, never a terminal ────
  //
  // His explicit Send is the only thing that types into a session. These write
  // the ledger and push threads.updated; the agent reads what changed through
  // `cuddy task` and its task_* tools.

  /** Tasks as the Side Panel lists them: every ticket's, done ones included, unless `filter` narrows it. */
  listTaskSummaries(filter: ListTasksOptions = { includeDone: true }): ChromeTaskSummary[] {
    return listTasks(filter, this.threads.taskOptions()).map(summarizeTask);
  }

  /** A task he adds under `ticketSlug` (which must be a ticket's). */
  createTaskFromPanel(input: { ticketSlug: string; title: string; body?: string | null }): ChromeTaskSummary {
    const ticketSlug = input.ticketSlug.trim();
    if (!ticketSlug) throw new CuddyError("A task added from the Side Panel needs its ticket.", "INVALID_TASK", { field: "ticketSlug" });
    return this.changedTask(createTask({ ticketSlug, title: input.title, body: input.body, source: "human" }, this.threads.taskOptions()));
  }

  /** Reword a task from the Side Panel: writes cuddy.db and broadcasts fresh tasks + threads; never types into a terminal. */
  updateTaskFromPanel(input: { taskId: string; title: string }): ChromeTaskSummary {
    const taskId = input.taskId.trim();
    if (!taskId) throw new CuddyError("A task rename needs a task id.", "INVALID_TASK", { field: "taskId" });
    const title = stripUnsafeChars(input.title).replace(/\s+/g, " ").trim();
    if (!title) throw new CuddyError("Task title can't be empty.", "INVALID_TASK", { field: "title" });
    if (title.length > MAX_PANEL_TASK_TITLE_CHARS) {
      throw new CuddyError(`Task title must be at most ${MAX_PANEL_TASK_TITLE_CHARS} characters.`, "INVALID_TASK", { field: "title" });
    }
    return this.changedTask(updateTask(taskId, { title }, this.threads.taskOptions()));
  }

  changeTaskFromPanel(taskId: string, action: ChromeTaskAction): ChromeTaskSummary {
    return this.changedTask(TASK_ACTION[action](taskId, this.threads.taskOptions()));
  }

  /** His message on a task's conversation, with any screenshot he attached, saved for its agent to read (`cuddy task view`). */
  replyToTaskFromPanel(taskId: string, body: string, image: ReplyImage = {}): ChromeTaskSummary {
    return this.changedTask(addTaskMessage(taskId, { author: "user", body, attachments: this.savedReplyImage(image) }, this.threads.taskOptions()));
  }

  /** A screenshot he attached to a reply, checked and saved as its message's attachment; none when he attached none. */
  private savedReplyImage(image: ReplyImage): AnnotationThreadAttachment[] {
    const decoded = decodeReplyImage(image);
    return decoded ? [writeReplyImage(decoded, this.now(), this.threads.activeAttachmentDirs())] : [];
  }

  /**
   * His Reply & Unblock on a blocked task: the reply (and any screenshot)
   * saved on it and its block cleared in one write transaction
   * (unblockTaskWithReply), pushed to the panels; then, only once that
   * committed, as his explicit Send, a pointer to it typed into its
   * session through the single send helper: `sessionId` when the panel names
   * one (the task's own session while it is live, else the ticket's Now
   * strip agent), else the task's own, else the one live agent on its
   * ticket. Never forced past a prompt the session waits on; saved and
   * unblocked whatever the delivery, which the answer says. Refused, writing
   * nothing and sending nothing, when the task isn't blocked (a second
   * press, another hub's press, or its agent unblocked it first).
   */
  async unblockReplyFromPanel(input: { taskId: string; body: string; sessionId?: string | null } & ReplyImage): Promise<{
    task: ChromeTaskSummary;
    delivery: UnblockDelivery;
    message?: string;
  }> {
    const body = input.body.trim();
    const attachments = this.savedReplyImage(input);
    let unblocked: Task;
    try {
      unblocked = unblockTaskWithReply(input.taskId, { body, attachments }, this.threads.taskOptions());
    } catch (err) {
      attachments.forEach(discardReplyImage);
      throw err;
    }
    const task = this.changedTask(unblocked);
    logInfo("chrome", "task_unblock_reply_saved", { taskId: task.id, shots: attachments.length });

    const sessionKey = input.sessionId?.trim() || task.sessionId || (await this.liveAgentOnTicket(task.ticketSlug));
    if (!sessionKey) return { task, delivery: "no_session", message: "Saved and unblocked. No live session to tell: its agent reads it with `cuddy task view`." };
    const target = await this.resolvableAgentSession(sessionKey, "A plain shell takes no reply: saved and unblocked for its agent to read.");
    if (!target.ok) {
      const delivery: UnblockDelivery = target.status === "error" ? "no_session" : target.status;
      return { task, delivery, message: `Saved and unblocked, not sent: ${target.message}` };
    }
    if (target.resolved.summary.features?.tasks === false) {
      return {
        task,
        delivery: "no_session",
        message: "Saved and unblocked, not sent: Tasks & Pins are off for this session — enable them in the Harness menu to notify the agent.",
      };
    }
    const prompt = formatUnblockReplyPrompt(task, body, attachments.length > 0 ? join(feedbackRootDir(), attachments[0]!.relPath) : null);
    let outcome: "sent" | "blocked" | "gone";
    try {
      outcome = await this.sendPromptForUser(target.resolved, prompt);
    } catch (err) {
      return { task, delivery: "error", message: `Saved and unblocked, not sent: ${err instanceof Error ? err.message : String(err)}` };
    }
    logInfo("chrome", outcome === "sent" ? "task_unblock_reply_sent" : "task_unblock_reply_not_sent", { taskId: task.id, session: target.resolved.summary.key, outcome });
    if (outcome === "sent") return { task, delivery: "sent" };
    return { task, delivery: outcome, message: outcome === "blocked" ? "Saved and unblocked, not sent: its session waits on a prompt." : "Saved and unblocked, not sent: its session's terminal is gone." };
  }

  /** The one live agent session working on `ticketSlug`, or null when there is none, or more than one to choose from. */
  private async liveAgentOnTicket(ticketSlug: string | null): Promise<string | null> {
    if (!ticketSlug) return null;
    const onTicket = (await this.listResolvedSessions()).filter(
      (r) =>
        r.summary.ticketSlug === ticketSlug &&
        r.summary.kind !== "shell" &&
        (r.summary.controllable || (r.backend === "tmux" && r.summary.reachable && r.ref !== null)),
    );
    return onTicket.length === 1 ? onTicket[0]!.summary.key : null;
  }

  private changedTask(task: Task): ChromeTaskSummary {
    this.broadcastThreads();
    return summarizeTask(task);
  }

  // ── Annotations from the Side Panel and Ticket page ─────────────────────
  //
  // His own triage of a pin its agent hasn't triaged: cuddy.db only, never a
  // terminal, except `deliver`, his Send now of a queued one's prompt.

  /** Every pending annotation, oldest first, as the Side Panel lists them. */
  listAnnotationSummaries(): ChromeAnnotationSummary[] {
    return listAnnotations({ state: "pending" }, this.threads.taskOptions()).map(summarizeAnnotation);
  }

  /**
   * His triage of pending annotation `annotationId`: a task added for it
   * (titled `title`, else from his comment), attached to `taskId`, or
   * dismissed (`reason`, else DISMISSED_BY_HAND); or, for `deliver`, its
   * queued prompt sent. A refusal (already triaged, no such task) is an
   * answer with `error`, never a throw.
   */
  async triageAnnotation(
    annotationId: string,
    action: ChromeAnnotationTriageAction,
    input: { taskId?: string | null; title?: string | null; reason?: string | null; ticketSlug?: string | null; force?: boolean } = {},
  ): Promise<AnnotationTriageResult> {
    if (action === "deliver") return this.deliverQueuedAnnotation(annotationId, { force: input.force === true });
    try {
      const store = this.threads.taskOptions();
      if (action === "dismiss") {
        const annotation = dismissAnnotation(annotationId, input.reason?.trim() || DISMISSED_BY_HAND, "human", store);
        this.broadcastThreads();
        return { ok: true, annotation: summarizeAnnotation(annotation) };
      }
      const taskId = input.taskId?.trim();
      if (action === "attach" && !taskId) return { ok: false, error: "Pick the task to attach it to." };
      const attached =
        action === "attach"
          ? attachAnnotationToTask(annotationId, taskId!, "human", store)
          : createTaskForAnnotation(annotationId, { title: input.title, ticketSlug: input.ticketSlug, by: "human" }, store);
      this.broadcastThreads();
      return { ok: true, annotation: summarizeAnnotation(attached.annotation), task: summarizeTask(attached.task) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Send a queued annotation's saved prompt, on his explicit Send now:
   * refused while its session still waits on a prompt. Every annotation
   * queued with the same prompt (one Send's pins) goes with it, once; a
   * second press while the first is sending gets the first's answer. A send
   * that fails leaves it queued, saying why.
   */
  deliverQueuedAnnotation(annotationId: string, opts: { force?: boolean } = {}): Promise<AnnotationTriageResult> {
    const annotation = getAnnotation(annotationId, this.threads.taskOptions());
    if (!annotation) return Promise.resolve({ ok: false, status: "error", error: annotationNotFound(annotationId).message });
    if (annotation.deliveryState !== "queued" || !annotation.queuedPrompt) {
      return Promise.resolve({ ok: true, status: "sent", annotation: summarizeAnnotation(annotation) });
    }
    const prompt = annotation.queuedPrompt;
    const inFlight = this.annotationDeliveries.get(prompt);
    if (inFlight) return inFlight;
    const delivery = this.deliverAnnotation(annotation, prompt, opts.force === true).finally(() => this.annotationDeliveries.delete(prompt));
    this.annotationDeliveries.set(prompt, delivery);
    return delivery;
  }

  private async deliverAnnotation(annotation: Annotation, prompt: string, force: boolean): Promise<AnnotationTriageResult> {
    const waiting = (status: "blocked" | "gone" | "error", error: string): AnnotationTriageResult => ({ ok: false, status, annotation: summarizeAnnotation(annotation), error });
    if (!annotation.sessionId) return waiting("error", "This annotation has no session to send to: triage it yourself.");
    const target = await this.resolvableAgentSession(annotation.sessionId, "Plain shell terminals don't accept Canvas comments.");
    if (!target.ok) return waiting(target.status, target.message);
    if (target.resolved.summary.features?.tasks === false) {
      return waiting("error", TASKS_OFF_FOR_SESSION_MESSAGE);
    }
    let outcome: "sent" | "blocked" | "gone";
    try {
      outcome = await this.sendPromptForUser(target.resolved, prompt, force);
    } catch (err) {
      return waiting("error", `Not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (outcome !== "sent") return waiting(outcome, outcome === "blocked" ? "Approve the blocked prompt first." : "Session terminal is gone.");
    const store = this.threads.taskOptions();
    const ids = markAnnotationDelivered(prompt, store);
    this.broadcastThreads();
    logInfo("chrome", "queued_annotations_delivered", { session: target.resolved.summary.key, annotationIds: ids });
    return { ok: true, status: "sent", annotation: summarizeAnnotation(getAnnotation(annotation.id, store) ?? annotation) };
  }

  /**
   * The loops the Side Panel draws a strip for: those of the tickets with a
   * live workspace. Undefined when they can't be read, so a push leaves the
   * panel's loops as they were rather than wiping them.
   */
  listLiveLoops(): Record<string, LoopSnapshot> | undefined {
    try {
      return readLiveLoops(this.threads.taskOptions());
    } catch (err) {
      logWarn("chrome", "loops_read_failed", toErrorPayload(err));
      return undefined;
    }
  }

  /** His change to a ticket's loop from the Side Panel (skip, restore, amend), recorded as his; the loop as it now stands. */
  changeLoopFromPanel(ticketSlug: string, change: LoopChange): LoopSnapshot {
    const { loop } = changeLoop(ticketSlug, "human", change, this.threads.taskOptions());
    this.broadcastThreads();
    return loop;
  }

  // ── Insights: cuddy.db and config.yaml only, never a terminal ──────

  /** Insights over a range, of one project or every one (core/insights.ts). Reads only. */
  readInsights(query: { rangeDays?: InsightsRangeDays; project?: string | null }): ChromeInsightsSnapshot {
    return computeInsights({ ...query, db: this.threads.taskOptions().db, now: this.now() });
  }

  /** His telemetry settings changed in config.yaml (core/telemetry.ts); broadcast live and return the settings as saved. */
  configureInsights(patch: { enabled?: boolean; excludedProjects?: string[] }): ChromeTelemetrySettings {
    const telemetry = updateTelemetrySettings(patch);
    this.broadcast({ type: "telemetry.updated", telemetry });
    return telemetry;
  }

  /** Every recorded tool call deleted, on his asking; how many there were. */
  clearInsights(): { deleted: number } {
    return clearToolCalls(this.threads.taskOptions().db);
  }

  /** One ticket's timeline (core/insights.ts); TICKET_NOT_FOUND for a slug no ticket has. Reads only. */
  ticketTimeline(slug: string): ChromeTicketTimelineItem[] {
    return computeTicketTimeline(slug, { db: this.threads.taskOptions().db, now: this.now() });
  }

  // ── Platform Settings, Projects, cuddy.yaml & On-Demand Doctor ──
  // Strictly human-triggered over `/chrome/ws` (never on `/chrome/rpc` or MCP,
  // never typing into terminals). Doctor runs strictly on-demand.

  getUserConfigSettings(): ChromeUserConfigState {
    return userConfigSettings();
  }

  async updateUserConfigSettings(updates: Record<string, unknown>): Promise<{ state: ChromeUserConfigState; changed: string[] }> {
    const res = await this.callVerbAsHim("config.set", checkedSettingsUpdates(updates));
    this.doctor.invalidate();
    const changed = Array.isArray(res.changed) ? (res.changed as string[]) : [];
    if (changed.includes("terminal_backend")) {
      const terminalBackend = await this.readTerminalBackendInfo();
      this.broadcast({ type: "backend.updated", terminalBackend });
      this.scheduleSessionBroadcast();
    } else if (changed.includes("base_domain")) {
      this.scheduleSessionBroadcast();
    }
    return { state: this.getUserConfigSettings(), changed };
  }

  listSettingsProjects(): ChromeSettingsProject[] {
    return settingsProjects();
  }

  async addSettingsProject(input: {
    source: string;
    name?: string;
    dir?: string;
  }): Promise<{
    project: AddedSettingsProject;
    projects: ChromeSettingsProject[];
  }> {
    const res = await this.callVerbAsHim("project.add", projectAddArgs(input));
    this.doctor.invalidate();
    const added = res.project as AddedProject;
    this.scheduleSessionBroadcast();
    return {
      project: addedSettingsProject(added),
      projects: this.listSettingsProjects(),
    };
  }

  async editSettingsProject(input: {
    project: string;
    name?: string;
    repo?: string;
  }): Promise<{
    edit: SettingsProjectEdit;
    projects: ChromeSettingsProject[];
  }> {
    const project = input.project.trim();
    liveProjectRepo(project);
    const res = (await this.callVerbAsHim("project.edit", {
      project,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
    })) as unknown as ProjectEdit & { relabelled?: number };
    const edit = settingsProjectEdit(res);
    this.doctor.invalidate();
    this.broadcastThreads();
    if (edit.renamed) {
      this.broadcast({ type: "telemetry.updated", telemetry: telemetrySettings() });
    }
    this.scheduleSessionBroadcast();
    return {
      edit,
      projects: this.listSettingsProjects(),
    };
  }

  async setSettingsProjectArchived(
    name: string,
    archived: boolean,
  ): Promise<{ name: string; archived: boolean; already: boolean; projects: ChromeSettingsProject[] }> {
    const res = await this.callVerbAsHim(archived ? "project.archive" : "project.unarchive", { name });
    this.doctor.invalidate();
    this.broadcastThreads();
    this.scheduleSessionBroadcast();
    return {
      name: typeof res.name === "string" ? res.name : name,
      archived,
      already: Boolean(res.already),
      projects: this.listSettingsProjects(),
    };
  }

  readProjectYaml(project: string): ProjectYamlView {
    return openProjectYaml(project);
  }

  async saveProjectYaml(input: {
    project: string;
    text: string;
    was: string | null;
  }): Promise<
    | {
        ok: true;
        project: string;
        changed: boolean;
        was: string;
        text: string;
        parsed: ChromeProjectConfigSummary | null;
        projects: ChromeSettingsProject[];
      }
    | { ok: false; error: string; code: string; currentText?: string; currentWas?: string }
  > {
    const saved = writeProjectYaml(input);
    if (!saved.ok) return saved;
    if (saved.changed) {
      this.doctor.invalidate();
      await reloadCaddyAfterYamlSave(this.shutdownAbort.signal);
      this.scheduleSessionBroadcast();
    }
    return {
      ok: true,
      project: input.project,
      changed: saved.changed,
      was: saved.was,
      text: saved.text,
      parsed: parsedProjectConfig(saved.text, saved.repo),
      projects: this.listSettingsProjects(),
    };
  }

  /** `cuddy doctor --json` on his asking only, through the single-flight, TTL-cached DoctorCache. */
  async runDoctorChecks(opts?: { fresh?: boolean }): Promise<ChromeDoctorSnapshot> {
    return this.doctor.read(opts);
  }

  /** Handle an RPC reply coming back from the connected extension. */
  handleRpcResponse(msg: { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } }): void {
    const pending = this.pendingRpcs.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      pending.reject(new CuddyError(msg.error?.message ?? "Chrome extension RPC failed.", msg.error?.code ?? "CHROME_RPC_FAILED"));
    }
  }

  /** Invoke a typed RPC method on the connected Chrome extension. */
  requestExtension<T = unknown>(method: ExtensionRpcMethod, params: Record<string, unknown> = {}): Promise<T> {
    const client = this.clients.values().next().value as ChromeClientHandle | undefined;
    if (!client) {
      return Promise.reject(
        new CuddyError("No Chrome extension is connected to cuddy serve.", "CHROME_NOT_CONNECTED", {
          hint: "Load the cuddy extension in Chrome and configure its localhost token (`cuddy chrome token`).",
        }),
      );
    }
    const id = `rpc-${randomBytes(6).toString("hex")}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new CuddyError(`Chrome extension timed out answering ${method}.`, "CHROME_RPC_TIMEOUT"));
      }, this.rpcTimeoutMs);
      this.pendingRpcs.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      client.push({ type: "rpc.request", id, method, params });
    });
  }

  // ── MCP-facing RPC methods (called by `cuddy mcp` over localhost HTTP) ──

  async mcpListTabs(caller: {
    sessionKey?: string | null;
    runId?: number | null;
    hcTerminalId?: string | null;
    folder?: string | null;
  }): Promise<{
    connected: boolean;
    tabs: ChromeTab[];
    bindings: ChromeBinding[];
    callerSessionKey: string | null;
    boundTabId: number | null;
  }> {
    if (this.isConnected()) {
      try {
        const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
        if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
      } catch {
        // Fall back to the last synced tab list if the live query failed.
      }
    }
    const sessions = await this.listSessions();
    const matched = matchCallerSession(sessions, caller);
    const callerSessionKey = matched?.key ?? caller.sessionKey ?? null;
    const bound = callerSessionKey ? this.listBindings().find((b) => b.sessionKey === callerSessionKey) ?? null : null;
    return {
      connected: this.isConnected(),
      tabs: this.listTabs(),
      bindings: this.listBindings(),
      callerSessionKey,
      boundTabId: bound?.tabId ?? null,
    };
  }

  async mcpConnectTab(
    tabId: number,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
  ): Promise<{ binding: ChromeBinding; tab: ChromeTab }> {
    if (!this.isConnected()) {
      throw new CuddyError("No Chrome extension is connected to cuddy serve.", "CHROME_NOT_CONNECTED", {
        hint: "Open the cuddy Chrome extension Side Panel and connect it using `cuddy chrome token`.",
      });
    }
    if (!this.tabs.has(tabId)) {
      const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
      if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
    }
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new CuddyError(`No open localhost Chrome tab with id ${tabId}.`, "TAB_NOT_FOUND", {
        hint: "Call browser_tabs first to list open localhost tabs.",
      });
    }
    const sessions = await this.listSessions();
    const matched = matchCallerSession(sessions, caller);
    if (!matched) {
      throw new CuddyError(
        "Could not identify this agent's live Herdr session to bind the Chrome tab.",
        "SESSION_NOT_FOUND",
      );
    }
    const binding = await this.bindTab(tabId, matched.key, "agent", { url: tab.url, title: tab.title });
    return { binding, tab };
  }

  /**
   * The tab an agent's browser call targets (its `tab_id`, else the tab bound
   * to its session) and the caller's session, refusing tabs agents may not use.
   */
  private async resolveAgentTab(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    needSession: boolean,
  ): Promise<{ tabId: number; session: ChromeSessionSummary | null }> {
    if (!this.isConnected()) {
      throw new CuddyError("No Chrome extension is connected to cuddy serve.", "CHROME_NOT_CONNECTED", {
        hint: "Open the cuddy Chrome extension Side Panel and connect it using `cuddy chrome token`.",
      });
    }
    const session = requestedTabId === null || needSession ? matchCallerSession(await this.listSessions(), caller) : null;
    let tabId = requestedTabId;
    if (tabId === null) {
      const bound = session ? this.listBindings().find((b) => b.sessionKey === session.key) : undefined;
      if (!bound) {
        throw new CuddyError(
          "No Chrome tab is bound to this session yet.",
          "NO_BOUND_TAB",
          { hint: "Call browser_tabs and browser_connect(tab_id), or pick this session in the Chrome extension." },
        );
      }
      tabId = bound.tabId;
    }
    if (!this.tabs.has(tabId)) {
      const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
      if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
    }
    // Known before anything is relayed: checking an action's URL afterwards would be too late to stop it.
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new CuddyError(`No open Chrome tab #${tabId} that agents may use.`, "TAB_NOT_FOUND", {
        hint: 'Call browser_tabs. Agents use localhost and private-LAN tabs, and other sites only after the user turns on "Allow agent on this site" for that tab.',
      });
    }
    this.assertAgentUrl(tabId, tab.url);
    return { tabId, session };
  }

  /** Refuse a URL agents may not read or drive: not local/LAN, and not covered by the user's grant for this tab. */
  private assertAgentUrl(tabId: number, url: string): void {
    if (agentTabAccess(url, this.tabs.get(tabId)?.agentGrantOrigin) === null) {
      throw new CuddyError(
        `Agents can't use tab #${tabId} (${url}): cuddy's browser tools work on localhost and private-LAN pages, and on other sites only while the user allows them for that tab.`,
        "NON_LOCALHOST",
        { hint: 'Ask the user to turn on "Allow agent on this site" for that tab in the cuddy Side Panel\'s Settings.' },
      );
    }
  }

  async mcpSnapshot(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    includeDom = true,
  ): Promise<Omit<DomSnapshot, "screenshotPngBase64"> & { screenshotPath: string | null; dataNotice: string }> {
    const { tabId } = await this.resolveAgentTab(requestedTabId, caller, false);
    const snap = await this.requestExtension<DomSnapshot>("tab.snapshot", { tabId, includeDom });
    this.assertAgentUrl(tabId, snap.url);
    const screenshotPath = snap.screenshotPngBase64 ? writeSnapshotPng(snap.screenshotPngBase64, tabId, this.now()) : null;
    const { screenshotPngBase64: _drop, screenshotError, ...rest } = snap;
    return {
      ...rest,
      screenshotPath,
      ...(!screenshotPath && typeof screenshotError === "string" && screenshotError.trim()
        ? { screenshotError: screenshotError.trim() }
        : {}),
      dataNotice: UNTRUSTED_PAGE_DATA_NOTICE,
    };
  }

  /**
   * Click, type, scroll, hover, or press on an agent's tab through the
   * extension's CDP driver (trusted input over `chrome.debugger`), which
   * shows the person the agent's pointer, a glow around the page, and a Stop
   * button while it works.
   */
  async mcpAct(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    action: BrowserAction,
  ): Promise<BrowserActionResult & { dataNotice: string }> {
    const { tabId, session } = await this.resolveAgentTab(requestedTabId, caller, true);
    const label = session ? sessionAgentLabel(session) : "cuddy agent";
    const result = await this.requestExtension<BrowserActionResult>("tab.act", { tabId, action, label });
    this.assertAgentUrl(tabId, result.url);
    return { ...result, tabId, dataNotice: UNTRUSTED_PAGE_DATA_NOTICE };
  }

  /**
   * The page's recent console errors and warnings (`browser_console`) or its
   * failed requests (`browser_network`), recorded passively in the page by the
   * extension. Re-sanitized here: the page wrote every word of it.
   */
  async mcpDiagnostics(
    query: DiagnosticsQuery,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
  ): Promise<(ConsoleView | NetworkView) & { tabId: number; dataNotice: string }> {
    const { tabId } = await this.resolveAgentTab(query.tabId, caller, false);
    const raw = await this.requestExtension<unknown>("tab.diagnostics", { tabId, clear: query.clear ? query.buffer : null });
    const diagnostics = sanitizePageDiagnostics(raw);
    if (!diagnostics) {
      throw new CuddyError("The Chrome extension answered with malformed page diagnostics.", "CHROME_RPC_INVALID", {
        hint: "Reload the cuddy extension (chrome://extensions) so it matches this cuddy.",
      });
    }
    this.assertAgentUrl(tabId, diagnostics.url);
    return { tabId, ...diagnosticsView(diagnostics, query), dataNotice: UNTRUSTED_PAGE_DATA_NOTICE };
  }

  /**
   * Central Choke Point #2 (`/chrome/rpc` thread tools): refuse thread reads
   * and mutations (`browser_threads`, `browser_thread_get`,
   * `browser_thread_create`, `browser_reply`, `browser_done`, `browser_link`,
   * `browser_resolve`, `thread.reopen`) when an agent caller's live run has
   * `tasks: false`. Explicit human CLI callers (`actor: "you"`), orchestrators,
   * and untracked terminals (no live run) pass through cleanly; omitting
   * `actor` fails closed as an agent caller.
   */
  async requireCallerTasksEnabled(caller: {
    sessionKey?: unknown;
    runId?: unknown;
    hcTerminalId?: unknown;
    folder?: unknown;
    actor?: unknown;
  }): Promise<void> {
    if (!caller || typeof caller !== "object") return;
    if (caller.actor === "you") return;
    const runId = typeof caller.runId === "number" && Number.isSafeInteger(caller.runId) ? caller.runId : null;
    const sessionKey = typeof caller.sessionKey === "string" ? caller.sessionKey.trim() : "";
    const hcTerminalId = typeof caller.hcTerminalId === "string" ? caller.hcTerminalId.trim() : "";
    const folder = typeof caller.folder === "string" ? caller.folder.trim() : "";

    let run: Run | null = null;
    if (runId !== null) {
      const byId = getRun(runId);
      if (byId && byId.ended_at === null) run = byId;
    }
    if (!run && sessionKey) {
      const runNamed = /^run:(\d+)$/.exec(sessionKey);
      if (runNamed) {
        const byKey = getRun(Number(runNamed[1]));
        if (byKey && byKey.ended_at === null) run = byKey;
      } else {
        const parsed = parseTerminalAddress(sessionKey);
        if (parsed) run = liveRunInTerminal(parsed.backend, parsed.ref);
      }
    }
    if (!run && hcTerminalId) {
      const parsed = parseTerminalAddress(hcTerminalId);
      if (parsed) run = liveRunInTerminal(parsed.backend, parsed.ref);
    }
    if (!run && folder) {
      const ws = workspaceHolding(folder);
      if (ws) run = liveRunOfWorkspace(ws.uid);
    }
    if (!run && (sessionKey || hcTerminalId || folder)) {
      try {
        const matched = matchCallerSession(await this.listSessions(), {
          sessionKey: sessionKey || null,
          runId,
          hcTerminalId: hcTerminalId || null,
          folder: folder || null,
        });
        const runNamed = matched ? /^run:(\d+)$/.exec(matched.key) : null;
        if (runNamed) {
          const byMatched = getRun(Number(runNamed[1]));
          if (byMatched && byMatched.ended_at === null) run = byMatched;
        }
      } catch {
        // Fail open when session listing is unavailable and no direct run matched.
      }
    }
    if (!run) return;
    const ticket = getTicketById(run.ticket_id);
    const features = resolveHarnessFeatures(run.features_json, { isDraft: Boolean(ticket?.draft) });
    if (!features.tasks) {
      throw new CuddyError("Tasks & Pins is turned off for this session.", "HARNESS_FEATURE_DISABLED", {
        why: "The human disabled Tasks & Pins in the Harness configuration menu.",
        hint: "Ask the human to enable Tasks & Pins in the Harness configuration menu if needed.",
      });
    }
  }

  mcpListThreads(opts: {
    url?: string;
    ticketSlug?: string;
    status?: AnnotationThreadStatus | "answered" | "active" | "all";
    limit?: number;
  } = {}): {
    threads: AnnotationThread[];
    counts: { open: number; acknowledged: number; done: number; resolved: number; total: number };
  } {
    const status = opts.status ?? "active";
    const threads = this.threads.listThreads({ pageUrl: opts.url, ticketSlug: opts.ticketSlug, status, limit: opts.limit });
    const allForScope = this.threads.listThreads({ pageUrl: opts.url, ticketSlug: opts.ticketSlug, status: "all", limit: 1_000 });
    let open = 0;
    let acknowledged = 0;
    let done = 0;
    let resolved = 0;
    for (const t of allForScope) {
      if (t.status === "open") open++;
      else if (t.status === "acknowledged") acknowledged++;
      else if (t.status === "done") done++;
      else if (t.status === "resolved") resolved++;
    }
    return { threads, counts: { open, acknowledged, done, resolved, total: allForScope.length } };
  }

  mcpGetThread(threadId: string): { thread: AnnotationThread } {
    const thread = this.threads.getThread(threadId);
    if (!thread) {
      throw new CuddyError(`Annotation thread "${threadId}" not found.`, "THREAD_NOT_FOUND");
    }
    return { thread };
  }

  /**
   * Create a non-pinned `note` thread (CLI/MCP path) and broadcast
   * `threads.updated` live to connected Chrome extensions and Deck.
   * When `pageUrl` is omitted, infers the app origin (`origin + "/"`) from the
   * caller session's bound Chrome tab if available, otherwise stores `""`
   * (global note). Never calls `hc.send()`.
   */
  async createNoteThread(
    input: {
      body: string;
      pageUrl?: string | null;
      pageTitle?: string | null;
      ticketSlug?: string | null;
      sessionId?: string | null;
      author?: AnnotationThreadAuthor;
      authorLabel?: string | null;
      reply?: string | null;
      status?: Exclude<AnnotationThreadStatus, "resolved">;
    },
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null } = {},
  ): Promise<{ thread: AnnotationThread; syncedToBrowser: boolean }> {
    const body = input.body.trim();
    if (!body) {
      throw new CuddyError("Thread message cannot be empty.", "USAGE");
    }

    const effectiveCaller =
      input.sessionId?.trim() && !caller.sessionKey
        ? { ...caller, sessionKey: input.sessionId.trim() }
        : caller;

    let matched: ChromeSessionSummary | null = null;
    try {
      const sessions = await this.listSessions();
      matched = matchCallerSession(sessions, effectiveCaller);
    } catch {
      // Note thread creation still succeeds when hc session lookup is unavailable.
    }

    const resolvedSessionId = matched?.key ?? input.sessionId?.trim() ?? effectiveCaller.sessionKey?.trim() ?? null;
    const agentLabel = matched ? sessionAgentLabel(matched) : null;

    let resolvedPageUrl: string;
    if (input.pageUrl !== undefined && input.pageUrl !== null) {
      resolvedPageUrl = input.pageUrl.trim();
    } else {
      resolvedPageUrl = "";
      if (resolvedSessionId) {
        const bound = this.listBindings().find((b) => b.sessionKey === resolvedSessionId);
        const tabUrl = bound ? (this.tabs.get(bound.tabId)?.url ?? bound.url) : "";
        const origin = urlOriginOf(tabUrl);
        if (origin && isWorkspaceTabUrl(`${origin}/`, this.previewDomains)) {
          resolvedPageUrl = `${origin}/`;
        }
      }
    }

    if (resolvedPageUrl && !isWorkspaceTabUrl(resolvedPageUrl, this.previewDomains)) {
      throw new CuddyError(
        `Refusing non-local URL (${resolvedPageUrl}): note threads require a localhost, private-LAN or preview-domain URL (or empty for a global note).`,
        "NON_LOCALHOST",
      );
    }

    const author: AnnotationThreadAuthor = input.author === "agent" ? "agent" : "user";
    const authorLabel =
      input.authorLabel !== undefined
        ? input.authorLabel
        : author === "user"
          ? "via terminal"
          : agentLabel;
    const reply = input.reply?.trim() || null;

    const thread = this.threads.createThread({
      body,
      pageUrl: resolvedPageUrl,
      pageTitle: input.pageTitle ?? "",
      ticketSlug: input.ticketSlug,
      sessionId: resolvedSessionId,
      author,
      authorLabel,
      reply,
      replyAuthorLabel: reply ? agentLabel : null,
      status: input.status,
      now: this.now(),
    });
    this.broadcastThreads();
    logInfo("chrome", "thread_note_created", {
      threadId: thread.id,
      status: thread.status,
      pageKey: thread.pageKey,
      ticketSlug: thread.ticketSlug,
      hasReply: Boolean(reply),
      connected: this.isConnected(),
    });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  /**
   * Attach an agent or terminal-user reply to an annotation thread (CLI/MCP path).
   * Supports atomic `userReply` + agent reply in one call, transitions status
   * cleanly, and pushes `threads.updated` live to connected Chrome extensions
   * without ever calling `hc.send()`.
   */
  async mcpReplyThread(
    threadId: string,
    message: string,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    opts: {
      ticketSlug?: string | null;
      status?: Exclude<AnnotationThreadStatus, "resolved">;
      author?: AnnotationThreadAuthor;
      authorLabel?: string | null;
      userReply?: string | null;
      userAuthorLabel?: string | null;
    } = {},
  ): Promise<{ thread: AnnotationThread; syncedToBrowser: boolean }> {
    const author: AnnotationThreadAuthor = opts.author === "user" ? "user" : "agent";
    const userReply = opts.userReply?.trim() || null;
    if (author === "user" && userReply) {
      throw new CuddyError('Cannot combine author "user" with userReply.', "USAGE");
    }

    let authorLabel: string | null = null;
    if (author === "user") {
      authorLabel = opts.authorLabel?.trim() || "via terminal";
    } else {
      try {
        const sessions = await this.listSessions();
        const matched = matchCallerSession(sessions, caller);
        if (matched) {
          authorLabel = sessionAgentLabel(matched);
        }
      } catch {
        // Agent replies still succeed when hc session lookup is unavailable.
      }
    }
    const thread = this.threads.addReply(this.replyTarget(threadId), {
      author,
      body: message,
      authorLabel,
      ...(userReply ? { userReply, userAuthorLabel: opts.userAuthorLabel } : {}),
      ...(opts.ticketSlug !== undefined ? { ticketSlug: opts.ticketSlug } : {}),
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      now: this.now(),
    });
    this.broadcastThreads();
    logInfo("chrome", author === "user" ? "thread_user_terminal_replied" : "thread_agent_replied", {
      threadId: thread.id,
      status: thread.status,
      author,
      authorLabel,
      hasUserReply: Boolean(userReply),
      ticketSlug: thread.ticketSlug,
      connected: this.isConnected(),
    });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  /**
   * The thread a reply to `rawId` goes on: itself, or for an annotation, the
   * task it was attached to, so one reply path answers both. A pending or
   * dismissed annotation has no task to answer on, and the refusal says so.
   */
  private replyTarget(rawId: string): string {
    const id = rawId.trim();
    if (!id.startsWith("ann-")) return id;
    const annotation = getAnnotation(id, this.threads.taskOptions());
    if (!annotation) throw annotationNotFound(id);
    if (annotation.triageState === "attached" && annotation.taskId) return annotation.taskId;
    throw new CuddyError(
      annotation.triageState === "pending"
        ? `Annotation ${id} is pending triage, so there is no task to answer on yet.`
        : `Annotation ${id} was dismissed${annotation.dismissReason ? ` ("${annotation.dismissReason}")` : ""}: there is no task to answer on.`,
      "ANNOTATION_NOT_ATTACHED",
      annotation.triageState === "pending"
        ? { hint: `Triage it first: annotation_attach(${id}, <task_id>), task_add with annotation_id ${id}, or annotation_dismiss; then answer on its task.` }
        : undefined,
    );
  }

  mcpMarkDone(threadId: string): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = this.markThreadDone(threadId);
    logInfo("chrome", "thread_marked_done", { threadId: thread.id, connected: this.isConnected() });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  mcpLinkThread(threadId: string, ticketSlug: string | null): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = this.linkThreadToTicket(threadId, ticketSlug);
    logInfo("chrome", "thread_ticket_linked", { threadId: thread.id, ticketSlug: thread.ticketSlug, connected: this.isConnected() });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  mcpResolveThread(threadId: string, reopen = false): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = reopen ? this.reopenThread(threadId) : this.resolveThread(threadId);
    return { thread, syncedToBrowser: this.isConnected() };
  }

  async statusSnapshot() {
    const [live, terminalBackend] = await Promise.all([
      this.readLiveFacts()
        .then((facts) => ({ sessions: this.resolvedFrom(facts).map((r) => r.summary), sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts) }))
        .catch(() => ({ sessions: [] as ChromeSessionSummary[], sea: null, workspaces: [] as ChromeWorkspaceEntry[] })),
      this.readTerminalBackendInfo().catch(() => null),
    ]);
    const { sessions, sea, workspaces } = live;
    const allThreads = this.threads.listThreads({ includeResolved: true });
    return {
      connected: this.isConnected(),
      clientCount: this.clients.size,
      terminalBackend,
      tabs: this.listTabs(),
      bindings: this.listBindings(),
      sessions,
      sea,
      workspaces,
      previewDomains: this.previewDomains,
      projects: this.listRegisteredProjects(),
      tickets: this.listTicketSummaries(),
      activeThreadCount: allThreads.filter((t) => t.status !== "resolved").length,
    };
  }

  stop(): void {
    this.stopped = true;
    this.shutdownAbort.abort();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.stopCredentialWatcher();
    this.stopThreadsWatcher();
    this.stopExtensionBuildWatcher();
    this.stopFeed?.();
    this.stopFeed = null;
    this.rejectAllPendingRpcs("cuddy serve stopped.");
    for (const s of [...this.revocableSockets.values()]) s.revoke("server stopping");
    this.revocableSockets.clear();
    for (const c of this.clients.values()) c.close(1001, "server stopping");
    this.clients.clear();
  }

  // ── Internal event subscription ─────────────────────────────────────────

  /**
   * A string that moves when what threads.updated carries does: a ticket,
   * a task or an annotation (every write to one sets its updated_at, or adds
   * or removes it), a loop event, a pull request opening or leaving open (a
   * loop's Ship evidence), a workspace made, removed or put on another
   * ticket, or a run starting, ending, or changing per-session `features_json`
   * (`cuddy run configure`). `cuddy task`, `cuddy loop`, `cuddy annotation`,
   * `cuddy workspace`, `cuddy run configure`, and the agents' task_*,
   * annotation_* and loop_* tools write from other processes, past this
   * bridge: this poll is how the Side Panel hears.
   */
  readThreadsMark(): string | null {
    try {
      const row = getDb()
        .query(
          `SELECT (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) || '.' || COALESCE(MAX(id), 0) FROM tickets)
             || '|' || (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) FROM tasks)
             || '|' || (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) FROM annotations)
             || '|' || (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) FROM loop_events)
             || '|' || (SELECT COUNT(*) || '.' || COALESCE(MAX(last_synced_at), 0) || '.' || COALESCE(SUM(CASE state WHEN 'OPEN' THEN id WHEN 'MERGED' THEN id * 3 ELSE 0 END), 0) || '.' || COALESCE(SUM(CASE WHEN is_draft != 0 THEN id ELSE 0 END), 0) FROM pull_requests)
             || '|' || (SELECT COUNT(*) || '.' || COUNT(removed_at) || '.' || COALESCE(SUM(ticket_id), 0) FROM workspaces)
             || '|' || (SELECT COUNT(*) || '.' || COUNT(ended_at) FROM runs)
             || '|' || COALESCE((SELECT GROUP_CONCAT(id || ':' || COALESCE(features_json, ''), ',' ORDER BY id) FROM runs WHERE ended_at IS NULL), '') AS mark`,
        )
        .get() as { mark?: string } | null;
      return typeof row?.mark === "string" ? row.mark : null;
    } catch {
      return null;
    }
  }

  private ensureThreadsWatcher(): void {
    if (this.threadsPollTimer || this.stopped) return;
    this.lastThreadsMark = this.readThreadsMark();
    this.threadsPollTimer = setInterval(() => {
      if (this.stopped || this.clients.size === 0) return;
      const next = this.readThreadsMark();
      if (next !== null && this.lastThreadsMark !== null && next !== this.lastThreadsMark) {
        this.lastThreadsMark = next;
        this.broadcastThreads(false);
      } else if (next !== null && this.lastThreadsMark === null) {
        this.lastThreadsMark = next;
      }
    }, THREADS_POLL_MS);
    this.threadsPollTimer.unref?.();
  }

  private stopThreadsWatcher(): void {
    if (!this.threadsPollTimer) return;
    clearInterval(this.threadsPollTimer);
    this.threadsPollTimer = null;
    this.lastThreadsMark = null;
  }

  /** The extension build as `extension.build` carries it, from one read of `build-info.json`. */
  private extensionBuildNow(): { extensionBuildId: string | null; extensionVersion: string | null } {
    const info = this.readExtensionBuild();
    return { extensionBuildId: info?.buildId ?? null, extensionVersion: info?.versionName ?? null };
  }

  /**
   * While an extension is connected, re-read the hub's extension build and
   * push `extension.build` when it changes, so `bun run ext:build` shows as an
   * update at once instead of on the next reconnect. Started from the build
   * the first welcome is about to carry; a build landing between that read
   * and a later welcome is pushed again, which the extension ignores.
   */
  private ensureExtensionBuildWatcher(welcomeBuild?: { extensionBuildId: string | null; extensionVersion: string | null }): void {
    if (this.stopped || this.extensionBuildPollMs <= 0) return;
    if (welcomeBuild) {
      // Sync the baseline to what this client actually received in `welcome`: if a rebuild transiently hid
      // `build-info.json` during welcome (`null`), the next poll seeing the finished build MUST still push it.
      if (
        !this.lastExtensionBuild ||
        welcomeBuild.extensionBuildId === null ||
        welcomeBuild.extensionBuildId !== this.lastExtensionBuild.extensionBuildId ||
        welcomeBuild.extensionVersion !== this.lastExtensionBuild.extensionVersion
      ) {
        this.lastExtensionBuild = welcomeBuild;
      }
    } else if (!this.lastExtensionBuild) {
      this.lastExtensionBuild = this.extensionBuildNow();
    }
    if (this.extensionBuildTimer) return;
    this.extensionBuildTimer = setInterval(() => this.checkExtensionBuild(), this.extensionBuildPollMs);
    this.extensionBuildTimer.unref?.();
  }

  private checkExtensionBuild(): void {
    if (this.stopped || this.clients.size === 0) return;
    let next: { extensionBuildId: string | null; extensionVersion: string | null };
    try {
      next = this.extensionBuildNow();
    } catch (err) {
      logWarn("chrome", "extension_build_read_failed", toErrorPayload(err));
      return;
    }
    const last = this.lastExtensionBuild;
    if (last && last.extensionBuildId === next.extensionBuildId && last.extensionVersion === next.extensionVersion) return;
    this.lastExtensionBuild = next;
    logInfo("chrome", "extension_build_changed", { from: last?.extensionBuildId ?? null, to: next.extensionBuildId });
    this.broadcast({ type: "extension.build", ...next });
  }

  private stopExtensionBuildWatcher(): void {
    if (!this.extensionBuildTimer) return;
    clearInterval(this.extensionBuildTimer);
    this.extensionBuildTimer = null;
    this.lastExtensionBuild = null;
  }

  private ensureFeed(): void {
    if (this.stopFeed || this.stopped) return;
    this.stopFeed = this.feed((event) => this.onTerminalEvent(event));
  }

  private onTerminalEvent(event: TerminalEvent): void {
    if (event.kind === "heartbeat") return;
    this.scheduleSessionBroadcast();
  }

  private scheduleSessionBroadcast(): void {
    if (this.refreshTimer || this.stopped || this.clients.size === 0) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.broadcastSessions();
    }, REFRESH_DEBOUNCE_MS);
  }

  private async broadcastSessions(): Promise<void> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.stopped || this.clients.size === 0) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      const facts = await this.readLiveFacts();
      const sessions = this.resolvedFrom(facts).map((r) => r.summary);
      const orchChanged = !orchSetsEqual(this.lastBroadcastOrchProjects, this.lastLiveOrchestratorProjects);
      this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
      this.broadcast({ type: "sea.updated", sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts), previewDomains: this.previewDomains });
      if (orchChanged) this.broadcastThreads(false, false);
    } catch (err) {
      logWarn("chrome", "sessions_broadcast_failed", toErrorPayload(err));
    } finally {
      this.refreshing = false;
      if (this.refreshAgain && !this.stopped && this.clients.size > 0) {
        this.refreshAgain = false;
        this.scheduleSessionBroadcast();
      }
    }
  }

  private broadcastBindings(): void {
    this.broadcast({ type: "bindings.updated", bindings: this.listBindings() });
  }

  private broadcastThreads(notifyHub = true, scheduleSessions = true): void {
    const threads = this.threads.listThreads({ includeResolved: true });
    const tasks = this.listTaskSummaries();
    const tickets = this.listTicketSummaries(tasks);
    const loops = this.listLiveLoops();
    const annotations = this.listAnnotationSummaries();
    this.lastThreadsMark = this.readThreadsMark();
    this.lastBroadcastOrchProjects = cloneOrchSet(this.lastLiveOrchestratorProjects);
    this.broadcast({
      type: "threads.updated",
      threads,
      tickets,
      tasks,
      ...(loops ? { loops } : {}),
      annotations,
    });
    // The sea counts tickets and threads: it follows, debounced with the sessions' own refresh.
    if (scheduleSessions) this.scheduleSessionBroadcast();
    if (notifyHub) this.onThreadsChanged?.();
  }

  private broadcast(msg: ServerMessage): void {
    for (const c of this.clients.values()) c.push(msg);
  }

  private rejectAllPendingRpcs(reason: string): void {
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new CuddyError(reason, "CHROME_DISCONNECTED"));
      this.pendingRpcs.delete(id);
    }
  }
}
