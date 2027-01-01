/**
 * Pure UI models and escaped-HTML renderers for the Unified Per-Terminal
 * Harness Configuration Popover & Live Feature Gating:
 *
 * - Compact icon-only subbar Harness toggle (`off` / `on` / `workspace` /
 *   `shell`, hidden when no session, orchestrator, or host-auth is selected).
 * - Unified anchored Harness Configuration popover exposing honest readiness
 *   (`native` / `cli` / `shell`), 4 real enforced switches (`Tasks & Pins`,
 *   `Dev Loop`, `Browser Control`, `Telemetry / Insights`), notify-on-attach
 *   checkbox for CLI-mode terminals, inline `Tell agent` / `Copy` actions,
 *   `Turn into ticket…` escalation, and attach/detach actions.
 * - Pure tab gating helper (`panelTabVisibility`) honoring `harnessStatus` and
 *   per-session `features.tasks` / `features.loop`.
 *
 * Zero DOM dependency so every state and XSS edge case is unit-tested directly.
 */
import {
  defaultHarnessFeatures,
  formatSessionBrief,
  type ChromeHarnessStatus,
  type ChromeSessionSummary,
  type ChromeTelemetrySettings,
  type ChromeTicketSummary,
  type ChromeToolReadiness,
  type HarnessFeatureKey,
  type HarnessFeatures,
} from "../../src/core/chrome-protocol";
import { html, type Html } from "../../src/web/html";
import { browserControlToggleView, type AgentAccessState, type BrowserControlToggleView } from "./agent-access";
import { isHostAuthSession, isOrchestratorSession, isPlainShellSession, sessionAddress, sessionTitle } from "./session-format";

const disabledIf = (yes: boolean) => (yes ? html` disabled` : null);

/**
 * Deterministic CLI orientation prompt delegated directly to
 * `formatSessionBrief` in `src/core/chrome-protocol.ts`, tailored to active
 * `tasks` / `loop` features so UI Copy and server `session.brief` never drift.
 */
export function formatCliSessionBrief(
  ticketSlug: string,
  features?: Pick<HarnessFeatures, "tasks" | "loop">,
): string {
  return formatSessionBrief(ticketSlug, features);
}

/** Inline blocked notice shown when `SESSION_BRIEF` refuses because the agent waits on a prompt. */
export const CLI_BRIEF_BLOCKED_NOTE =
  "Agent is waiting on a prompt — nothing was typed. Use Copy or answer the prompt first.";

/** Controls preserved across redraws inside the Harness Configuration popover. */
export const HARNESS_MODAL_CONTROLS = [
  "data-harness-feature",
  "data-harness-browser-access",
  "data-harness-first-task",
  "data-harness-brief-on-attach",
  "data-harness-confirm-enable",
  "data-harness-confirm-disable",
  "data-harness-brief-send",
  "data-harness-brief-copy",
  "data-harness-turn-into-ticket",
  "data-harness-promote-project",
  "data-harness-promote-confirm",
  "data-harness-promote-cancel",
  "data-harness-modal-close",
] as const;

// ── Harness status, readiness, features & tab gating ────────────────────────

/** Effective harness tracking state, honoring `harnessStatus` when sent and falling back cleanly for older hubs. */
export function effectiveHarnessStatus(
  session: Pick<ChromeSessionSummary, "harnessStatus" | "ticketSlug">,
): ChromeHarnessStatus {
  if (session.harnessStatus) return session.harnessStatus;
  return session.ticketSlug ? "adopted" : "off";
}

/** Effective tool readiness, honoring `toolReadiness` when sent and falling back cleanly for older hubs. */
export function effectiveToolReadiness(
  session: Pick<ChromeSessionSummary, "toolReadiness" | "kind" | "harness">,
): ChromeToolReadiness {
  if (session.toolReadiness) return session.toolReadiness;
  return isPlainShellSession(session) ? "shell" : "cli";
}

/** Whether cuddy's harness tracking is active for `session` (`adopted` or `workspace`, with legacy fallback only when `harnessStatus` is absent). */
export function isSessionHarnessOn(
  session: Pick<ChromeSessionSummary, "harnessStatus" | "ticketSlug"> | null | undefined,
): boolean {
  return Boolean(session && effectiveHarnessStatus(session) !== "off");
}

