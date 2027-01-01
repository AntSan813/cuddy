/**
 * Full-tab Settings (app.html#/settings): Platform Config (~/.cuddy/config.yaml),
 * File-Only Security Boundaries, Projects & cuddy.yaml Editor, and strictly
 * on-demand Live Doctor. Pure TypeScript with zero DOM or Node/Bun imports;
 * every rendered string is escaped through `html`.
 */
import {
  doctorFixParts,
  sortDoctorChecks,
  type ChromeDoctorCheck,
  type ChromeDoctorCheckState,
  type ChromeDoctorSnapshot,
  type ChromeProjectConfigSummary,
  type ChromeProjectServiceSummary,
  type ChromeProjectWorkspaceEntry,
  type ChromeSelectableBackend,
  type ChromeSettingsProject,
  type ChromeUserConfigState,
} from "../../src/core/chrome-protocol";
import { formatWhen } from "../../src/core/when";
import { cls, html, type Html } from "../../src/web/html";
import { formatDurationMs } from "./insights-view";

// ── State model ─────────────────────────────────────────────────────────────

export type SettingsSubTab = "config" | "projects" | "doctor";

export const SETTINGS_SUB_TABS: readonly { id: SettingsSubTab; label: string }[] = [
  { id: "config", label: "Config" },
  { id: "projects", label: "Projects" },
  { id: "doctor", label: "Doctor" },
];

export type AsyncLoad<T> =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ok"; data: T };

export interface ConfigDraft {
  org: string;
  base_domain: string;
  min_free_memory_mb: string;
  quiet_nudges: boolean;
}

export interface FieldError {
  message: string;
  field: string | null;
  code?: string;
}

export interface AddProjectDraft {
  open: boolean;
  source: string;
  name: string;
  dir: string;
  saving: boolean;
  error: FieldError | null;
}

export interface EditProjectDraft {
  project: string;
  name: string;
  repo: string;
  saving: boolean;
  error: FieldError | null;
}

export interface ProjectEditNotice {
  project: string;
  tone: "info" | "warn";
  message: string;
}

export interface YamlConflict {
  error: string;
  currentText?: string;
  currentWas?: string;
}

export interface YamlEditorState {
  sessionId: number;
  project: string;
  loading: boolean;
  loadError: string | null;
  repo: string;
  path: string;
  exists: boolean;
  baseText: string;
  draftText: string;
  was: string | null;
  parsed: ChromeProjectConfigSummary | null;
  parseError: string | null;
  refused: string | null;
  saving: boolean;
  saveError: string | null;
  conflict: YamlConflict | null;
}

export interface SettingsPlatformState {
  tab: SettingsSubTab;
  configLoad: AsyncLoad<ChromeUserConfigState>;
  configRefreshing: boolean;
  configDraft: ConfigDraft | null;
  configSaving: boolean;
  configError: FieldError | null;
  configNotice: string | null;
  projectsLoad: AsyncLoad<ChromeSettingsProject[]>;
  projectsRefreshing: boolean;
  addProject: AddProjectDraft;
  editProject: EditProjectDraft | null;
  projectEditNotice: ProjectEditNotice | null;
  archivingProject: string | null;
  archivedOpen: boolean;
  expandedWorkspaces: readonly string[];
  yamlEditor: YamlEditorState | null;
  /** Strictly on-demand: stays idle until the user opens Doctor or clicks Run/Re-run. */
  doctorLoad: AsyncLoad<ChromeDoctorSnapshot>;
  doctorRefreshing: boolean;
  copiedFixKey: string | null;
}

export const EMPTY_ADD_PROJECT: AddProjectDraft = {
  open: false,
  source: "",
  name: "",
  dir: "",
  saving: false,
  error: null,
};

export function createInitialSettingsPlatformState(tab: SettingsSubTab = "config"): SettingsPlatformState {
  return {
    tab,
    configLoad: { state: "idle" },
    configRefreshing: false,
    configDraft: null,
    configSaving: false,
    configError: null,
    configNotice: null,
    projectsLoad: { state: "idle" },
    projectsRefreshing: false,
    addProject: { ...EMPTY_ADD_PROJECT },
    editProject: null,
    projectEditNotice: null,
    archivingProject: null,
    archivedOpen: false,
    expandedWorkspaces: [],
    yamlEditor: null,
    doctorLoad: { state: "idle" },
    doctorRefreshing: false,
    copiedFixKey: null,
  };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

export function configDraftFromState(state: ChromeUserConfigState): ConfigDraft {
  return {
    org: state.config.org,
    base_domain: state.config.base_domain,
    min_free_memory_mb: String(state.config.min_free_memory_mb),
    quiet_nudges: state.config.quiet_nudges,
  };
}

/** True when any editable Platform Config field differs from the loaded server value. */
export function isConfigDraftDirty(state: ChromeUserConfigState, draft: ConfigDraft | null): boolean {
  if (!draft) return false;
  return (
    draft.org.trim() !== state.config.org ||
    draft.base_domain.trim() !== state.config.base_domain ||
    draft.min_free_memory_mb.trim() !== String(state.config.min_free_memory_mb) ||
    draft.quiet_nudges !== state.config.quiet_nudges
  );
}

/** Build the minimal `settings.config.set` updates object, or return a client-side field error for non-integer memory values. */
export function buildConfigUpdates(
  state: ChromeUserConfigState,
  draft: ConfigDraft,
): { ok: true; updates: Record<string, unknown> } | { ok: false; field: string; error: string } {
  const updates: Record<string, unknown> = {};
  const org = draft.org.trim();
  if (org !== state.config.org) updates.org = org;
  const baseDomain = draft.base_domain.trim();
  if (baseDomain !== state.config.base_domain) updates.base_domain = baseDomain;
  const rawMem = draft.min_free_memory_mb.trim();
  if (rawMem !== String(state.config.min_free_memory_mb)) {
    if (!/^\d+$/.test(rawMem)) {
      return {
        ok: false,
        field: "min_free_memory_mb",
        error: "Minimum free memory must be a whole number of MB, 0 or more.",
      };
    }
    const parsed = Number(rawMem);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        field: "min_free_memory_mb",
        error: "Minimum free memory must be a whole number of MB, 0 or more.",
      };
    }
    updates.min_free_memory_mb = parsed;
  }
  if (draft.quiet_nudges !== state.config.quiet_nudges) updates.quiet_nudges = draft.quiet_nudges;
  return { ok: true, updates };
}

