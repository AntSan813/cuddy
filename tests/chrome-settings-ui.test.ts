/**
 * The full tab's settings: Platform Config, File-Only Security Boundaries,
 * Projects & cuddy.yaml Editor, and strictly on-demand Live Doctor in
 * `app.html#/settings`, plus textarea focus/scroll preservation in
 * `focus-keeper.ts` and MV3 `background.ts` round-trip plumbing for all 9
 * `SETTINGS_*` hub requests.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import type {
  ChromeDoctorSnapshot,
  ChromeSettingsProject,
  ChromeUserConfigState,
} from "../src/core/chrome-protocol";
import { settingsExternalRenderKey, settingsViewHtml } from "../extension/src/app-views";
import { createFocusKeeper, escapeCssAttr } from "../extension/src/focus-keeper";
import type { ExtensionStateSnapshot } from "../extension/src/messages";
import {
  buildConfigUpdates,
  configDraftFromState,
  createInitialSettingsPlatformState,
  isConfigDraftDirty,
  isEditProjectDirty,
  isYamlEditorDirty,
  normalizeDoctorSummary,
  type SettingsPlatformState,
  type YamlEditorState,
} from "../extension/src/settings-view";
import { FakeDocument, FakeElement } from "./fake-dom";

const ROOT = resolve(import.meta.dir, "..");
const NOW = 1_800_000_000_000;

const extState = (over: Partial<ExtensionStateSnapshot> = {}): ExtensionStateSnapshot =>
  ({
    connection: "connected",
    connectionError: null,
    settings: { host: "127.0.0.1", port: 8558, token: "secret-tok" },
    clientVersion: "0.2.0-beta",
    clientBuildId: "abcdef1234567",
    serverExtensionVersion: "0.2.0-beta",
    serverBuildId: "abcdef1234567",
    updateAvailable: false,
    sidePanelMode: "per-tab",
    terminalBackend: {
      id: "hc",
      label: "Herdr Core",
      version: "0.9.1",
      capabilities: { status: true, machines: true, events: true, attach: true, manageHosts: true, daemonControl: true },
      daemon: { running: true, version: "0.9.1", homeHost: "alpha-box" },
      machines: [],
      availableBackends: ["hc", "tmux"],
    },
    ...over,
  }) as ExtensionStateSnapshot;

const cfgState = (over: Partial<ChromeUserConfigState> = {}): ChromeUserConfigState => ({
  config: {
    org: "cuddy",
    base_domain: "dev.localhost",
    quiet_nudges: false,
    min_free_memory_mb: 1024,
    terminal_backend: "hc",
    require_pairing: false,
    serve_host: "127.0.0.1",
    previews: false,
    preview_domain: null,
    preview_port: null,
    preview_port_invalid: false,
    preview_domains: [],
    ...(over.config ?? {}),
  },
  defaults: {
    org: "cuddy",
    base_domain: "dev.localhost",
    quiet_nudges: false,
    min_free_memory_mb: 1024,
    terminal_backend: "hc",
    ...(over.defaults ?? {}),
  },
  path: over.path ?? "/home/dev/.cuddy/config.yaml",
  editable: over.editable ?? ["org", "base_domain", "quiet_nudges", "min_free_memory_mb", "terminal_backend"],
  fileOnly: over.fileOnly ?? ["require_pairing", "serve_host", "previews", "preview_domain", "preview_port", "preview_domains"],
  retired: over.retired ?? [],
});

const project = (over: Partial<ChromeSettingsProject> = {}): ChromeSettingsProject => ({
  name: "app",
  repo: "/home/dev/projects/app",
  present: true,
  archived: false,
  workspaces: 1,
  yamlState: "ok",
  yamlError: null,
  configSummary: {
    name: "app",
    workspacesDir: "/home/dev/workspaces/app",
    baseBranch: "main",
    maxWorkspaces: 10,
    defaultTemplate: null,
    syncFilesCount: 2,
    serviceCount: 2,
    services: [
      {
        name: "web",
        path: ".",
        port: 3000,
        addressable: true,
        hostname: "web",
        hasHealth: true,
        hasInstall: true,
        hookCount: 1,
        dependsOn: ["api"],
      },
      {
        name: "api",
        path: "api",
        port: 4000,
        addressable: false,
        hostname: null,
        hasHealth: false,
        hasInstall: false,
        hookCount: 0,
        dependsOn: [],
      },
    ],
  },
  workspaceRepos: [
    {
      branch: "feat-planner",
      dir: "/home/dev/workspaces/app/feat-planner",
      layout: "folder",
      ticketSlug: "cuddy-42",
      repos: [
        {
          project: "app",
          branch: "feat-planner",
          repoPath: "/home/dev/projects/app",
          worktreeDir: "/home/dev/workspaces/app/feat-planner/app",
        },
      ],
    },
  ],
  ...over,
});

const doctorSnapshot = (over: Partial<ChromeDoctorSnapshot> = {}): ChromeDoctorSnapshot => ({
  ok: false,
  checkedAt: NOW - 30_000,
  durationMs: 420,
  summary: { passed: 1, failed: 1, unknown: 1, total: 3 },
  checks: [
    { name: "git", state: "passed", detail: "git 2.47.0" },
    { name: "herdr", state: "unknown", detail: "daemon did not answer in time" },
    {
      name: "caddy",
      state: "failed",
      detail: "Caddy is not running\nPort 80 is closed",
      fix: "Start the Caddy daemon:\ncuddy daemon start",
    },
  ],
  ...over,
});

// ── 1. Pure helpers & Config sub-tab ────────────────────────────────────────

describe("Settings: Config sub-tab & pure helpers", () => {
  test("configDraftFromState, isConfigDraftDirty, and buildConfigUpdates build minimal diffs and validate min_free_memory_mb", () => {
    const loaded = cfgState();
    const draft = configDraftFromState(loaded);
    expect(draft).toEqual({
      org: "cuddy",
      base_domain: "dev.localhost",
      min_free_memory_mb: "1024",
      quiet_nudges: false,
    });
    expect(isConfigDraftDirty(loaded, draft)).toBe(false);
    expect(isConfigDraftDirty(loaded, null)).toBe(false);

    const edited = { ...draft, org: "acme", quiet_nudges: true };
    expect(isConfigDraftDirty(loaded, edited)).toBe(true);
    expect(buildConfigUpdates(loaded, edited)).toEqual({
      ok: true,
      updates: { org: "acme", quiet_nudges: true },
    });

    // Zero disables memory gate cleanly.
    expect(buildConfigUpdates(loaded, { ...draft, min_free_memory_mb: "0" })).toEqual({
      ok: true,
      updates: { min_free_memory_mb: 0 },
    });

    // Invalid memory values refuse client-side with the exact field name.
    for (const bad of ["", "-5", "12.5", "abc"]) {
      expect(buildConfigUpdates(loaded, { ...draft, min_free_memory_mb: bad })).toEqual({
        ok: false,
        field: "min_free_memory_mb",
        error: "Minimum free memory must be a whole number of MB, 0 or more.",
      });
    }
  });

  test("Config tab renders all 5 editable settings, Save/Reset states, inline field errors, retired keys, and File-Only Security card including preview_port_invalid", () => {
    const loaded = cfgState({
      config: {
        org: "cuddy",
        base_domain: "dev.localhost",
        quiet_nudges: true,
        min_free_memory_mb: 512,
        terminal_backend: "hc",
        require_pairing: true,
        serve_host: "0.0.0.0",
        previews: true,
        preview_domain: "preview.example.com",
        preview_port: null,
        preview_port_invalid: true,
        preview_domains: ["dev.example.com", "staging.example.com"],
      },
      retired: ["rules", "fuel_warn_pct"],
    });
    const platform: SettingsPlatformState = {
      ...createInitialSettingsPlatformState("config"),
      configLoad: { state: "ok", data: loaded },
      configDraft: { ...configDraftFromState(loaded), org: "BAD ORG!" },
      configError: { field: "org", message: "org must be lowercase letters, digits, and hyphens." },
    };

    const markup = settingsViewHtml(extState(), "ext-id", null, platform, NOW);
    // Existing Hub / Extension / Terminal backend cards and .app-note stay intact.
    expect(markup).toContain("<code data-app-hub>http://127.0.0.1:8558</code>");
    expect(markup).toContain('data-backend-select="hc" aria-pressed="true"');
    expect(markup).toContain("The terminal backend for new runs can be switched right here too.");

    // Sub-tab bar with WAI-ARIA tablist/tabpanel attributes, active Config tab, and NO Doctor badge until run.
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('id="set-tab-config" aria-controls="set-panel-config" tabindex="0"');
    expect(markup).toContain('id="set-tab-projects" aria-controls="set-panel-projects" tabindex="-1"');
    expect(markup).toContain('id="set-tab-doctor" aria-controls="set-panel-doctor" tabindex="-1"');
    expect(markup).toContain('role="tabpanel" id="set-panel-config" aria-labelledby="set-tab-config"');
    expect(markup).toContain('data-set-tab="config" aria-selected="true"');
    expect(markup).toContain('data-set-tab="projects" aria-selected="false"');
    expect(markup).toContain('data-set-tab="doctor" aria-selected="false"');
    expect(markup).not.toContain("data-set-doctor-pill");

    // All 5 editable settings + inline org error + enabled Save/Reset/Refresh buttons + text/numeric memory input.
    expect(markup).toContain('data-set-config-field="org" value="BAD ORG!"');
    expect(markup).toContain('data-set-field-error="org">org must be lowercase letters, digits, and hyphens.');
    expect(markup).toContain('data-set-config-field="base_domain" value="dev.localhost"');
    expect(markup).toContain('type="text" inputmode="numeric" id="set-cfg-mem"');
    expect(markup).not.toContain('type="number"');
    expect(markup).toContain('data-set-config-field="min_free_memory_mb" value="512"');
    expect(markup).toContain('data-set-config-field="quiet_nudges" checked');
    expect(markup).toContain('data-set-config-backend="hc"');
    expect(markup).toContain('<button type="button" class="btn sm ghost" data-set-config-refresh>Refresh</button>');
    expect(markup).toContain('<button type="submit" class="btn sm" data-set-config-save>Save changes</button>');
    expect(markup).toContain('<button type="button" class="btn sm ghost" data-set-config-reset>Reset</button>');

    // Retired keys notice.
    expect(markup).toContain("data-set-retired");
    expect(markup).toContain("<code>rules</code>");
    expect(markup).toContain("<code>fuel_warn_pct</code>");

    // File-only security boundaries card + lock badge + preview_port_invalid warning.
    expect(markup).toContain("data-set-security-card");
    expect(markup).toContain("data-set-lock-badge");
    expect(markup).toContain("<code>require_pairing</code>");
    expect(markup).toContain("Required");
    expect(markup).toContain("<code>0.0.0.0</code>");
    expect(markup).toContain("<code>preview.example.com</code>");
    expect(markup).toContain("data-set-preview-port-invalid");
    expect(markup).toContain("Invalid value in config.yaml");
    expect(markup).toContain("dev.example.com");
    expect(markup).toContain("staging.example.com");
  });

  test("Config tab renders offline, loading, error, and clean disabled Save states and escapes untrusted strings", () => {
    const offline = settingsViewHtml(
      extState({ connection: "disconnected" }),
      "ext-id",
      null,
      createInitialSettingsPlatformState("config"),
      NOW,
    );
    expect(offline).toContain("Connect to a hub to read and edit");
    expect(offline).toContain("data-set-config-refresh disabled");
    expect(offline).not.toContain("data-set-security-card");

    const loading = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      { ...createInitialSettingsPlatformState("config"), configLoad: { state: "loading" } },
      NOW,
    );
    expect(loading).toContain("Reading <code>config.yaml</code> from the hub");
    expect(loading).toContain("data-set-config-refresh disabled");

    const errored = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      { ...createInitialSettingsPlatformState("config"), configLoad: { state: "error", error: "<img src=x onerror=alert(1)>" } },
      NOW,
    );
    expect(errored).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(errored).not.toContain("<img src=x");
    expect(errored).toContain("data-set-config-retry");

    const xssCfg = cfgState({
      path: '/tmp/"><script>alert(1)</script>/config.yaml',
      config: {
        org: "cuddy",
        base_domain: 'evil"><svg onload=alert(1)>',
        quiet_nudges: false,
        min_free_memory_mb: 1024,
        terminal_backend: "tmux",
        require_pairing: false,
        serve_host: "<b>127.0.0.1</b>",
        previews: false,
        preview_domain: "<script>bad()</script>",
        preview_port: 8080,
        preview_port_invalid: false,
        preview_domains: ["<b>bad.example.com</b>"],
      },
      retired: ["<script>ret</script>"],
    });
    const cleanMarkup = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("config"),
        configLoad: { state: "ok", data: xssCfg },
        configDraft: configDraftFromState(xssCfg),
      },
      NOW,
    );
    expect(cleanMarkup).not.toContain("<script>");
    expect(cleanMarkup).not.toContain("<svg");
    expect(cleanMarkup).toContain("&lt;script&gt;ret&lt;/script&gt;");
    expect(cleanMarkup).toContain('data-set-config-save disabled');
    expect(cleanMarkup).toContain('data-set-config-reset disabled');
  });

  test("app.css has zero dark-mode overrides inside .set-page and settingsExternalRenderKey ignores live drafts while catching external changes", () => {
    const appCss = readFileSync(resolve(ROOT, "extension", "src", "app.css"), "utf8");
    expect(appCss).not.toMatch(/prefers-color-scheme:\s*dark/);

    const loaded = cfgState();
    const basePlatform: SettingsPlatformState = {
      ...createInitialSettingsPlatformState("config"),
      configLoad: { state: "ok", data: loaded },
      configDraft: configDraftFromState(loaded),
    };
    const s1 = extState({ sessions: [] });
    const k1 = settingsExternalRenderKey(s1, "ext-id", null, basePlatform, 1);

    // Live typing, inline error removal, fold toggles, and unrelated session broadcasts keep the exact same render key.
    const editedPlatform: SettingsPlatformState = {
      ...basePlatform,
      configDraft: { ...configDraftFromState(loaded), org: "acme-typing", min_free_memory_mb: "2048" },
      configError: { field: "org", message: "transient" },
      configNotice: "Saved",
      expandedWorkspaces: ["app"],
      archivedOpen: true,
    };
    const s2 = extState({
      sessions: [{ key: "hc:t1", project: "app", label: "x", status: "working" }] as never,
    });
    expect(settingsExternalRenderKey(s2, "ext-id", null, editedPlatform, 1)).toBe(k1);

    // External changes (connection drop, backend switch, uiRev bump, loaded config update) change the key.
    expect(settingsExternalRenderKey(extState({ connection: "disconnected" }), "ext-id", null, editedPlatform, 1)).not.toBe(k1);
    expect(settingsExternalRenderKey(s1, "ext-id", "tmux", editedPlatform, 1)).not.toBe(k1);
    expect(settingsExternalRenderKey(s1, "ext-id", null, editedPlatform, 2)).not.toBe(k1);
    expect(
      settingsExternalRenderKey(
        s1,
        "ext-id",
        null,
        { ...editedPlatform, configLoad: { state: "ok", data: cfgState({ config: { ...loaded.config, org: "other" } }) } },
        1,
      ),
    ).not.toBe(k1);
  });
});

// ── 2. Projects & cuddy.yaml Editor sub-tab ─────────────────────────────────

describe("Settings: Projects & cuddy.yaml Editor sub-tab", () => {
  test("renders live vs archived projects, missing badge, yamlState badges, service pills, workspace repos, Add/Edit forms, and yamlRefused feedback", () => {
    const liveOk = project();
    const liveMissing = project({
      name: "ghost",
      repo: "/missing/repo",
      present: false,
      workspaces: 0,
      yamlState: "missing",
      configSummary: null,
      workspaceRepos: [],
    });
    const liveInvalid = project({
      name: "broken",
      repo: "/repos/broken",
      present: true,
      workspaces: 0,
      yamlState: "invalid",
      yamlError: "services.web.port must be an integer",
      configSummary: null,
      workspaceRepos: [],
    });
    const archivedProj = project({
      name: "legacy",
      repo: "/repos/legacy",
      archived: true,
      workspaces: 2,
      yamlState: null,
      configSummary: null,
      workspaceRepos: [],
    });

    expect(isEditProjectDirty(liveOk, { project: "app", name: "app", repo: liveOk.repo, saving: false, error: null })).toBe(false);
    expect(isEditProjectDirty(liveOk, { project: "app", name: "app-v2", repo: liveOk.repo, saving: false, error: null })).toBe(true);

    const platform: SettingsPlatformState = {
      ...createInitialSettingsPlatformState("projects"),
      projectsLoad: { state: "ok", data: [liveOk, liveMissing, liveInvalid, archivedProj] },
      addProject: {
        open: true,
        source: "/bad/path",
        name: "bad",
        dir: "",
        saving: false,
        error: { field: "source", message: "Not a git repository." },
      },
      editProject: {
        project: "app",
        name: "app-v2",
        repo: liveOk.repo,
        saving: false,
        error: null,
      },
      projectEditNotice: {
        project: "app",
        tone: "warn",
        message: "Updated app, but cuddy.yaml was not changed: file is a symlink.",
      },
      expandedWorkspaces: ["app"],
      archivedOpen: true,
    };

    const out = settingsViewHtml(extState(), "ext-id", null, platform, NOW);
    // Live count badge shows 3 (excluding 1 archived).
    expect(out).toContain('data-set-projects-count>3</span>');
    // Add project form with source field error.
    expect(out).toContain("data-set-add-form");
    expect(out).toContain('data-set-add-error="source">Not a git repository.');
    // Live project cards + status badges + service pills.
    expect(out).toContain('data-set-project="app"');
    expect(out).toContain('data-set-yaml-state="ok">cuddy.yaml ok');
    expect(out).toContain('data-set-service="web"');
    expect(out).toContain(":3000");
    expect(out).toContain('class="set-svc-web">web</span>');
    expect(out).toContain('data-set-project="ghost"');
    expect(out).toContain("data-set-proj-missing");
    expect(out).toContain('data-set-proj-yaml="ghost" disabled>Create cuddy.yaml');
    expect(out).toContain('data-set-yaml-state="invalid">cuddy.yaml invalid');
    expect(out).toContain("services.web.port must be an integer");
    // Workspace repos fold expanded + tracked summary attributes + Projects Refresh button.
    expect(out).toContain('data-set-projects-refresh>Refresh</button>');
    expect(out).toContain('data-set-ws-fold="app" open');
    expect(out).toContain('data-set-ws-summary="app"');
    expect(out).toContain("feat-planner");
    expect(out).toContain("cuddy-42");
    expect(out).toContain("/home/dev/workspaces/app/feat-planner/app");
    // Edit details form + yamlRefused notice.
    expect(out).toContain('data-set-edit-form="app"');
    expect(out).toContain('data-set-edit-notice>Updated app, but cuddy.yaml was not changed: file is a symlink.');
    // Archived section + Bring back button.
    expect(out).toContain("data-set-archived-fold open");
    expect(out).toContain("data-set-archived-summary");
    expect(out).toContain('data-set-proj-unarchive="legacy">Bring back');
  });

  test("cuddy.yaml editor: create scaffold, clean vs dirty Unsaved pill, edit existing with parseError, FILE_CHANGED conflict recovery, saving locks, and XSS escaping", () => {
    const createEditor: YamlEditorState = {
      sessionId: 1,
      project: "newproj",
      loading: false,
      loadError: null,
      repo: "/repos/newproj",
      path: "/repos/newproj/cuddy.yaml",
      exists: false,
      baseText: "project:\n  name: newproj\n",
      draftText: "project:\n  name: newproj\n",
      was: null,
      parsed: null,
      parseError: null,
      refused: null,
      saving: false,
      saveError: null,
      conflict: null,
    };
    // Create mode enables Save immediately with non-empty scaffold and visible Unsaved pill.
    expect(isYamlEditorDirty(createEditor)).toBe(true);
    const createHtml = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project({ name: "newproj", yamlState: "missing", configSummary: null })] },
        yamlEditor: createEditor,
      },
      NOW,
    );
    expect(createHtml).toContain("data-set-yaml-create-banner");
    expect(createHtml).toContain('<span class="set-pill is-warn" data-set-yaml-dirty>Unsaved</span>');
    expect(createHtml).toContain('<button type="button" class="btn sm" data-set-yaml-save>Create cuddy.yaml</button>');
    expect(createHtml).toContain("data-set-yaml-revert disabled");

    // Clean existing file always renders Unsaved pill with hidden attribute so input handler toggles it in place.
    const cleanEditor: YamlEditorState = { ...createEditor, sessionId: 2, project: "app", exists: true, was: "sha1" };
    expect(isYamlEditorDirty(cleanEditor)).toBe(false);
    const cleanHtml = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: cleanEditor,
      },
      NOW,
    );
    expect(cleanHtml).toContain('<span class="set-pill is-warn" data-set-yaml-dirty hidden>Unsaved</span>');

    // Saving YAML disables the project's YAML, Edit, Archive, and Projects Refresh buttons to prevent concurrent races.
    const savingHtml = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: { ...cleanEditor, saving: true },
        addProject: { open: true, source: "/tmp/x", name: "", dir: "", saving: true, error: null },
      },
      NOW,
    );
    expect(savingHtml).toContain('data-set-proj-yaml="app" disabled');
    expect(savingHtml).toContain('data-set-proj-edit="app" aria-expanded="false" disabled');
    expect(savingHtml).toContain('data-set-proj-archive="app" disabled');
    expect(savingHtml).toContain('data-set-add-toggle aria-expanded="true" disabled');
    expect(savingHtml).toContain("data-set-projects-refresh disabled");

    // Existing file with parseError + FILE_CHANGED conflict with disk preview + XSS payload.
    const conflictEditor: YamlEditorState = {
      sessionId: 3,
      project: "app",
      loading: false,
      loadError: null,
      repo: "/repos/app",
      path: "/repos/app/cuddy.yaml",
      exists: true,
      baseText: "project:\n  name: app\n",
      draftText: "project:\n  name: app\n# </textarea><script>alert(1)</script>\n",
      was: "sha-old",
      parsed: null,
      parseError: "bad yaml <img src=x onerror=alert(1)>",
      refused: null,
      saving: false,
      saveError: null,
      conflict: {
        error: "cuddy.yaml changed on disk since you opened it.",
        currentText: "project:\n  name: <script>disk()</script>\n",
        currentWas: "sha-new",
      },
    };
    expect(isYamlEditorDirty(conflictEditor)).toBe(true);
    const conflictHtml = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: conflictEditor,
      },
      NOW,
    );
    expect(conflictHtml).toContain("data-set-yaml-parse-error");
    expect(conflictHtml).toContain("data-set-yaml-conflict");
    expect(conflictHtml).toContain("data-set-yaml-disk-preview");
    expect(conflictHtml).toContain("data-set-yaml-reload");
    expect(conflictHtml).toContain("data-set-yaml-overwrite");
    expect(conflictHtml).not.toContain("<script>");
    expect(conflictHtml).not.toContain("</textarea><script>");
    expect(conflictHtml).not.toContain("<img src=x");

    // Conflict when file was deleted on disk (currentText undefined): offline disables Reload from disk.
    const deletedConflictOnlineHtml = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: {
          ...conflictEditor,
          conflict: { error: "cuddy.yaml was deleted since you opened it." },
        },
      },
      NOW,
    );
    expect(deletedConflictOnlineHtml).toContain("data-set-yaml-disk-deleted");
    expect(deletedConflictOnlineHtml).not.toContain("data-set-yaml-disk-preview");
    expect(deletedConflictOnlineHtml).toContain('data-set-yaml-reload>Reload from disk');

    const deletedConflictOfflineHtml = settingsViewHtml(
      extState({ connection: "disconnected" }),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: {
          ...conflictEditor,
          conflict: { error: "cuddy.yaml was deleted since you opened it." },
        },
      },
      NOW,
    );
    expect(deletedConflictOfflineHtml).toContain("data-set-yaml-reload disabled");

    // Offline conflict WITH currentText keeps Reload from disk enabled for local fallback.
    const offlineWithTextHtml = settingsViewHtml(
      extState({ connection: "disconnected" }),
      "ext-id",
      null,
      {
        ...createInitialSettingsPlatformState("projects"),
        projectsLoad: { state: "ok", data: [project()] },
        yamlEditor: conflictEditor,
      },
      NOW,
    );
    expect(offlineWithTextHtml).toContain("data-set-yaml-reload>Reload from disk");
  });
});

// ── 3. Doctor sub-tab & on-demand invariant ───────────────────

describe("Settings: Live Doctor sub-tab & on-demand invariant", () => {
  test("normalizeDoctorSummary and doctorSubTabHtml sort failed -> unknown -> passed, render doctorFixParts copyable cmd, and escape XSS", () => {
    const snap = doctorSnapshot({
      checks: [
        { name: "git", state: "passed", detail: "git 2.47.0" },
        { name: "herdr", state: "unknown", detail: "timed out <script>u()</script>" },
        {
          name: "caddy",
          state: "failed",
          detail: "line 1\nline 2 <b>bold</b>",
          fix: "Start the proxy:\ncuddy daemon start --flag <bad>",
        },
      ],
    });
    expect(normalizeDoctorSummary(snap)).toMatchObject({
      failed: 1,
      unknown: 1,
      passed: 1,
      total: 3,
      ok: false,
      pillText: "1 failed",
      tone: "bad",
    });

    const platform: SettingsPlatformState = {
      ...createInitialSettingsPlatformState("doctor"),
      doctorLoad: { state: "ok", data: snap },
      copiedFixKey: "0:caddy",
    };
    const out = settingsViewHtml(extState(), "ext-id", null, platform, NOW);
    // Tab pill + summary pills + Re-run button.
    expect(out).toContain('data-set-doctor-pill>1 failed</span>');
    expect(out).toContain("data-set-doctor-summary-failed");
    expect(out).toContain("data-set-doctor-summary-unknown");
    expect(out).toContain("data-set-doctor-summary-passed");
    expect(out).toContain('data-set-doctor-run>Re-run</button>');

    // Sorted order: caddy (failed) < herdr (unknown) < git (passed).
    const idxCaddy = out.indexOf('data-set-doctor-check="caddy"');
    const idxHerdr = out.indexOf('data-set-doctor-check="herdr"');
    const idxGit = out.indexOf('data-set-doctor-check="git"');
    expect(idxCaddy).toBeGreaterThan(0);
    expect(idxCaddy).toBeLessThan(idxHerdr);
    expect(idxHerdr).toBeLessThan(idxGit);

    // Multi-line detail + doctorFixParts prose + copyable command + Copied state + XSS escaping.
    expect(out).toContain("line 1<br>line 2 &lt;b&gt;bold&lt;/b&gt;");
    expect(out).toContain("Start the proxy:");
    expect(out).toContain('data-set-doctor-cmd>cuddy daemon start --flag &lt;bad&gt;</code>');
    expect(out).toContain('data-set-copy-key="0:caddy">Copied</button>');
    expect(out).not.toContain("<script>");

    // All passed state shows ok pill & All checks passed badge.
    const allOk = doctorSnapshot({
      ok: true,
      summary: { passed: 2, failed: 0, unknown: 0, total: 2 },
      checks: [
        { name: "git", state: "passed", detail: "ok" },
        { name: "caddy", state: "passed", detail: "running" },
      ],
    });
    const okOut = settingsViewHtml(
      extState(),
      "ext-id",
      null,
      { ...createInitialSettingsPlatformState("doctor"), doctorLoad: { state: "ok", data: allOk } },
      NOW,
    );
    expect(okOut).toContain('data-set-doctor-pill>ok</span>');
    expect(okOut).toContain("data-set-doctor-all-ok");
    expect(okOut).toContain('role="tabpanel" id="set-panel-doctor" aria-labelledby="set-tab-doctor"');

    // Offline with cached Doctor snapshot shows stale banner and keeps list visible with Re-run disabled.
    const offlineCached = settingsViewHtml(
      extState({ connection: "disconnected" }),
      "ext-id",
      null,
      { ...createInitialSettingsPlatformState("doctor"), doctorLoad: { state: "ok", data: allOk } },
      NOW,
    );
    expect(offlineCached).toContain("Hub is offline — showing the last Doctor run.");
    expect(offlineCached).toContain("data-set-doctor-run disabled");
    expect(offlineCached).toContain("data-set-doctor-list");
  });

  test("acme-220 static invariant: app.ts never fires SETTINGS_DOCTOR_RUN on welcome, #/sea, or initial #/settings config tab", () => {
    expect(createInitialSettingsPlatformState().tab).toBe("config");
    expect(createInitialSettingsPlatformState().doctorLoad).toEqual({ state: "idle" });
    const appSrc = readFileSync(resolve(ROOT, "extension", "src", "app.ts"), "utf8");
    expect(appSrc.match(/type:\s*"SETTINGS_DOCTOR_RUN"/g)?.length).toBe(1);
    expect(appSrc).toContain('if (settingsPlatform.tab === "doctor")');
  });
});

// ── 4. focus-keeper.ts textarea caret + scrollTop preservation ──────────────

describe("focus-keeper: textarea caret and scrollTop preservation across redraws", () => {
  test("preserves selection range and scrollTop on HTMLTextAreaElement across normal and disabled/saving redraws", () => {
    class FakeTextArea extends FakeElement {
      selectionStart = 0;
      selectionEnd = 0;
      scrollTop = 0;
      setSelectionRange(start: number, end: number): void {
        this.selectionStart = start;
        this.selectionEnd = end;
      }
    }

    const doc = new FakeDocument('<div id="root"></div>', {});
    const root = doc.querySelector("#root")!;
    const makeTa = (val: string, disabled = false): FakeTextArea => {
      const ta = new FakeTextArea("textarea", doc);
      ta.setAttribute("data-set-yaml-text", "");
      ta.value = val;
      if (disabled) ta.setAttribute("disabled", "");
      return ta;
    };

    const prevDoc = globalThis.document;
    const prevTA = globalThis.HTMLTextAreaElement;
    (globalThis as unknown as { document: unknown }).document = doc;
    (globalThis as unknown as { HTMLTextAreaElement: unknown }).HTMLTextAreaElement = FakeTextArea;
    try {
      const keeper = createFocusKeeper(["data-set-yaml-text"]);
      const ta1 = makeTa("project:\n  name: app\nservices:\n  web:\n    port: 3000\n");
      root.append(ta1);
      ta1.focus();
      ta1.setSelectionRange(15, 20);
      ta1.scrollTop = 140;

      keeper.note(root as never);
      expect(keeper.intent()).toBe("[data-set-yaml-text]");

      // External STATE_SNAPSHOT redraw replaces the textarea node: caret and scrollTop are restored.
      const ta2 = makeTa("project:\n  name: app\nservices:\n  web:\n    port: 3000\n");
      root.replaceChildren(ta2);
      doc.activeElement = doc.body;
      keeper.restore(root as never, false);
      expect(doc.activeElement).toBe(ta2);
      expect(ta2.selectionStart).toBe(15);
      expect(ta2.selectionEnd).toBe(20);
      expect(ta2.scrollTop).toBe(140);

      // Saving redraw disables textarea, holds intent, then restores after save finishes (clamping caret to shorter value).
      ta2.setSelectionRange(40, 45);
      ta2.scrollTop = 88;
      keeper.note(root as never);
      const taSaving = makeTa("short", true);
      root.replaceChildren(taSaving);
      doc.activeElement = doc.body;
      keeper.restore(root as never, true);
      expect(keeper.intent()).toBe("[data-set-yaml-text]");

      const taSaved = makeTa("short", false);
      root.replaceChildren(taSaved);
      keeper.restore(root as never, false);
      expect(doc.activeElement).toBe(taSaved);
      expect(taSaved.selectionStart).toBe(5);
      expect(taSaved.selectionEnd).toBe(5);
      expect(taSaved.scrollTop).toBe(88);

      // Aiming a textarea starts cleanly at line 1 ([0, 0] and scrollTop = 0), not the end of a long file.
      const taLong = makeTa("line 1\nline 2\nline 3\nline 4\n");
      taLong.selectionStart = 20;
      taLong.selectionEnd = 20;
      taLong.scrollTop = 240;
      root.replaceChildren(taLong);
      doc.activeElement = doc.body;
      keeper.aim("[data-set-yaml-text]");
      keeper.restore(root as never, false);
      expect(doc.activeElement).toBe(taLong);
      expect(taLong.selectionStart).toBe(0);
      expect(taLong.selectionEnd).toBe(0);
      expect(taLong.scrollTop).toBe(0);
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      (globalThis as unknown as { HTMLTextAreaElement: unknown }).HTMLTextAreaElement = prevTA;
    }
  });

  test("escapeCssAttr escapes control/quote characters and restore catches malformed selectors without throwing", () => {
    expect(escapeCssAttr('a"b\\c\nd\re\ff\0g')).toBe('a\\"b\\\\c\\a d\\d e\\c f\\0 g');

    const doc = new FakeDocument('<div id="root"></div>', {});
    const root = doc.querySelector("#root")!;
    const btn = new FakeElement("button", doc);
    btn.setAttribute("data-set-copy-key", '0:multi\nline\r"quote"');
    root.append(btn);

    const prevDoc = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = doc;
    try {
      const keeper = createFocusKeeper(["data-set-copy-key"]);
      btn.focus();
      keeper.note(root as never);
      expect(keeper.intent()).toBe('[data-set-copy-key="0:multi\\a line\\d \\"quote\\""]');
      // Even when the selector engine cannot parse CSS hex escapes or receives a broken selector, restore() never throws.
      expect(() => keeper.restore(root as never, false)).not.toThrow();

      keeper.aim("[unclosed=selector");
      expect(() => keeper.restore(root as never, false)).not.toThrow();
      expect(keeper.intent()).toBeNull();
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
  });
});

// ── 5. MV3 background.ts round-trip plumbing for all 9 SETTINGS_* RPCs ──────

describe("MV3 background: SETTINGS_* round-trip plumbing, custom timeouts, and disconnect settlement", () => {
  test("forwards all 9 SETTINGS_* requests with exact wire shapes, requestId matching, custom timeouts, and zero terminal sends", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const timeouts = [];
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => {
        timeouts.push(ms);
        return realSetTimeout(fn, ms, ...args);
      };
      const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
      globalThis.__CUDDY_EXT_BUILD_ID__ = "testbuild";
      globalThis.__CUDDY_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        sent = [];
        handlers = {};
        constructor(url) { this.url = url; sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
        serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          getURL: (p) => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + p,
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async () => [{}] },
        tabs: { query: async () => [], get: async () => null, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [] });
      await sleep(10);

      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/app.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const fromPanel = (m) => portMsg[0](m);

      timeouts.length = 0;
      const reqs = [
        { type: "SETTINGS_CONFIG_GET", requestId: "r1" },
        { type: "SETTINGS_CONFIG_SET", requestId: "r2", updates: { org: "acme" } },
        { type: "SETTINGS_PROJECTS_LIST", requestId: "r3" },
        { type: "SETTINGS_PROJECT_ADD", requestId: "r4", source: "/tmp/r", name: "r" },
        { type: "SETTINGS_PROJECT_EDIT", requestId: "r5", project: "r", name: "r2" },
        { type: "SETTINGS_PROJECT_ARCHIVE", requestId: "r6", name: "r2", archived: true },
        { type: "SETTINGS_PROJECT_YAML_GET", requestId: "r7", project: "app" },
        { type: "SETTINGS_PROJECT_YAML_SAVE", requestId: "r8", project: "app", text: "project:\\n  name: app\\n", was: "sha1" },
        { type: "SETTINGS_DOCTOR_RUN", requestId: "r9", fresh: true },
      ];
      for (const req of reqs) fromPanel(req);
      await sleep(15);

      const reqTimeouts = [...timeouts];
      const wires = ws.sent.filter((m) => m.type.startsWith("settings."));

      // Answer r1..r9 cleanly (including structured field error on r2, FILE_CHANGED conflict on r8, and ok: true Doctor on r9).
      ws.serve({ type: "settings.config.result", requestId: "r1", ok: true, state: { path: "/cfg", config: { org: "cuddy" } } });
      // Duplicate r1 must be ignored once settled.
      ws.serve({ type: "settings.config.result", requestId: "r1", ok: true, state: { path: "/dup", config: { org: "dup" } } });
      ws.serve({ type: "settings.config.set.result", requestId: "r2", ok: false, error: "bad org", code: "SETTING_INVALID", field: "org" });
      ws.serve({ type: "settings.projects.list.result", requestId: "r3", ok: true, projects: [] });
      ws.serve({ type: "settings.project.add.result", requestId: "r4", ok: true, project: { name: "r", repo: "/tmp/r", cloned: false, hasConfig: false }, projects: [] });
      ws.serve({ type: "settings.project.edit.result", requestId: "r5", ok: true, edit: { from: "r", name: "r2", repo: "/tmp/r", renamed: true, repointed: false, yamlUpdated: false, yamlRefused: null, terminalsRelabeled: 0 }, projects: [] });
      ws.serve({ type: "settings.project.archive.result", requestId: "r6", ok: true, name: "r2", archived: true, already: false, projects: [] });
      ws.serve({ type: "settings.project.yaml.result", requestId: "r7", ok: true, project: "app", repo: "/r", exists: true, path: "/r/cuddy.yaml", text: "", was: "sha1", parsed: null, parseError: null, refused: null });
      ws.serve({ type: "settings.project.yaml.save.result", requestId: "r8", ok: false, error: "changed", code: "FILE_CHANGED", currentText: "disk", currentWas: "sha2" });
      ws.serve({
        type: "settings.doctor.result",
        requestId: "r9",
        ok: true,
        doctor: {
          ok: true,
          checkedAt: 1_800_000_000_000,
          durationMs: 120,
          summary: { passed: 1, failed: 0, unknown: 0, total: 1 },
          checks: [{ name: "git", state: "passed", detail: "git 2.47.0" }],
        },
      });
      await sleep(10);

      // Send a second SETTINGS_DOCTOR_RUN (r10) and close the socket while in flight -> settles with ok: false!
      fromPanel({ type: "SETTINGS_DOCTOR_RUN", requestId: "r10" });
      await sleep(10);
      ws.readyState = 3;
      ws.emit("close", { code: 1006, reason: "" });
      await sleep(10);

      const results = panelMsgs.filter((m) => m.type.startsWith("SETTINGS_"));
      const typed = ws.sent.filter((m) => ["session.send", "thread.deliver", "feedback.send", "task.unblock_reply"].includes(m.type)).length;
      console.log(JSON.stringify({ wires, results, reqTimeouts, typed }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`MV3 settings harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      wires: Record<string, unknown>[];
      results: Record<string, unknown>[];
      reqTimeouts: number[];
      typed: number;
    };

    expect(out.typed).toBe(0);
    expect(out.wires.map((w) => [w.type, w.requestId])).toEqual([
      ["settings.config.get", "r1"],
      ["settings.config.set", "r2"],
      ["settings.projects.list", "r3"],
      ["settings.project.add", "r4"],
      ["settings.project.edit", "r5"],
      ["settings.project.archive", "r6"],
      ["settings.project.yaml.get", "r7"],
      ["settings.project.yaml.save", "r8"],
      ["settings.doctor.run", "r9"],
    ]);
    expect(out.wires[8]).toEqual({ type: "settings.doctor.run", requestId: "r9", fresh: true });
    // Custom timeouts: 15_000 for reads (r1,r3,r7), 45_000 for mutations (r2,r5,r6,r8), 120_000 for PROJECT_ADD (r4), 60_000 for DOCTOR_RUN (r9).
    expect(out.reqTimeouts.slice(0, 9)).toEqual([15_000, 45_000, 15_000, 120_000, 45_000, 45_000, 15_000, 45_000, 60_000]);

    // Exactly 10 settled results (duplicate r1 ignored; r9 ok: true; r10 failed on disconnect).
    expect(out.results.length).toBe(10);
    expect(out.results.map((r) => [r.type, r.requestId, r.ok])).toEqual([
      ["SETTINGS_CONFIG_GET_RESULT", "r1", true],
      ["SETTINGS_CONFIG_SET_RESULT", "r2", false],
      ["SETTINGS_PROJECTS_LIST_RESULT", "r3", true],
      ["SETTINGS_PROJECT_ADD_RESULT", "r4", true],
      ["SETTINGS_PROJECT_EDIT_RESULT", "r5", true],
      ["SETTINGS_PROJECT_ARCHIVE_RESULT", "r6", true],
      ["SETTINGS_PROJECT_YAML_GET_RESULT", "r7", true],
      ["SETTINGS_PROJECT_YAML_SAVE_RESULT", "r8", false],
      ["SETTINGS_DOCTOR_RUN_RESULT", "r9", true],
      ["SETTINGS_DOCTOR_RUN_RESULT", "r10", false],
    ]);
    // Structured fields preserved verbatim across MV3 forwarding.
    expect(out.results[1]).toMatchObject({ code: "SETTING_INVALID", field: "org", error: "bad org" });
    expect(out.results[7]).toMatchObject({ code: "FILE_CHANGED", currentText: "disk", currentWas: "sha2" });
    expect(out.results[8]).toMatchObject({ ok: true, doctor: { ok: true, summary: { passed: 1, total: 1 } } });
  });
});