/**
 * Whether `ticket` is an internal backing draft for an adopted chat rather than
 * a user-visible tracked ticket or workspace ticket. Backing drafts stay
 * hidden across the Side Panel until promoted via `Turn into ticket`.
 */
export function isBackingDraftTicket(
  ticket: Pick<ChromeTicketSummary, "draft"> | null | undefined,
  session?: Pick<ChromeSessionSummary, "harnessStatus" | "ticketSlug"> | null,
  hasWorkspaceUrlTicket = false,
): boolean {
  if (!ticket?.draft) return false;
  if (hasWorkspaceUrlTicket) return false;
  if (session && effectiveHarnessStatus(session) === "workspace") return false;
  return true;
}

/** Effective per-session features for a live session (using `session.features` when present, else defaults). */
export function effectiveSessionFeatures(
  session: Pick<ChromeSessionSummary, "features"> | null | undefined,
  opts: { isDraft: boolean },
): HarnessFeatures {
  return session?.features ?? defaultHarnessFeatures(opts);
}

export interface TabVisibilityInput {
  session: Pick<ChromeSessionSummary, "harnessStatus" | "ticketSlug" | "role" | "features"> | null;
  /** True when the current browser tab URL matches a workspace ticket. */
  hasWorkspaceUrlTicket: boolean;
  /** The resolved active ticket slug (from workspace URL or selected session). */
  activeTicketSlug: string | null;
  /** True when `activeTicketSlug` is an adopted chat's hidden backing draft (`draft === true`). */
  isBackingDraft?: boolean;
  /** True when the user drilled into an ad-hoc ticket/project link inside the Ticket pane. */
  inAdHocTicketLink?: boolean;
}

export interface TabVisibility {
  harnessOn: boolean;
  showTasks: boolean;
  showTicket: boolean;
}

/**
 * Which workspace tabs (`Tasks`, `Ticket`) are visible in the Side Panel
 * subbar. Untracked non-orchestrator terminals stay Terminal-only unless the
 * current browser tab URL belongs to a workspace ticket. When attached,
 * turning `Tasks & Pins` off hides `Tasks` unless the tab is on a workspace
 * URL or an adopted backing draft has `Dev Loop` on (so its loop strip remains
 * reachable without a `Ticket` tab).
 */
export function panelTabVisibility(input: TabVisibilityInput): TabVisibility {
  const harnessOn = isSessionHarnessOn(input.session);
  const isOrch = isOrchestratorSession(input.session);
  const isWorkspace = Boolean(input.session && effectiveHarnessStatus(input.session) === "workspace");
  const backingDraft = Boolean(input.isBackingDraft) && !input.hasWorkspaceUrlTicket && !isWorkspace;
  const features =
    input.session?.features ??
    (harnessOn ? defaultHarnessFeatures({ isDraft: backingDraft }) : null);
  const tasksEnabled = features ? features.tasks : true;
  const loopEnabled = features ? features.loop : !backingDraft;
  const showTasks =
    input.session === null ||
    isOrch ||
    input.hasWorkspaceUrlTicket ||
    (harnessOn && (tasksEnabled || (loopEnabled && backingDraft)));
  const showTicket =
    Boolean(input.inAdHocTicketLink) ||
    (input.activeTicketSlug !== null && !backingDraft && (harnessOn || input.hasWorkspaceUrlTicket));
  return { harnessOn, showTasks, showTicket };
}

// ── Compact icon-only subbar Harness button ─────────────────────────────────

export type HarnessPillState = "off" | "on" | "workspace" | "shell";

export interface HarnessPillModel {
  state: HarnessPillState;
  label: string;
  title: string;
}

/**
 * Build the subbar Harness icon button model for `session`, or null when the
 * button should be hidden (no session selected, orchestrator, or host-auth).
 */
export function harnessPillModel(
  session: Pick<ChromeSessionSummary, "harnessStatus" | "toolReadiness" | "ticketSlug" | "kind" | "harness" | "role"> | null,
): HarnessPillModel | null {
  if (!session || isOrchestratorSession(session) || isHostAuthSession(session)) return null;
  const status = effectiveHarnessStatus(session);
  if (status === "workspace") {
    return {
      state: "workspace",
      label: "Harness: Workspace",
      title: "Harness: Workspace — click to configure",
    };
  }
  if (status === "adopted") {
    return {
      state: "on",
      label: "Harness: On",
      title: "Harness: On — click to configure",
    };
  }
  if (isPlainShellSession(session) || session.toolReadiness === "shell") {
    return {
      state: "shell",
      label: "Shell terminal",
      title: "Shell terminal — click for details",
    };
  }
  return {
    state: "off",
    label: "Harness: Off",
    title: "Harness: Off — click to configure",
  };
}