export function isEditProjectDirty(project: ChromeSettingsProject, draft: EditProjectDraft | null): boolean {
  if (!draft || draft.project !== project.name) return false;
  const nextName = draft.name.trim();
  const nextRepo = draft.repo.trim();
  return (nextName !== "" && nextName !== project.name) || (nextRepo !== "" && nextRepo !== project.repo);
}

export function isYamlEditorDirty(editor: YamlEditorState | null): boolean {
  if (!editor || editor.loading || editor.loadError !== null) return false;
  if (!editor.exists) return editor.draftText.trim().length > 0;
  return editor.draftText !== editor.baseText;
}

export interface NormalizedDoctorSummary {
  failed: number;
  unknown: number;
  passed: number;
  total: number;
  ok: boolean;
  label: string;
  pillText: string;
  tone: "ok" | "warn" | "bad";
}

export function normalizeDoctorSummary(snapshot: ChromeDoctorSnapshot): NormalizedDoctorSummary {
  let failed = 0;
  let unknown = 0;
  let passed = 0;
  for (const c of snapshot.checks) {
    if (c.state === "failed") failed++;
    else if (c.state === "unknown") unknown++;
    else passed++;
  }
  const total = snapshot.checks.length > 0 ? snapshot.checks.length : snapshot.summary.total;
  const f = snapshot.checks.length > 0 ? failed : snapshot.summary.failed;
  const u = snapshot.checks.length > 0 ? unknown : snapshot.summary.unknown;
  const p = snapshot.checks.length > 0 ? passed : snapshot.summary.passed;
  if (f > 0) {
    return {
      failed: f,
      unknown: u,
      passed: p,
      total,
      ok: false,
      label: f === 1 ? "1 check failed" : `${f} checks failed`,
      pillText: `${f} failed`,
      tone: "bad",
    };
  }
  if (u > 0) {
    return {
      failed: 0,
      unknown: u,
      passed: p,
      total,
      ok: true,
      label: u === 1 ? "1 check unknown" : `${u} checks unknown`,
      pillText: `${u} warn`,
      tone: "warn",
    };
  }
  return {
    failed: 0,
    unknown: 0,
    passed: p,
    total,
    ok: true,
    label: "All checks passed",
    pillText: "ok",
    tone: "ok",
  };
}

// ── Shared small helpers ────────────────────────────────────────────────────

const wsCountLabel = (n: number): string => (n === 1 ? "1 workspace" : `${n} workspaces`);

function multilineText(text: string): Html {
  const lines = text.split(/\r?\n/);
  return html`${lines.map((line, i) => html`${i > 0 && html`<br>`}${line}`)}`;
}

// ── Sub-tab navigation bar ──────────────────────────────────────────────────

export function settingsSubTabsHtml(platform: SettingsPlatformState): Html {
  const liveCount = platform.projectsLoad.state === "ok" ? platform.projectsLoad.data.filter((p) => !p.archived).length : null;
  const docSummary = platform.doctorLoad.state === "ok" ? normalizeDoctorSummary(platform.doctorLoad.data) : null;
  return html`<div class="ins-range set-tabs" role="tablist" aria-label="Settings sections">${SETTINGS_SUB_TABS.map((t) => {
    const active = platform.tab === t.id;
    const badge =
      t.id === "projects" && liveCount !== null
        ? html` <span class="set-tab-count tnum" data-set-projects-count>${String(liveCount)}</span>`
        : t.id === "doctor" && docSummary !== null
          ? html` <span class="${cls("set-tab-pill", `is-${docSummary.tone}`)}" data-set-doctor-pill>${docSummary.pillText}</span>`
          : null;
    return html`<button type="button" role="tab" id="set-tab-${t.id}" aria-controls="set-panel-${t.id}" tabindex="${active ? "0" : "-1"}" class="ins-seg set-tab" data-set-tab="${t.id}" aria-selected="${active ? "true" : "false"}">${t.label}${badge}</button>`;
  })}</div>`;
}

// ── Config sub-tab: Platform Config & File-Only Security Boundaries ─────────

function fieldErrorHtml(err: FieldError | null, field: string, attr = "data-set-field-error"): Html | null {
  if (!err || err.field !== field) return null;
  return html`<p class="set-field-err" role="alert" ${attr === "data-set-add-error" ? html`data-set-add-error="${field}"` : attr === "data-set-edit-error" ? html`data-set-edit-error="${field}"` : html`data-set-field-error="${field}"`}>${err.message}</p>`;
}