/** 14×14 outline plug (Harness: Off). */
const PLUG_OFF_ICON_SVG = html`<svg class="harness-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M9.1 3.1 7.3 4.9M10.9 4.9 9.1 6.7M6 4l4 4-1.2 1.2a2.83 2.83 0 0 1-4-4L6 4ZM4.8 9.2 2.5 11.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** 14×14 active plug with subtle body fill (Harness: On). */
const PLUG_ON_ICON_SVG = html`<svg class="harness-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M6 4l4 4-1.2 1.2a2.83 2.83 0 0 1-4-4L6 4Z" fill="currentColor" fill-opacity="0.22"/><path d="M9.1 3.1 7.3 4.9M10.9 4.9 9.1 6.7M6 4l4 4-1.2 1.2a2.83 2.83 0 0 1-4-4L6 4ZM4.8 9.2 2.5 11.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** 14×14 Sea Chart anchor icon (Harness: Workspace). */
const WORKSPACE_ICON_SVG = html`<svg class="harness-icon harness-icon-workspace" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="7" cy="3.1" r="1.4" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.5v7.4M4.6 6.3h4.8M2.8 8.2a4.2 4.2 0 0 0 8.4 0" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** 14×14 bare shell prompt icon (`>_`). */
const SHELL_ICON_SVG = html`<svg class="harness-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2.6 4.6 5.6 7l-3 2.4M6.8 9.6h4.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Render the compact icon-only subbar Harness button, or `""` when hidden. Pure. */
export function harnessPillHtml(model: HarnessPillModel | null, expanded = false): string {
  if (!model) return "";
  const icon =
    model.state === "workspace"
      ? WORKSPACE_ICON_SVG
      : model.state === "on"
        ? PLUG_ON_ICON_SVG
        : model.state === "shell"
          ? SHELL_ICON_SVG
          : PLUG_OFF_ICON_SVG;
  const dot = model.state === "on" ? html`<span class="harness-pill-dot" aria-hidden="true"></span>` : null;
  return html`<button type="button" class="harness-pill" data-harness-toggle data-harness-state="${model.state}" title="${model.title}" aria-label="${model.label}" aria-haspopup="dialog" aria-expanded="${String(expanded)}">${icon}${dot}</button>`.text;
}

// ── Unified Harness Configuration Popover ───────────────────────────────────

export type HarnessConfigStatus = "off" | "adopted" | "workspace" | "shell";
export type HarnessModalMode = "enable" | "disable" | "workspace";

export interface HarnessModalBriefNote {
  tone: "sent" | "blocked" | "error";
  text: string;
}

export interface HarnessModalModel {
  status: HarnessConfigStatus;
  mode: HarnessModalMode;
  sessionKey: string;
  sessionTitle: string;
  harness: ChromeSessionSummary["harness"];
  backend: ChromeSessionSummary["backend"];
  terminalAddress: string | null;
  toolReadiness: ChromeToolReadiness;
  ticketSlug: string | null;
  project?: string | null;
  /** True when `ticketSlug` is an internal backing draft (hidden from header chip & copy). */
  isDraft?: boolean;
  /** Active (when attached) or pending pre-attach (when off) per-session feature flags. */
  features: HarnessFeatures;
  /** Global Tier 1 telemetry settings (`welcome.telemetry` / `telemetry.updated`). */
  telemetry?: ChromeTelemetrySettings | null;
  /** Active browser tab Browser Control toggle state (`browserControlToggleView`). */
  browserControl: BrowserControlToggleView;
  /** Feature currently awaiting `SESSION_CONFIGURE_RESULT`, if any. */
  savingFeature?: HarnessFeatureKey | null;
  /** True while awaiting Chrome's host permission prompt for Browser Control. */
  browserBusy?: boolean;
  firstTaskDraft: string;
  /** Whether clicking Attach harness also sends the CLI command guide (`off` + `cli` terminals). */
  briefOnAttach?: boolean;
  busy: boolean;
  briefSending?: boolean;
  briefNote?: HarnessModalBriefNote | null;
  /** Inline `Turn into ticket` project picker state inside the popover (works even on workspace URL tabs). */
  promoteOpen?: boolean;
  promoteProject?: string | null;
  promoteBusy?: boolean;
  /** Sorted registered project names for the inline promote picker. */
  projects?: readonly string[];
  connected: boolean;
  error: string | null;
}