function platformConfigCardHtml(
  platform: SettingsPlatformState,
  connected: boolean,
  liveBackendId: ChromeSelectableBackend | null,
): Html {
  const load = platform.configLoad;
  const headerPath = load.state === "ok" ? html`<code class="set-path" data-set-config-path>${load.data.path}</code>` : null;
  const refreshDisabled = !connected || platform.configSaving || platform.configRefreshing || load.state === "loading";
  const refreshBtn = html`<button type="button" class="btn sm ghost" data-set-config-refresh${refreshDisabled ? html` disabled` : null}>${platform.configRefreshing ? "Refreshing…" : "Refresh"}</button>`;

  if (!connected && load.state !== "ok") {
    return html`<section class="app-card app-card-wide" data-set-config-card aria-labelledby="set-config-h">
      <div class="app-card-h"><h2 id="set-config-h">Platform config</h2><div class="set-card-h-right">${refreshBtn}</div></div>
      <p class="app-quiet">Connect to a hub to read and edit <code>~/.cuddy/config.yaml</code>.</p>
    </section>`;
  }

  if (load.state === "loading" || load.state === "idle") {
    return html`<section class="app-card app-card-wide" data-set-config-card aria-labelledby="set-config-h">
      <div class="app-card-h"><h2 id="set-config-h">Platform config</h2><div class="set-card-h-right">${refreshBtn}</div></div>
      <div class="ins-loading set-loading"><span class="ins-loading-bar" aria-hidden="true"></span><p>Reading <code>config.yaml</code> from the hub…</p></div>
    </section>`;
  }

  if (load.state === "error") {
    return html`<section class="app-card app-card-wide" data-set-config-card aria-labelledby="set-config-h">
      <div class="app-card-h"><h2 id="set-config-h">Platform config</h2><div class="set-card-h-right">${refreshBtn}</div></div>
      <div class="sv-error"><p>${load.error}</p><button type="button" class="btn sm ghost" data-set-config-retry>Retry</button></div>
    </section>`;
  }

  const cfgState = load.data;
  const draft = platform.configDraft ?? configDraftFromState(cfgState);
  const dirty = isConfigDraftDirty(cfgState, draft);
  const locked = !connected || platform.configSaving;
  const off = locked ? html` disabled` : null;
  const effectiveBackend: ChromeSelectableBackend = liveBackendId ?? cfgState.config.terminal_backend;
  const generalError =
    platform.configError && (!platform.configError.field || !["org", "base_domain", "min_free_memory_mb", "quiet_nudges"].includes(platform.configError.field))
      ? platform.configError
      : null;

  return html`<section class="app-card app-card-wide" data-set-config-card aria-labelledby="set-config-h">
    <div class="app-card-h"><h2 id="set-config-h">Platform config</h2><div class="set-card-h-right">${headerPath}${refreshBtn}</div></div>
    ${!connected && html`<p class="sv-stale">Hub is offline — reconnect to save changes.</p>`}
    <form class="set-form" data-set-config-form novalidate>
      <div class="set-fields">
        <div class="set-field">
          <label class="set-label" for="set-cfg-org">Ticket slug prefix <code class="set-key">org</code></label>
          <input type="text" id="set-cfg-org" class="set-input" data-set-config-field="org" value="${draft.org}" spellcheck="false" autocapitalize="off" autocomplete="off"${off}>
          <p class="set-help">Lowercase letters, digits, hyphens — prefixes new tickets like <code data-set-org-preview>${(draft.org.trim() || cfgState.defaults.org)}-12</code>.</p>
          ${fieldErrorHtml(platform.configError, "org")}
        </div>
        <div class="set-field">
          <label class="set-label" for="set-cfg-base-domain">Workspace base domain <code class="set-key">base_domain</code></label>
          <input type="text" id="set-cfg-base-domain" class="set-input" data-set-config-field="base_domain" value="${draft.base_domain}" spellcheck="false" autocapitalize="off" autocomplete="off"${off}>
          <p class="set-help">Caddy routes addressable services at <code>&lt;service&gt;.&lt;workspace&gt;.&lt;domain&gt;</code> (default: <code>${cfgState.defaults.base_domain}</code>).</p>
          ${fieldErrorHtml(platform.configError, "base_domain")}
        </div>
        <div class="set-field">
          <label class="set-label" for="set-cfg-mem">Memory guard (MB) <code class="set-key">min_free_memory_mb</code></label>
          <input type="text" inputmode="numeric" id="set-cfg-mem" class="set-input set-input-num" data-set-config-field="min_free_memory_mb" value="${draft.min_free_memory_mb}" spellcheck="false" autocomplete="off"${off}>
          <p class="set-help">Minimum free memory in MB required before starting agents or services. <code>0</code> disables the gate.</p>
          ${fieldErrorHtml(platform.configError, "min_free_memory_mb")}
        </div>
        <div class="set-field set-field-toggle">
          <label class="ins-switch"><input type="checkbox" role="switch" id="set-cfg-quiet" data-set-config-field="quiet_nudges"${draft.quiet_nudges ? html` checked` : null}${off}><span>Quiet nudges <code class="set-key">quiet_nudges</code></span></label>
          <p class="set-help">Suppress reminders about merged workspaces in <code>cuddy help</code> and <code>cuddy svc ps</code>.</p>
          ${fieldErrorHtml(platform.configError, "quiet_nudges")}
        </div>
        <div class="set-field set-field-wide set-backend-sync" data-set-backend-sync>
          <span class="set-label">Terminal backend <code class="set-key">terminal_backend</code></span>
          <div class="set-sync-row">
            <span class="set-pill is-ok" data-set-config-backend="${effectiveBackend}">${effectiveBackend === "tmux" ? "tmux" : "hc · Herdr Core"}</span>
            <span class="set-help">Controlled by the <b>Terminal backend</b> switch above — changes write directly to <code>config.yaml</code>.</span>
          </div>
        </div>
      </div>
      ${generalError && html`<p class="set-field-err" role="alert" data-set-config-error>${generalError.message}</p>`}
      ${platform.configNotice && html`<p class="set-notice" role="status" data-set-config-notice>${platform.configNotice}</p>`}
      <div class="set-actions">
        <button type="submit" class="btn sm" data-set-config-save${!dirty || !connected || platform.configSaving ? html` disabled` : null}>${platform.configSaving ? "Saving…" : "Save changes"}</button>
        <button type="button" class="btn sm ghost" data-set-config-reset${!dirty || platform.configSaving ? html` disabled` : null}>Reset</button>
      </div>
    </form>
    ${
      cfgState.retired.length > 0 &&
      html`<div class="set-retired" data-set-retired><span class="set-retired-tag">Retired keys</span> Still present in <code>config.yaml</code> and ignored by cuddy: ${cfgState.retired.map((k, i) => html`${i > 0 && ", "}<code>${k}</code>`)}.</div>`
    }
  </section>`;
}

function fileOnlySecurityCardHtml(cfgState: ChromeUserConfigState): Html {
  const c = cfgState.config;
  const previewPortValue = c.preview_port_invalid
    ? html`<span class="set-pill is-bad" data-set-preview-port-invalid>Invalid value in config.yaml</span>`
    : c.preview_port !== null
      ? html`<code>${String(c.preview_port)}</code>`
      : html`<span class="set-muted">Default</span>`;
  const previewDomainsValue =
    c.preview_domains.length > 0
      ? html`<span class="set-chips">${c.preview_domains.map((d) => html`<code class="set-chip">${d}</code>`)}</span>`
      : html`<span class="set-muted">None</span>`;

  return html`<section class="app-card app-card-wide set-sec-card" data-set-security-card aria-labelledby="set-sec-h">
    <div class="app-card-h">
      <h2 id="set-sec-h">File-only security boundaries</h2>
      <span class="set-lock-badge" data-set-lock-badge>Read-only · edit on disk</span>
    </div>
    <p class="set-help">These settings control device pairing, bind host, and allowed preview origins. They can only be changed by editing <code>${cfgState.path}</code> directly on disk — never over WebSocket.</p>
    <dl class="set-sec-grid">
      <div class="set-sec-item"><dt><code>require_pairing</code></dt><dd><span class="${cls("set-pill", c.require_pairing ? "is-ok" : "is-muted")}">${c.require_pairing ? "Required" : "Off"}</span></dd></div>
      <div class="set-sec-item"><dt><code>serve_host</code></dt><dd><code>${c.serve_host}</code></dd></div>
      <div class="set-sec-item"><dt><code>previews</code></dt><dd><span class="${cls("set-pill", c.previews ? "is-ok" : "is-muted")}">${c.previews ? "Enabled" : "Off"}</span></dd></div>
      <div class="set-sec-item"><dt><code>preview_domain</code></dt><dd>${c.preview_domain ? html`<code>${c.preview_domain}</code>` : html`<span class="set-muted">Not set</span>`}</dd></div>
      <div class="set-sec-item"><dt><code>preview_port</code></dt><dd>${previewPortValue}</dd></div>
      <div class="set-sec-item"><dt><code>preview_domains</code></dt><dd>${previewDomainsValue}</dd></div>
    </dl>
  </section>`;
}

export function platformConfigCardsHtml(
  platform: SettingsPlatformState,
  connected: boolean,
  liveBackendId: ChromeSelectableBackend | null = null,
): Html {
  return html`${platformConfigCardHtml(platform, connected, liveBackendId)}${
    platform.configLoad.state === "ok" && fileOnlySecurityCardHtml(platform.configLoad.data)
  }`;
}

// ── Projects sub-tab & cuddy.yaml Editor ────────────────────────────────────

function servicePillHtml(svc: ChromeProjectServiceSummary, detailed: boolean): Html {
  return html`<span class="set-svc-pill" data-set-service="${svc.name}"><b>${svc.name}</b>${
    svc.port !== null && html` <span class="tnum">:${String(svc.port)}</span>`
  }${svc.addressable && html` <span class="set-svc-web">web</span>`}${
    detailed && svc.hasHealth && html` <span class="set-svc-meta">health</span>`
  }${detailed && svc.hasInstall && html` <span class="set-svc-meta">install</span>`}${
    detailed && svc.hookCount > 0 && html` <span class="set-svc-meta">${svc.hookCount === 1 ? "1 hook" : `${svc.hookCount} hooks`}</span>`
  }${detailed && svc.dependsOn.length > 0 && html` <span class="set-svc-meta">after ${svc.dependsOn.join(", ")}</span>`}</span>`;
}