/** Unified popover status for `session`. */
export function harnessConfigStatusFor(
  session: Pick<ChromeSessionSummary, "harnessStatus" | "toolReadiness" | "ticketSlug" | "kind" | "harness">,
): HarnessConfigStatus {
  const status = effectiveHarnessStatus(session);
  if (status === "workspace") return "workspace";
  if (status === "adopted") return "adopted";
  if (isPlainShellSession(session) || session.toolReadiness === "shell") return "shell";
  return "off";
}

/** Legacy modal mode mapped from `session` status (`enable` | `disable` | `workspace`). */
export function harnessModalModeFor(
  session: Pick<ChromeSessionSummary, "harnessStatus" | "ticketSlug">,
): HarnessModalMode {
  const status = effectiveHarnessStatus(session);
  if (status === "workspace") return "workspace";
  if (status === "adopted") return "disable";
  return "enable";
}

/** Minimal popover controller state needed to reconcile a live session list against an open popover. */
export interface HarnessModalSnapshotState {
  mode: HarnessModalMode;
  sessionKey: string;
  sessionSnapshot: ChromeSessionSummary;
  busy: boolean;
}

export type HarnessModalResolution =
  | { action: "render"; session: ChromeSessionSummary }
  | { action: "close" };

/**
 * Reconcile an open Harness Configuration popover against the latest live
 * `sessions`:
 *
 * - Keeps the unified popover smoothly open across `hc:t5 <-> run:9`,
 *   `tmux:%12 <-> run:14`, `off -> adopted`, and `adopted -> workspace`
 *   transitions on the same terminal.
 * - While `busy` (attach/detach/promote in flight): falls back to
 *   `sessionSnapshot` if the terminal temporarily vanishes so in-flight
 *   responses and errors are always surfaced cleanly.
 * - While idle (`!busy`): closes ONLY if the session disappears completely.
 */
export function resolveHarnessModalSession(
  modal: HarnessModalSnapshotState,
  sessions: readonly ChromeSessionSummary[],
): HarnessModalResolution {
  const byKey = sessions.find((s) => s.key === modal.sessionKey) ?? null;
  if (byKey) return { action: "render", session: byKey };
  const snap = modal.sessionSnapshot;
  const byTerminal = snap.terminalAddress
    ? sessions.find((s) => s.backend === snap.backend && s.terminalAddress === snap.terminalAddress) ?? null
    : null;
  if (byTerminal) return { action: "render", session: byTerminal };
  if (modal.busy) return { action: "render", session: snap };
  return { action: "close" };
}

/** Honest caption for the Telemetry / Insights switch reflecting session state, project exclusion, and global toggle. */
export function telemetryFeatureCaption(
  checked: boolean,
  telemetry: ChromeTelemetrySettings | null | undefined,
  project: string | null | undefined,
  isShell = false,
): string {
  if (isShell) return "Records tool calls & attention spans for Insights";
  if (!checked) return "Paused for this session — excluded from Insights";
  const cleanProject = project?.trim() || "";
  if (cleanProject && telemetry?.excludedProjects?.includes(cleanProject)) {
    return `Excluded by project settings (${cleanProject})`;
  }
  if (telemetry && !telemetry.enabled) {
    return "Tool calls off globally; records attention spans here";
  }
  return "Records tool calls & attention spans for Insights";
}