function workspaceRowHtml(ws: ChromeProjectWorkspaceEntry): Html {
  return html`<li class="set-ws-item">
    <div class="set-ws-top">
      <b class="set-ws-branch">${ws.branch}</b>
      <span class="set-pill is-muted">${ws.layout}</span>
      ${ws.ticketSlug && html`<span class="set-pill is-ok">${ws.ticketSlug}</span>`}
      <code class="set-ws-dir">${ws.dir}</code>
    </div>
    ${
      ws.repos.length > 0 &&
      html`<ul class="set-ws-repos">${ws.repos.map(
        (r) => html`<li><span class="set-ws-repo-name">${r.project}</span> <span class="set-muted">(${r.branch})</span> <code>${r.worktreeDir}</code></li>`,
      )}</ul>`
    }
  </li>`;
}

function yamlStatePillHtml(state: ChromeSettingsProject["yamlState"]): Html | null {
  if (state === null) return null;
  if (state === "ok") return html`<span class="set-pill is-ok" data-set-yaml-state="ok">cuddy.yaml ok</span>`;
  if (state === "missing") return html`<span class="set-pill is-muted" data-set-yaml-state="missing">no cuddy.yaml</span>`;
  if (state === "invalid") return html`<span class="set-pill is-warn" data-set-yaml-state="invalid">cuddy.yaml invalid</span>`;
  return html`<span class="set-pill is-bad" data-set-yaml-state="refused">cuddy.yaml refused</span>`;
}

function yamlEditorPanelHtml(editor: YamlEditorState, connected: boolean): Html {
  const dirty = isYamlEditorDirty(editor);
  const canRevert = !editor.saving && editor.draftText !== editor.baseText;
  const saveLabel = editor.saving ? "Saving…" : editor.exists ? "Save cuddy.yaml" : "Create cuddy.yaml";

  return html`<section class="set-yaml-panel" data-set-yaml-editor="${editor.project}" aria-label="cuddy.yaml editor for ${editor.project}">
    <div class="set-yaml-head">
      <div class="set-yaml-title">
        <strong>cuddy.yaml</strong>
        <span class="set-muted">· ${editor.project}</span>
        <span class="set-pill is-warn" data-set-yaml-dirty${dirty ? null : html` hidden`}>Unsaved</span>
      </div>
      ${editor.path && html`<code class="set-yaml-path" data-set-yaml-path>${editor.path}</code>`}
      <button type="button" class="btn xs ghost" data-set-yaml-close>Close</button>
    </div>
    ${
      editor.loading
        ? html`<div class="ins-loading set-loading"><span class="ins-loading-bar" aria-hidden="true"></span><p>Reading <code>cuddy.yaml</code>…</p></div>`
        : editor.loadError
          ? html`<div class="sv-error"><p>${editor.loadError}</p></div>`
          : html`
              ${
                !editor.exists &&
                html`<div class="set-yaml-banner is-create" data-set-yaml-create-banner>No <code>cuddy.yaml</code> in this repo yet — start from the suggested template below.</div>`
              }
              ${
                editor.exists &&
                editor.parsed &&
                html`<div class="set-yaml-summary" data-set-yaml-summary>
                  <span class="set-muted">Base <code>${editor.parsed.baseBranch}</code> · max ${String(editor.parsed.maxWorkspaces)} workspaces</span>
                  ${editor.parsed.services.length > 0 && html`<div class="set-services">${editor.parsed.services.map((s) => servicePillHtml(s, true))}</div>`}
                </div>`
              }
              ${
                editor.exists &&
                editor.parseError &&
                html`<div class="set-yaml-banner is-error" role="alert" data-set-yaml-parse-error><b>Invalid cuddy.yaml:</b> ${editor.parseError}</div>`
              }
              ${
                editor.refused &&
                html`<div class="set-yaml-banner is-error" role="alert" data-set-yaml-refused>${editor.refused}</div>`
              }
              ${
                editor.conflict &&
                html`<div class="set-conflict" role="alert" data-set-yaml-conflict>
                  <p class="set-conflict-title"><strong>File changed on disk</strong> — ${editor.conflict.error}</p>
                  ${
                    editor.conflict.currentText !== undefined
                      ? html`<p class="set-conflict-sub">Current contents on disk:</p><pre class="set-conflict-pre" data-set-yaml-disk-preview>${editor.conflict.currentText}</pre>`
                      : html`<p class="set-conflict-sub" data-set-yaml-disk-deleted>File was deleted on disk or is no longer readable.</p>`
                  }
                  <div class="set-actions">
                    <button type="button" class="btn sm ghost" data-set-yaml-reload${editor.saving || (!connected && editor.conflict.currentText === undefined) ? html` disabled` : null}>Reload from disk</button>
                    <button type="button" class="btn sm set-btn-warn" data-set-yaml-overwrite${!connected || editor.saving ? html` disabled` : null}>${editor.saving ? "Saving…" : "Overwrite with my text"}</button>
                  </div>
                </div>`
              }
              <textarea class="set-yaml-textarea" data-set-yaml-text spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="cuddy.yaml for ${editor.project}"${editor.saving ? html` disabled` : null}>${editor.draftText}</textarea>
              ${editor.saveError && html`<p class="set-field-err" role="alert" data-set-yaml-save-error>${editor.saveError}</p>`}
              <div class="set-actions">
                <button type="button" class="btn sm" data-set-yaml-save${!connected || editor.saving || !dirty ? html` disabled` : null}>${saveLabel}</button>
                <button type="button" class="btn sm ghost" data-set-yaml-revert${!canRevert ? html` disabled` : null}>Revert</button>
              </div>
            `
    }
  </section>`;
}

function addProjectCardHtml(platform: SettingsPlatformState, liveCount: number | null, connected: boolean): Html {
  const add = platform.addProject;
  const generalError = add.error && (!add.error.field || !["source", "name", "dir"].includes(add.error.field)) ? add.error : null;
  const off = add.saving ? html` disabled` : null;
  const projectsBusy =
    platform.projectsLoad.state === "loading" ||
    platform.projectsRefreshing ||
    add.saving ||
    platform.editProject?.saving === true ||
    platform.archivingProject !== null ||
    platform.yamlEditor?.saving === true;
  return html`<section class="app-card app-card-wide set-add-card" data-set-add-card>
    <div class="app-card-h">
      <h2>Registered projects${liveCount !== null && html` <span class="set-muted tnum">(${String(liveCount)})</span>`}</h2>
      <div class="set-card-h-right">
        <button type="button" class="btn sm ghost" data-set-projects-refresh${!connected || projectsBusy ? html` disabled` : null}>${platform.projectsRefreshing ? "Refreshing…" : "Refresh"}</button>
        <button type="button" class="btn sm${add.open ? " ghost" : ""}" data-set-add-toggle aria-expanded="${add.open ? "true" : "false"}"${(!connected && !add.open) || add.saving ? html` disabled` : null}>${add.open ? "Close" : "+ Add project"}</button>
      </div>
    </div>
    ${
      add.open &&
      html`<form class="set-form set-add-form" data-set-add-form novalidate>
        <div class="set-field">
          <label class="set-label" for="set-add-source">Git repository path or clone URL <span class="set-req">*</span></label>
          <input type="text" id="set-add-source" class="set-input" data-set-add-field="source" value="${add.source}" placeholder="/path/to/repo or https://github.com/org/repo.git" spellcheck="false" autocapitalize="off" autocomplete="off"${off}>
          <p class="set-help">A local path must already be a git repository; a URL is cloned before registering.</p>
          ${fieldErrorHtml(add.error, "source", "data-set-add-error")}
        </div>
        <div class="set-fields">
          <div class="set-field">
            <label class="set-label" for="set-add-name">Name <span class="set-muted">(optional)</span></label>
            <input type="text" id="set-add-name" class="set-input" data-set-add-field="name" value="${add.name}" placeholder="Defaults to cuddy.yaml or folder name" spellcheck="false" autocapitalize="off" autocomplete="off"${off}>
            ${fieldErrorHtml(add.error, "name", "data-set-add-error")}
          </div>
          <div class="set-field">
            <label class="set-label" for="set-add-dir">Clone directory <span class="set-muted">(optional)</span></label>
            <input type="text" id="set-add-dir" class="set-input" data-set-add-field="dir" value="${add.dir}" placeholder="Default ~/projects/<name>" spellcheck="false" autocapitalize="off" autocomplete="off"${off}>
            ${fieldErrorHtml(add.error, "dir", "data-set-add-error")}
          </div>
        </div>
        ${generalError && html`<p class="set-field-err" role="alert" data-set-add-general-error>${generalError.message}</p>`}
        <div class="set-actions">
          <button type="submit" class="btn sm" data-set-add-submit${!connected || add.saving || !add.source.trim() ? html` disabled` : null}>${add.saving ? "Cloning / adding…" : "Add project"}</button>
          <button type="button" class="btn sm ghost" data-set-add-cancel${off}>Cancel</button>
        </div>
      </form>`
    }
  </section>`;
}