/** Build a unified Harness Configuration popover model from a live session and UI state. Pure. */
export function harnessModalModelFromSession(
  session: ChromeSessionSummary,
  ui: {
    mode?: HarnessModalMode;
    firstTaskDraft: string;
    briefOnAttach?: boolean | null;
    busy: boolean;
    connected: boolean;
    error: string | null;
    isDraft?: boolean;
    pendingFeatures?: HarnessFeatures;
    telemetry?: ChromeTelemetrySettings | null;
    activeTabAccess?: AgentAccessState | null;
    activeTabUrl?: string | null;
    savingFeature?: HarnessFeatureKey | null;
    browserBusy?: boolean;
    briefSending?: boolean;
    briefNote?: HarnessModalBriefNote | null;
    promoteOpen?: boolean;
    promoteProject?: string | null;
    promoteBusy?: boolean;
    projects?: readonly string[];
  },
): HarnessModalModel {
  const status = harnessConfigStatusFor(session);
  const toolReadiness = effectiveToolReadiness(session);
  const isDraft = ui.isDraft === true;
  const features: HarnessFeatures =
    status === "shell"
      ? { tasks: false, loop: false, telemetry: false }
      : status === "off"
        ? (ui.pendingFeatures ?? defaultHarnessFeatures({ isDraft: true }))
        : effectiveSessionFeatures(session, { isDraft });
  return {
    status,
    mode: ui.mode ?? harnessModalModeFor(session),
    sessionKey: session.key,
    sessionTitle: sessionTitle(session),
    harness: session.harness,
    backend: session.backend,
    terminalAddress: sessionAddress(session),
    toolReadiness,
    ticketSlug: session.ticketSlug,
    project: session.project ?? null,
    isDraft,
    features,
    telemetry: ui.telemetry ?? null,
    browserControl: browserControlToggleView(ui.activeTabAccess ?? null, ui.activeTabUrl ?? null),
    savingFeature: ui.savingFeature ?? null,
    browserBusy: ui.browserBusy === true,
    firstTaskDraft: ui.firstTaskDraft,
    briefOnAttach: ui.briefOnAttach ?? (status === "off" && toolReadiness === "cli"),
    busy: ui.busy,
    briefSending: ui.briefSending === true,
    briefNote: ui.briefNote ?? null,
    promoteOpen: ui.promoteOpen === true,
    promoteProject: ui.promoteProject ?? null,
    promoteBusy: ui.promoteBusy === true,
    projects: ui.projects ?? [],
    connected: ui.connected,
    error: ui.error,
  };
}

function sessionChipText(m: Pick<HarnessModalModel, "harness" | "backend" | "terminalAddress">): string {
  const where = m.terminalAddress ? `${m.backend}:${m.terminalAddress}` : m.backend;
  return `${m.harness} · ${where}`;
}

const STATUS_PILL_LABELS: Readonly<Record<HarnessConfigStatus, string>> = {
  off: "Off",
  adopted: "Attached",
  workspace: "Workspace",
  shell: "Shell",
};

function modalHeader(m: HarnessModalModel): Html {
  const chip = sessionChipText(m);
  const showTicketChip = Boolean(m.ticketSlug && !m.isDraft);
  return html`<header class="hm-head">
    <div class="hm-head-main">
      <div class="hm-title-row">
        <h2 class="hm-title" id="hm-dialog-title">Harness configuration</h2>
        <span class="hm-status-pill" data-harness-status-pill="${m.status}">${STATUS_PILL_LABELS[m.status]}</span>
      </div>
      <div class="hm-session-row">
        <span class="hm-session-name" title="${m.sessionTitle}">${m.sessionTitle}</span>
        <span class="hm-chip">${chip}</span>
        ${showTicketChip && html`<span class="hm-ticket-chip">${m.ticketSlug}</span>`}
      </div>
    </div>
    <button type="button" class="icon-btn hm-close" data-harness-modal-close aria-label="Close" title="Close (Esc)"${disabledIf(m.busy || m.promoteBusy === true || m.savingFeature != null || m.browserBusy === true)}>×</button>
  </header>`;
}

function briefNoteHtml(note: HarnessModalBriefNote | null | undefined): Html | null {
  if (!note) return null;
  return html`<p class="hm-brief-note" data-harness-brief-note data-tone="${note.tone}" role="${note.tone === "sent" ? "status" : "alert"}">${note.text}</p>`;
}