function projectCardHtml(p: ChromeSettingsProject, platform: SettingsPlatformState, connected: boolean): Html {
  const editing = platform.editProject?.project === p.name ? platform.editProject : null;
  const yamlOpen = platform.yamlEditor?.project === p.name ? platform.yamlEditor : null;
  const yamlSavingHere = yamlOpen?.saving === true;
  const editSavingAny = platform.editProject?.saving === true;
  const notice = platform.projectEditNotice?.project === p.name ? platform.projectEditNotice : null;
  const archiving = platform.archivingProject === p.name;
  const archiveBusy = platform.archivingProject !== null;
  const editGeneralError =
    editing?.error && (!editing.error.field || !["name", "repo"].includes(editing.error.field)) ? editing.error : null;

  return html`<article class="app-card app-card-wide set-proj-card" data-set-project="${p.name}">
    <div class="set-proj-head">
      <div class="set-proj-title">
        <h3 class="set-proj-name">${p.name}</h3>
        ${!p.present && html`<span class="set-pill is-bad" data-set-proj-missing>Missing on disk</span>`}
        ${yamlStatePillHtml(p.yamlState)}
        <span class="set-proj-ws-count tnum">${wsCountLabel(p.workspaces)}</span>
      </div>
      <div class="set-proj-actions">
        <button type="button" class="btn sm${yamlOpen ? "" : " ghost"}" data-set-proj-yaml="${p.name}"${!connected || !p.present || yamlSavingHere ? html` disabled` : null}>${p.yamlState === "missing" ? "Create cuddy.yaml" : "Edit cuddy.yaml"}</button>
        <button type="button" class="btn sm ghost" data-set-proj-edit="${p.name}" aria-expanded="${editing ? "true" : "false"}"${!connected || yamlSavingHere || editSavingAny ? html` disabled` : null}>Edit details</button>
        <button type="button" class="btn sm ghost" data-set-proj-archive="${p.name}"${!connected || archiving || archiveBusy || yamlSavingHere ? html` disabled` : null}>${archiving ? "Archiving…" : "Archive"}</button>
      </div>
    </div>
    <p class="set-proj-path"><code>${p.repo}</code></p>
    ${
      p.yamlState === "ok" &&
      p.configSummary &&
      html`<div class="set-proj-config">
        <span class="set-muted">Base <code>${p.configSummary.baseBranch}</code> · max ${String(p.configSummary.maxWorkspaces)} workspaces${
          p.configSummary.syncFilesCount > 0 ? ` · ${p.configSummary.syncFilesCount} sync file${p.configSummary.syncFilesCount === 1 ? "" : "s"}` : ""
        }</span>
        ${p.configSummary.services.length > 0 && html`<div class="set-services">${p.configSummary.services.map((s) => servicePillHtml(s, false))}</div>`}
      </div>`
    }
    ${
      (p.yamlState === "invalid" || p.yamlState === "refused") &&
      p.yamlError &&
      html`<p class="set-yaml-hint" data-set-yaml-hint>${p.yamlError}</p>`
    }
    ${notice && html`<p class="${cls("set-edit-notice", `is-${notice.tone}`)}" role="status" data-set-edit-notice>${notice.message}</p>`}
    ${
      editing &&
      html`<form class="set-form set-edit-form" data-set-edit-form="${p.name}" novalidate>
        <div class="set-fields">
          <div class="set-field">
            <label class="set-label" for="set-edit-name">Project name</label>
            <input type="text" id="set-edit-name" class="set-input" data-set-edit-field="name" value="${editing.name}" spellcheck="false" autocapitalize="off" autocomplete="off"${editing.saving ? html` disabled` : null}>
            ${fieldErrorHtml(editing.error, "name", "data-set-edit-error")}
          </div>
          <div class="set-field">
            <label class="set-label" for="set-edit-repo">Repository path</label>
            <input type="text" id="set-edit-repo" class="set-input" data-set-edit-field="repo" value="${editing.repo}" spellcheck="false" autocapitalize="off" autocomplete="off"${editing.saving ? html` disabled` : null}>
            ${fieldErrorHtml(editing.error, "repo", "data-set-edit-error")}
          </div>
        </div>
        ${editGeneralError && html`<p class="set-field-err" role="alert" data-set-edit-general-error>${editGeneralError.message}</p>`}
        <div class="set-actions">
          <button type="submit" class="btn sm" data-set-edit-save${!connected || editing.saving || !isEditProjectDirty(p, editing) ? html` disabled` : null}>${editing.saving ? "Saving…" : "Save details"}</button>
          <button type="button" class="btn sm ghost" data-set-edit-cancel${editing.saving ? html` disabled` : null}>Cancel</button>
        </div>
      </form>`
    }
    ${
      p.workspaceRepos.length > 0 &&
      html`<details class="set-ws-fold" data-set-ws-fold="${p.name}"${platform.expandedWorkspaces.includes(p.name) ? html` open` : null}>
        <summary data-set-ws-summary="${p.name}">Workspace repos <span class="tnum">(${String(p.workspaceRepos.length)})</span></summary>
        <ul class="set-ws-list">${p.workspaceRepos.map(workspaceRowHtml)}</ul>
      </details>`
    }
    ${yamlOpen && yamlEditorPanelHtml(yamlOpen, connected)}
  </article>`;
}

export function projectsSubTabHtml(platform: SettingsPlatformState, connected: boolean): Html {
  const load = platform.projectsLoad;
  const liveCount = load.state === "ok" ? load.data.filter((p) => !p.archived).length : null;

  if (!connected && load.state !== "ok") {
    return html`<div class="set-stack">
      <section class="app-card app-card-wide"><p class="app-quiet">Connect to a hub to manage registered projects and <code>cuddy.yaml</code> files.</p></section>
    </div>`;
  }

  if (load.state === "loading" || load.state === "idle") {
    return html`<div class="set-stack">
      ${addProjectCardHtml(platform, null, connected)}
      <section class="app-card app-card-wide">
        <div class="ins-loading set-loading"><span class="ins-loading-bar" aria-hidden="true"></span><p>Loading registered projects…</p></div>
      </section>
    </div>`;
  }

  if (load.state === "error") {
    return html`<div class="set-stack">
      ${addProjectCardHtml(platform, null, connected)}
      <section class="app-card app-card-wide">
        <div class="sv-error"><p>${load.error}</p><button type="button" class="btn sm ghost" data-set-projects-retry>Retry</button></div>
      </section>
    </div>`;
  }

  const live = load.data.filter((p) => !p.archived);
  const archived = load.data.filter((p) => p.archived);
  const orphanEditor = platform.yamlEditor && !live.some((p) => p.name === platform.yamlEditor?.project) ? platform.yamlEditor : null;

  return html`<div class="set-stack" data-set-projects-tab>
    ${addProjectCardHtml(platform, liveCount, connected)}
    ${!connected && html`<p class="sv-stale">Hub is offline — reconnect to edit projects or save <code>cuddy.yaml</code>.</p>`}
    ${
      live.length === 0
        ? html`<section class="app-card app-card-wide"><p class="ins-empty">No projects registered yet. Click <b>+ Add project</b> above to register a local repo or clone one.</p></section>`
        : html`${live.map((p) => projectCardHtml(p, platform, connected))}`
    }
    ${orphanEditor && html`<section class="app-card app-card-wide">${yamlEditorPanelHtml(orphanEditor, connected)}</section>`}
    ${
      archived.length > 0 &&
      html`<details class="app-card app-card-wide set-archived-fold" data-set-archived-fold${platform.archivedOpen ? html` open` : null}>
        <summary data-set-archived-summary>Archived projects <span class="tnum">(${String(archived.length)})</span></summary>
        <ul class="set-archived-list">${archived.map((p) => {
          const busy = platform.archivingProject === p.name;
          return html`<li class="set-archived-row" data-set-archived-project="${p.name}">
            <div class="set-archived-meta">
              <b>${p.name}</b>
              <code>${p.repo}</code>
              <span class="set-muted tnum">${wsCountLabel(p.workspaces)}</span>
            </div>
            <button type="button" class="btn sm ghost" data-set-proj-unarchive="${p.name}"${!connected || busy || platform.archivingProject !== null ? html` disabled` : null}>${busy ? "Restoring…" : "Bring back"}</button>
          </li>`;
        })}</ul>
      </details>`
    }
  </div>`;
}