function readinessStripHtml(m: HarnessModalModel): Html {
  if (m.status === "shell" || m.toolReadiness === "shell") {
    return html`<div class="hm-readiness" data-readiness="shell">
      <div class="hm-readiness-head"><span class="hm-readiness-dot" aria-hidden="true"></span><span class="hm-readiness-badge">Shell terminal</span></div>
      <p class="hm-readiness-copy">cuddy attaches to running AI agent CLIs (Claude, Codex, Antigravity, or Pi), not bare shells. Launch an agent in this terminal first.</p>
    </div>`;
  }
  if (m.toolReadiness === "native") {
    const inline =
      m.features.tasks && m.features.loop
        ? html`Direct <code>task_*</code> &amp; <code>loop_*</code> tools`
        : m.features.tasks
          ? html`Direct <code>task_*</code> tools`
          : m.features.loop
            ? html`Direct <code>loop_*</code> tools`
            : html`All session tools paused`;
    return html`<div class="hm-readiness" data-readiness="native">
      <div class="hm-readiness-head">
        <span class="hm-readiness-dot" aria-hidden="true"></span>
        <span class="hm-readiness-badge">Tools wired</span>
        <span class="hm-readiness-inline">${inline}</span>
      </div>
    </div>`;
  }
  const attached = m.status === "adopted" || m.status === "workspace";
  const canBriefFeatures = m.features.tasks || m.features.loop;
  const showBriefActions = attached && Boolean(m.ticketSlug) && canBriefFeatures;
  const locked = m.busy || m.promoteBusy === true || m.savingFeature != null;
  const briefDisabled = locked || m.briefSending === true || !m.connected;
  return html`<div class="hm-readiness" data-readiness="cli">
    <div class="hm-readiness-head">
      <span class="hm-readiness-dot" aria-hidden="true"></span>
      <span class="hm-readiness-badge">CLI mode</span>
      ${showBriefActions
        ? html`<span class="hm-readiness-actions"><button type="button" class="btn xs ghost" data-harness-brief-send title="Send a short command guide to this terminal so the agent knows how to use enabled tools"${disabledIf(briefDisabled)}>${m.briefSending ? "Sending…" : "Tell agent"}</button><button type="button" class="btn xs ghost" data-harness-brief-copy title="Copy the command guide to clipboard"${disabledIf(locked)}>Copy</button></span>`
        : html`<span class="hm-readiness-inline">${attached ? "Enable Tasks & Pins or Dev Loop to share commands" : "No restart needed — agent uses cuddy commands"}</span>`}
    </div>
    ${briefNoteHtml(m.briefNote)}
  </div>`;
}

function featureSwitchRowHtml(opts: {
  attr: Html;
  label: Html | string;
  caption: string;
  checked: boolean;
  disabled: boolean;
  saving?: boolean;
  ariaLabel: string;
  rowData?: Html;
}): Html {
  return html`<div class="hm-feature-row"${opts.rowData ?? null}${opts.disabled ? html` data-disabled="true"` : null}>
    <div class="hm-feature-info">
      <span class="hm-feature-label">${opts.label}</span>
      <span class="hm-feature-caption">${opts.caption}</span>
    </div>
    <button type="button" class="agent-switch hm-switch" role="switch" aria-checked="${String(opts.checked)}" aria-label="${opts.ariaLabel}"${opts.attr}${opts.saving ? html` data-saving="true"` : null}${disabledIf(opts.disabled)}><span class="agent-switch-track" aria-hidden="true"><span class="agent-switch-thumb"></span></span></button>
  </div>`;
}

function featuresGroupHtml(m: HarnessModalModel): Html {
  const isShell = m.status === "shell";
  const featureLocked = isShell || !m.connected || m.busy || m.promoteBusy === true;
  const anySaving = m.savingFeature != null;
  const bc = m.browserControl;
  const browserDisabled = !bc.eligible || !m.connected || m.browserBusy === true || m.busy || m.promoteBusy === true || anySaving;
  const browserLabel: Html | string = bc.host
    ? html`Browser Control <span class="hm-feature-host" title="${bc.host}">· ${bc.host}</span>`
    : "Browser Control";
  const browserCaption = m.browserBusy
    ? "Waiting for Chrome permission…"
    : bc.eligible
      ? bc.status
      : (bc.note ?? bc.status);

  return html`<div class="hm-features" role="group" aria-label="Harness features">
    ${featureSwitchRowHtml({
      attr: html` data-harness-feature="tasks"`,
      label: "Tasks & Pins",
      caption: m.savingFeature === "tasks" ? "Saving…" : "Tasks board, page pins, task_* & annotation_* tools",
      checked: isShell ? false : m.features.tasks,
      disabled: featureLocked || anySaving,
      saving: m.savingFeature === "tasks",
      ariaLabel: "Tasks & Pins",
    })}
    ${featureSwitchRowHtml({
      attr: html` data-harness-feature="loop"`,
      label: "Dev Loop",
      caption: m.savingFeature === "loop" ? "Saving…" : "Dev loop strip & loop_* tools",
      checked: isShell ? false : m.features.loop,
      disabled: featureLocked || anySaving,
      saving: m.savingFeature === "loop",
      ariaLabel: "Dev Loop",
    })}
    ${featureSwitchRowHtml({
      attr: html` data-harness-browser-access`,
      label: browserLabel,
      caption: browserCaption,
      checked: bc.checked,
      disabled: browserDisabled,
      saving: m.browserBusy === true,
      ariaLabel: bc.host ? `Browser Control for ${bc.host}` : "Browser Control",
      rowData: html` data-browser-eligible="${String(bc.eligible)}"`,
    })}
    ${featureSwitchRowHtml({
      attr: html` data-harness-feature="telemetry"`,
      label: "Telemetry / Insights",
      caption:
        m.savingFeature === "telemetry"
          ? "Saving…"
          : telemetryFeatureCaption(isShell ? false : m.features.telemetry, m.telemetry, m.project, isShell),
      checked: isShell ? false : m.features.telemetry,
      disabled: featureLocked || anySaving,
      saving: m.savingFeature === "telemetry",
      ariaLabel: "Telemetry / Insights",
    })}
  </div>`;
}