// ── Doctor sub-tab (strictly on-demand) ────────────────────────

const DOCTOR_BADGE_LABEL: Readonly<Record<ChromeDoctorCheckState, string>> = {
  failed: "FAIL",
  unknown: "WARN",
  passed: "PASS",
};

function doctorCheckRowHtml(check: ChromeDoctorCheck, index: number, copiedFixKey: string | null): Html {
  const fix = check.fix ? doctorFixParts(check.fix) : null;
  const fixKey = `${index}:${check.name}`;
  const copied = copiedFixKey === fixKey;
  return html`<li class="${cls("set-doc-row", `is-${check.state}`)}" data-set-doctor-check="${check.name}" data-state="${check.state}">
    <span class="${cls("set-doc-badge", `is-${check.state}`)}">${DOCTOR_BADGE_LABEL[check.state]}</span>
    <div class="set-doc-body">
      <p class="set-doc-name">${check.name}</p>
      <p class="set-doc-detail">${multilineText(check.detail)}</p>
      ${
        fix &&
        html`<div class="set-doc-fix">
          <p class="set-doc-fix-say">${multilineText(fix.say)}</p>
          ${
            fix.run &&
            html`<div class="set-doc-cmd">
              <code class="cmd" data-set-doctor-cmd>${fix.run}</code>
              <button type="button" class="${cls("btn xs ghost set-copy-btn", copied && "is-copied")}" data-set-copy-cmd="${fix.run}" data-set-copy-key="${fixKey}">${copied ? "Copied" : "Copy"}</button>
            </div>`
          }
        </div>`
      }
    </div>
  </li>`;
}

export function doctorSubTabHtml(platform: SettingsPlatformState, connected: boolean, now: number = Date.now()): Html {
  const load = platform.doctorLoad;
  const running = load.state === "loading" || platform.doctorRefreshing;
  const summary = load.state === "ok" ? normalizeDoctorSummary(load.data) : null;
  const runLabel = running ? "Running…" : load.state === "ok" ? "Re-run" : "Run checks";

  return html`<div class="set-stack" data-set-doctor-tab>
    <section class="app-card app-card-wide" data-set-doctor-card aria-labelledby="set-doc-h">
      <div class="app-card-h">
        <div class="set-doc-head-left">
          <h2 id="set-doc-h">Environment doctor</h2>
          ${
            summary &&
            html`<div class="set-doc-pills">
              ${summary.failed > 0 && html`<span class="set-pill is-bad" data-set-doctor-summary-failed>${String(summary.failed)} failed</span>`}
              ${summary.unknown > 0 && html`<span class="set-pill is-warn" data-set-doctor-summary-unknown>${String(summary.unknown)} unknown</span>`}
              ${summary.passed > 0 && html`<span class="set-pill is-ok" data-set-doctor-summary-passed>${String(summary.passed)} passed</span>`}
              ${summary.failed === 0 && summary.unknown === 0 && html`<span class="set-pill is-ok" data-set-doctor-all-ok>All checks passed</span>`}
            </div>`
          }
        </div>
        <button type="button" class="btn sm" data-set-doctor-run${!connected || running ? html` disabled` : null}>${runLabel}</button>
      </div>
      ${!connected && load.state === "ok" && html`<p class="sv-stale" data-set-doctor-offline>Hub is offline — showing the last Doctor run.</p>`}
      ${
        load.state === "ok" &&
        html`<p class="set-doc-meta" data-set-doctor-meta>Checked ${formatWhen(load.data.checkedAt, now)} · ${formatDurationMs(load.data.durationMs)} · read-only, changes nothing on disk.</p>`
      }
      ${
        !connected && load.state !== "ok"
          ? html`<p class="app-quiet">Connect to a hub to run <code>cuddy doctor</code> checks on demand.</p>`
          : load.state === "loading"
            ? html`<div class="ins-loading set-loading"><span class="ins-loading-bar" aria-hidden="true"></span><p>Running <code>cuddy doctor</code>…</p></div>`
            : load.state === "idle"
              ? html`<p class="app-quiet">Doctor checks run only when you ask and change nothing on disk. Click <b>Run checks</b> to inspect this machine.</p>`
              : load.state === "error"
                ? html`<div class="sv-error"><p>${load.error}</p><button type="button" class="btn sm ghost" data-set-doctor-run${!connected ? html` disabled` : null}>Retry</button></div>`
                : html`<ul class="set-doc-list" data-set-doctor-list${platform.doctorRefreshing ? html` aria-busy="true"` : null}>${sortDoctorChecks(load.data.checks).map((c, i) =>
                    doctorCheckRowHtml(c, i, platform.copiedFixKey),
                  )}</ul>`
      }
    </section>
  </div>`;
}