function modalPromotePickerHtml(m: HarnessModalModel): Html {
  const projects = m.projects ?? [];
  const locked = m.busy || m.promoteBusy === true;
  if (projects.length === 0) {
    return html`<div class="hm-promote-picker" data-harness-promote-picker role="group" aria-label="Turn chat into a tracked ticket">
      <div class="draft-picker">
        <p class="draft-note" data-harness-no-projects>No registered project to promote it into: add one with <code>cuddy projects add &lt;path&gt;</code>.</p>
        <button type="button" class="btn sm ghost" data-harness-promote-cancel${disabledIf(locked)}>Cancel</button>
      </div>
    </div>`;
  }
  const pick = m.promoteProject && projects.includes(m.promoteProject) ? m.promoteProject : projects[0]!;
  const promoteDisabled = locked || !m.connected;
  return html`<div class="hm-promote-picker" data-harness-promote-picker role="group" aria-label="Turn chat into a tracked ticket">
    <div class="draft-picker">
      <select class="tb-input draft-picker-select" data-harness-promote-project aria-label="Project"${disabledIf(promoteDisabled)}>${projects.map(
        (p) => html`<option value="${p}"${p === pick ? html` selected` : null}>${p}</option>`,
      )}</select>
      <button type="button" class="btn sm" data-harness-promote-confirm${disabledIf(promoteDisabled)}>${m.promoteBusy ? "Promoting…" : "Promote"}</button>
      <button type="button" class="btn sm ghost" data-harness-promote-cancel${disabledIf(locked)}>Cancel</button>
    </div>
  </div>`;
}

function sessionActionsFooterHtml(m: HarnessModalModel): Html {
  if (m.status === "off") {
    const canConfirm = !m.busy && m.connected;
    const showBriefOpt = m.toolReadiness === "cli" && (m.features.tasks || m.features.loop);
    const briefChecked = m.briefOnAttach !== false;
    return html`<form class="hm-attach-form" data-harness-enable-form>
      <p class="hm-guarantee">Never edits your global Claude, Codex, Antigravity, or Pi config files. Never kills or restarts this terminal.</p>
      ${m.features.tasks &&
      html`<input type="text" class="tb-input hm-first-task" data-harness-first-task value="${m.firstTaskDraft}" placeholder="Optional first task…" aria-label="Optional first task" autocomplete="off"${disabledIf(m.busy || !m.connected)} />`}
      ${showBriefOpt &&
      html`<label class="hm-brief-opt"><input type="checkbox" data-harness-brief-on-attach${briefChecked ? html` checked` : null}${disabledIf(m.busy || !m.connected)} /><span>Tell agent about enabled tools on attach</span></label>`}
      <footer class="hm-actions">
        <button type="submit" class="btn sm hm-confirm" data-harness-confirm-enable${disabledIf(!canConfirm)}>${m.busy ? "Attaching…" : "Attach harness"}</button>
      </footer>
    </form>`;
  }

  if (m.status === "adopted") {
    const locked = m.busy || m.promoteBusy === true || m.savingFeature != null;
    const disableBusy = m.busy && !m.promoteBusy;
    const showPromote = m.isDraft === true && Boolean(m.ticketSlug);
    const note = m.isDraft
      ? "Terminal keeps running untouched; tasks stay saved."
      : "Terminal keeps running untouched; ticket and tasks stay saved.";
    return html`${showPromote &&
      html`<div class="hm-escalate" data-harness-tools>
        <span class="hm-escalate-copy">Move this chat into a project backlog &amp; unlock workspaces.</span>
        <button type="button" class="btn xs ghost hm-turn-ticket" data-harness-turn-into-ticket aria-expanded="${String(Boolean(m.promoteOpen))}" title="Promote this chat and its tasks into a tracked project ticket"${disabledIf(locked || !m.connected)}>Turn into ticket…</button>
      </div>`}
      ${showPromote && m.promoteOpen && modalPromotePickerHtml(m)}
      <footer class="hm-footer">
        <span class="hm-footer-note">${note}</span>
        <button type="button" class="btn xs hm-detach-btn" data-harness-confirm-disable${disabledIf(locked || !m.connected)}>${disableBusy ? "Detaching…" : "Detach harness"}</button>
      </footer>`;
  }

  if (m.status === "workspace") {
    return html`<footer class="hm-footer">
      <span class="hm-footer-note">Managed by workspace — stays connected automatically.</span>
    </footer>`;
  }

  return html`<footer class="hm-footer">
    <span class="hm-footer-note">Start an agent CLI in this terminal to configure harness features.</span>
  </footer>`;
}

/** Render the unified anchored Harness Configuration popover. Pure. */
export function harnessModalHtml(m: HarnessModalModel): string {
  return html`<div class="hm-popover-wrap" data-harness-popover>
  <div class="hm-dialog" role="dialog" aria-labelledby="hm-dialog-title" tabindex="-1" data-harness-dialog data-status="${m.status}" data-mode="${m.mode}" data-session="${m.sessionKey}">
    ${modalHeader(m)}
    <div class="hm-body">
      ${readinessStripHtml(m)}
      ${featuresGroupHtml(m)}
      ${m.error && html`<p class="hm-error" role="alert">${m.error}</p>`}
      ${sessionActionsFooterHtml(m)}
    </div>
  </div>
</div>`.text;
}

/** Higher-z overlays (screenshot lightbox, panel annotator) that take Escape precedence above lower overlays (Harness Popover, Session Menu). */
export const HIGHER_OVERLAY_SELECTOR =
  ".shot-lightbox:not([hidden]), [data-lightbox]:not([hidden]), .lightbox:not([hidden]), .__cuddy-pa-layer";

const MODAL_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  'input:not(:disabled):not([type="hidden"])',
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/** Return visible, enabled focusable controls inside `dialog` in DOM order. */
export function modalFocusableElements(dialog: ParentNode): HTMLElement[] {
  const nodes = Array.from(dialog.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hidden) return false;
    if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
    if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
    return true;
  });
}

export interface HarnessModalKeydownEvent {
  key: string;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

export interface HarnessModalKeydownContext {
  dialog: HTMLElement | null;
  busy: boolean;
  doc: Pick<Document, "activeElement" | "querySelector">;
  close: () => void;
}

/**
 * Capture-phase keyboard handler for the open Harness Configuration popover:
 * - Yields to higher-z overlays (e.g. screenshot lightbox, panel annotator) or already-handled events.
 * - Handles Escape (closing when idle, always stopping propagation so lower layers like File Drawer never react).
 * - Traps Tab / Shift+Tab strictly inside `dialog` (falling back to `dialog.focus()` when all controls are disabled while busy).
 */
export function handleHarnessModalKeydown(e: HarnessModalKeydownEvent, ctx: HarnessModalKeydownContext): boolean {
  if (!ctx.dialog) return false;
  if (e.defaultPrevented) return false;
  if (ctx.doc.querySelector(HIGHER_OVERLAY_SELECTOR)) return false;

  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    if (!ctx.busy) ctx.close();
    return true;
  }

  if (e.key === "Tab") {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    const focusables = modalFocusableElements(ctx.dialog);
    if (focusables.length === 0) {
      ctx.dialog.focus();
      return true;
    }
    const active = ctx.doc.activeElement as HTMLElement | null;
    const idx = active ? focusables.indexOf(active) : -1;
    const next = e.shiftKey
      ? idx <= 0
        ? focusables[focusables.length - 1]
        : focusables[idx - 1]
      : idx < 0 || idx >= focusables.length - 1
        ? focusables[0]
        : focusables[idx + 1];
    next?.focus();
    return true;
  }

  return false;
}
