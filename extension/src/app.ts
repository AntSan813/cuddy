/**
 * The full-tab workspace (`chrome-extension://<id>/app.html`): the Sea, a
 * project's tickets and one ticket whole at full width, plus Insights and
 * Settings, which reads the hub and switches only the terminal backend new
 * runs start in. The Side Panel stays the narrow cockpit; this is where the
 * fleet is read at a glance.
 *
 * - It holds the same `cuddy-sidepanel` port the Side Panel does
 *   (panel-port.ts) and draws from the same state; the background gives it
 *   every broadcast but never a tab's panel messages (panelScopeFromUrl).
 * - The Sea, project and ticket views are sea-nav.ts's, mounted here as in
 *   the Ticket pane: nothing about them is drawn twice.
 * - The hash is the route (app-route.ts). Moving in the Sea pushes a history
 *   entry; Back, Forward, a link or the Side Panel's ↗ change the hash and
 *   the Sea follows — back down its stack when the view is in it, else
 *   opening it. `following` keeps the two from echoing each other.
 * - Attach picks the session for the Side Panel (SESSION_SELECT) and, when
 *   it has a tab of its own, brings that tab forward.
 * - Insights (insights-view.ts) is read from the hub whenever he comes to
 *   it, picks a range or project, or the hub connects while it is shown;
 *   only the newest read is drawn. A ticket's view here has its Timeline.
 */
import { INSIGHTS_RANGE_DAYS, type ChromeSelectableBackend, type InsightsRangeDays } from "../../src/core/chrome-protocol";
import {
  formatFullTabHash,
  fullTabRouteOf,
  parseFullTabHash,
  sameFullTabRoute,
  seaRouteOf,
  type FullTabRoute,
} from "./app-route";
import { APP_TABS, appTabOf, appTitle, settingsExternalRenderKey, settingsViewHtml } from "./app-views";
import { chooseBackend, pressedBackend } from "./backend-choice";
import { createFocusKeeper, escapeCssAttr } from "./focus-keeper";
import { countOf, insightsProjectsOf, insightsViewHtml, type InsightsLoad, type InsightsSaving, type InsightsViewModel } from "./insights-view";
import type { BgToPanelMessage, ExtensionStateSnapshot } from "./messages";
import { connectPanelPort, LOST_WORKER, requestId } from "./panel-port";
import { createSeaActions, focusChromeTab } from "./sea-actions";
import { interceptHubLinks, mountSeaNav, seaNavContextOf, type SeaRoute } from "./sea-nav";
import { CONNECTION_WORD, connectionTitle, hubOriginOf, sessionTitle } from "./session-format";
import {
  buildConfigUpdates,
  configDraftFromState,
  createInitialSettingsPlatformState,
  EMPTY_ADD_PROJECT,
  isConfigDraftDirty,
  isEditProjectDirty,
  isYamlEditorDirty,
  SETTINGS_SUB_TABS,
  type SettingsPlatformState,
  type SettingsSubTab,
} from "./settings-view";
import { nextTabToFocus } from "./tab-focus";

const navEl = document.querySelector("[data-app-nav]") as HTMLElement;
const hubBadgeEl = document.querySelector("[data-app-hub-badge]") as HTMLElement;
const connEl = document.querySelector("[data-app-conn]") as HTMLElement;
const connLabelEl = document.querySelector("[data-app-conn-label]") as HTMLElement;
const seaPaneEl = document.querySelector("[data-app-sea]") as HTMLElement;
const seaRootEl = document.querySelector("[data-app-sea-root]") as HTMLElement;
const pageEl = document.querySelector("[data-app-page]") as HTMLElement;
const toastEl = document.querySelector("[data-toast]") as HTMLElement;

let state: ExtensionStateSnapshot | null = null;
let shown: FullTabRoute = parseFullTabHash(location.hash);
/** Set while the Sea is moved to follow the hash: its moves are not pushed back as new history. */
let following = false;
let shownPage = "";
let shownSettingsKey = "";
/** The top bar tab drawn last: coming to Insights reads it, and a page keeps its scroll only while it stays. */
let shownTab: ReturnType<typeof appTabOf> | null = null;
/** True while a pointer button is held inside pageEl: async redraws wait until release so clicks aren't swallowed. */
let pagePointerDown = false;
let pageDeferred = false;
/** Set when the background worker port drops so the next connected snapshot refreshes Insights even without an intermediate disconnected state. */
let workerLost = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const bg = connectPanelPort({
  onMessage: handleBgMessage,
  onLost() {
    workerLost = true;
    if (seaActions.connectionLost()) render();
  },
});

function showToast(tone: "info" | "warn" | "error", text: string): void {
  toastEl.textContent = text;
  toastEl.dataset.tone = tone;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 5_000);
}

const seaActions = createSeaActions({ post: bg.post, toast: showToast, state: () => state, render: () => render() });

/** The Sea's context: the session he picked for the Side Panel counts as attached. */
const seaContext = (s: ExtensionStateSnapshot) => seaNavContextOf(s, { attachedKey: s.selectedSessionKey, mapping: seaActions.mapping() });

/** His Attach: the session becomes the one the Side Panel shows; its own open tab, if it has one, comes forward. */
function attach(sessionKey: string): void {
  if (!state) return;
  const session = state.sessions.find((s) => s.key === sessionKey);
  const label = session ? sessionTitle(session) : sessionKey;
  bg.post({ type: "SESSION_SELECT", sessionKey });
  const tab = nextTabToFocus(seaContext(state).openTabs.bySession.get(sessionKey) ?? [], null);
  if (!tab) return showToast("info", `Attached ${label}: the Side Panel's Terminal shows it.`);
  void focusChromeTab(tab).then(
    () => showToast("info", `Attached ${label} and switched to its tab.`),
    () => showToast("warn", `Attached ${label}; its tab is closed.`),
  );
}

const seaNav = mountSeaNav(seaRootEl, {
  ask: bg.ask,
  attach,
  ...seaActions.deps,
  // Nothing here is opened from another tab: the full tab has no Terminal or Tasks to go back to.
  showTab: () => {},
  toast: showToast,
  onRouteChange: seaMoved,
  showTimeline: true,
});

// ── The route ───────────────────────────────────────────────────────────────

/** He moved in the Sea: the hash follows, as a new history entry so Back returns. */
function seaMoved(route: SeaRoute): void {
  if (following) return;
  const next = fullTabRouteOf(route);
  if (sameFullTabRoute(next, shown)) return;
  shown = next;
  history.pushState(null, "", formatFullTabHash(next));
  showView();
}

/** The Sea moved to `target` for the hash: back down its stack when the view is in it (keeping his place), else opened on top. */
function followOnSea(target: SeaRoute): void {
  const at = (r: SeaRoute) => sameFullTabRoute(fullTabRouteOf(r), fullTabRouteOf(target));
  const stack = seaNav.stack();
  const depth = stack.findLastIndex((e) => at(e.route));
  following = true;
  try {
    if (depth < 0) seaNav.open(target);
    else for (let i = stack.length - 1; i > depth; i--) seaNav.back();
  } finally {
    following = false;
  }
}

/** The hash changed (Back, Forward, a link, the Side Panel's ↗): show what it names. */
function followHash(): void {
  const next = parseFullTabHash(location.hash);
  // A hash that named nothing reads as the Sea: say so in the address bar too.
  const canonical = formatFullTabHash(next);
  if (location.hash !== canonical) history.replaceState(null, "", canonical);
  if (sameFullTabRoute(next, shown)) return;
  shown = next;
  const target = seaRouteOf(next);
  if (target) followOnSea(target);
  showView();
}
window.addEventListener("hashchange", followHash);

// ── Drawing ─────────────────────────────────────────────────────────────────

navEl.innerHTML = APP_TABS.map((t) => `<a class="app-tab" href="${formatFullTabHash({ view: t.view })}" data-app-tab="${t.view}">${t.label}</a>`).join("");

/** Show the view the route names: the Sea's pane, or a page of its own. */
function showView(): void {
  const tab = appTabOf(shown);
  const entering = tab !== shownTab;
  shownTab = tab;
  // A confirm he walked away from is not left armed.
  if (entering) insights = { ...insights, confirmingClear: false };
  for (const a of navEl.querySelectorAll<HTMLAnchorElement>("[data-app-tab]")) {
    if (a.dataset.appTab === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.title = appTitle(shown);
  seaPaneEl.hidden = tab !== "sea";
  pageEl.hidden = tab === "sea";
  seaNav.setVisible(tab === "sea");
  if (entering) pageEl.scrollTop = 0;
  if (entering && tab === "insights") void loadInsights(true);
  else if (entering && tab === "settings") ensureSettingsSubTabLoaded(true, { allowDoctor: false, silentIfLoaded: true });
  else render(true);
}

const PAGE_FOCUS_CONTROLS = [
  "data-ins-range",
  "data-ins-project",
  "data-ins-refresh",
  "data-ins-retry",
  "data-ins-enabled",
  "data-ins-exclude",
  "data-ins-clear",
  "data-ins-clear-confirm",
  "data-ins-clear-cancel",
  "data-app-backend-refresh",
  "data-backend-select",
  "data-set-tab",
  "data-set-config-refresh",
  "data-set-config-field",
  "data-set-config-save",
  "data-set-config-reset",
  "data-set-config-retry",
  "data-set-projects-refresh",
  "data-set-projects-retry",
  "data-set-add-toggle",
  "data-set-add-field",
  "data-set-add-submit",
  "data-set-add-cancel",
  "data-set-proj-yaml",
  "data-set-proj-edit",
  "data-set-proj-archive",
  "data-set-proj-unarchive",
  "data-set-edit-field",
  "data-set-edit-save",
  "data-set-edit-cancel",
  "data-set-ws-summary",
  "data-set-archived-summary",
  "data-set-yaml-text",
  "data-set-yaml-save",
  "data-set-yaml-revert",
  "data-set-yaml-close",
  "data-set-yaml-reload",
  "data-set-yaml-overwrite",
  "data-set-doctor-run",
  "data-set-copy-key",
] as const;

const pageFocusKeeper = createFocusKeeper(PAGE_FOCUS_CONTROLS);

function isPageSaving(): boolean {
  return (
    insights.saving !== null ||
    backendSaving !== null ||
    settingsPlatform.configSaving ||
    settingsPlatform.configRefreshing ||
    settingsPlatform.projectsRefreshing ||
    settingsPlatform.addProject.saving ||
    settingsPlatform.editProject?.saving === true ||
    settingsPlatform.archivingProject !== null ||
    settingsPlatform.yamlEditor?.saving === true ||
    settingsPlatform.doctorRefreshing
  );
}

function redrawSettings(force = true): void {
  settingsUiRev++;
  render(force);
}

function render(force = false): void {
  if (state) {
    connEl.dataset.state = state.connection;
    connEl.title = connectionTitle(state);
    connLabelEl.textContent = state.connection === "connected" ? "Live" : CONNECTION_WORD[state.connection];
    hubBadgeEl.textContent = state.connection === "no_token" ? "No hub yet" : `${state.settings.host}:${state.settings.port}`;
  }
  const tab = appTabOf(shown);
  if (tab === "sea") {
    if (state) seaNav.render(state.sea, seaContext(state));
    return;
  }
  if (!state) {
    if (shownPage === "" && shownSettingsKey === "") {
      pageDeferred = false;
      return;
    }
    if (!force && pagePointerDown) {
      pageDeferred = true;
      return;
    }
    pageDeferred = false;
    shownPage = "";
    shownSettingsKey = "";
    pageEl.innerHTML = "";
    return;
  }
  let markup: string;
  let nextSettingsKey = "";
  if (tab === "settings") {
    nextSettingsKey = settingsExternalRenderKey(state, chrome.runtime.id, backendSaving, settingsPlatform, settingsUiRev);
    if (nextSettingsKey === shownSettingsKey) {
      pageDeferred = false;
      return;
    }
    if (!force && pagePointerDown) {
      pageDeferred = true;
      return;
    }
    markup = settingsViewHtml(state, chrome.runtime.id, backendSaving, settingsPlatform);
  } else {
    markup = insightsViewHtml(insightsModel(state));
    if (markup === shownPage) {
      pageDeferred = false;
      return;
    }
    if (!force && pagePointerDown) {
      pageDeferred = true;
      return;
    }
  }
  pageDeferred = false;
  // Drawn again under him: his place, the control he was on, caret, and textarea scroll stay.
  pageFocusKeeper.note(pageEl);
  const scrollTop = pageEl.scrollTop;
  if (tab === "settings") {
    shownSettingsKey = nextSettingsKey;
    shownPage = "";
  } else {
    shownPage = markup;
    shownSettingsKey = "";
  }
  pageEl.innerHTML = markup;
  if (tab === "settings" && settingsPlatform.yamlEditor) {
    const ta = pageEl.querySelector<HTMLTextAreaElement>("[data-set-yaml-text]");
    if (ta && ta.value !== settingsPlatform.yamlEditor.draftText) {
      ta.value = settingsPlatform.yamlEditor.draftText;
    }
  }
  pageEl.scrollTop = scrollTop;
  pageFocusKeeper.restore(pageEl, isPageSaving());
}

// ── Settings: terminal backend, Platform Config, Projects/YAML & Live Doctor ─

/** His choice of backend on its way to the hub; the switch waits for it. */
let backendSaving: ChromeSelectableBackend | null = null;
let currentHubOrigin: string | null = null;
let settingsHubEpoch = 0;
let settingsPlatform: SettingsPlatformState = createInitialSettingsPlatformState("config");
let settingsConfigReads = 0;
let settingsConfigSaves = 0;
let settingsProjectsReads = 0;
let settingsYamlReads = 0;
let settingsYamlSaves = 0;
let settingsYamlNextSessionId = 0;
let settingsAddOps = 0;
let settingsEditOps = 0;
let settingsArchiveOps = 0;
let settingsDoctorReads = 0;
let settingsUiRev = 0;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

/** Clear all hub-scoped Settings state and invalidate every in-flight RPC when Saved Hubs switches hubs. */
function resetSettingsForHubSwitch(): void {
  settingsHubEpoch++;
  settingsConfigReads++;
  settingsConfigSaves++;
  settingsProjectsReads++;
  settingsYamlReads++;
  settingsYamlSaves++;
  settingsAddOps++;
  settingsEditOps++;
  settingsArchiveOps++;
  settingsDoctorReads++;
  settingsUiRev++;
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  backendSaving = null;
  // Moving off "doctor" ensures hub switching NEVER auto-triggers Doctor.
  const nextTab: SettingsSubTab = settingsPlatform.tab === "doctor" ? "config" : settingsPlatform.tab;
  settingsPlatform = createInitialSettingsPlatformState(nextTab);
}

/** His press on the backend switch: sent, the switch held until the hub answers, then drawn as saved (backend.updated follows). */
async function switchBackend(backend: ChromeSelectableBackend): Promise<void> {
  if (backendSaving || state?.connection !== "connected") return;
  const epoch = settingsHubEpoch;
  backendSaving = backend;
  render(true);
  const notice = await chooseBackend(bg.ask, backend);
  if (epoch !== settingsHubEpoch) return;
  backendSaving = null;
  if (notice.tone === "info" && settingsPlatform.configLoad.state === "ok") {
    settingsPlatform = {
      ...settingsPlatform,
      configLoad: {
        state: "ok",
        data: {
          ...settingsPlatform.configLoad.data,
          config: { ...settingsPlatform.configLoad.data.config, terminal_backend: backend },
        },
      },
    };
  }
  showToast(notice.tone, notice.text);
  redrawSettings(false);
}

/** Load only the currently selected Settings sub-tab when needed; NEVER runs Doctor on config or projects. */
function ensureSettingsSubTabLoaded(
  userInitiated = false,
  opts: { allowDoctor?: boolean; silentIfLoaded?: boolean } = {},
): void {
  if (state?.connection !== "connected") return render(userInitiated);
  if (settingsPlatform.tab === "config") {
    if (settingsPlatform.configLoad.state === "idle" || settingsPlatform.configLoad.state === "error") {
      void loadSettingsConfig({ userInitiated });
      return;
    }
    if (opts.silentIfLoaded && settingsPlatform.configLoad.state === "ok") {
      render(userInitiated);
      void loadSettingsConfig({ silent: true });
      return;
    }
  } else if (settingsPlatform.tab === "projects") {
    if (settingsPlatform.projectsLoad.state === "idle" || settingsPlatform.projectsLoad.state === "error") {
      void loadSettingsProjects({ userInitiated });
      return;
    }
    if (opts.silentIfLoaded && settingsPlatform.projectsLoad.state === "ok") {
      render(userInitiated);
      void loadSettingsProjects({ silent: true });
      return;
    }
  } else if (settingsPlatform.tab === "doctor") {
    if (opts.allowDoctor && (settingsPlatform.doctorLoad.state === "idle" || settingsPlatform.doctorLoad.state === "error")) {
      void runSettingsDoctor(false, userInitiated);
      return;
    }
  }
  render(userInitiated);
}

function selectSettingsSubTab(next: SettingsSubTab): void {
  if (next === settingsPlatform.tab) return;
  settingsPlatform = { ...settingsPlatform, tab: next };
  pageFocusKeeper.aim(`[data-set-tab="${next}"]`);
  ensureSettingsSubTabLoaded(true, { allowDoctor: true, silentIfLoaded: true });
}

async function loadSettingsConfig(opts: { userInitiated?: boolean; silent?: boolean } = {}): Promise<void> {
  const userInitiated = opts.userInitiated ?? false;
  if (state?.connection !== "connected") return render(userInitiated);
  const epoch = settingsHubEpoch;
  const mine = ++settingsConfigReads;
  const hasExisting = settingsPlatform.configLoad.state === "ok";
  if (hasExisting) {
    settingsPlatform = { ...settingsPlatform, configRefreshing: true };
    render(userInitiated);
  } else {
    settingsPlatform = { ...settingsPlatform, configLoad: { state: "loading" }, configRefreshing: false };
    render(userInitiated);
  }
  const res = await bg.ask({ type: "SETTINGS_CONFIG_GET", requestId: requestId("set-cfg") });
  if (epoch !== settingsHubEpoch || mine !== settingsConfigReads) return;
  if (res?.ok) {
    const prevDirty =
      settingsPlatform.configLoad.state === "ok" &&
      isConfigDraftDirty(settingsPlatform.configLoad.data, settingsPlatform.configDraft);
    settingsPlatform = {
      ...settingsPlatform,
      configLoad: { state: "ok", data: res.state },
      configRefreshing: false,
      configDraft: prevDirty && settingsPlatform.configDraft ? settingsPlatform.configDraft : configDraftFromState(res.state),
      configError: prevDirty ? settingsPlatform.configError : null,
    };
  } else {
    const error = res ? res.error : LOST_WORKER;
    if (hasExisting && settingsPlatform.configLoad.state === "ok") {
      if (!opts.silent || userInitiated) showToast("warn", `Couldn't refresh config: ${error}`);
      settingsPlatform = { ...settingsPlatform, configRefreshing: false };
    } else {
      settingsPlatform = { ...settingsPlatform, configLoad: { state: "error", error }, configRefreshing: false };
    }
  }
  redrawSettings(false);
}

async function saveSettingsConfig(): Promise<void> {
  if (state?.connection !== "connected" || settingsPlatform.configSaving || settingsPlatform.configLoad.state !== "ok") return;
  const loaded = settingsPlatform.configLoad.data;
  const draft = settingsPlatform.configDraft ?? configDraftFromState(loaded);
  const built = buildConfigUpdates(loaded, draft);
  if (!built.ok) {
    settingsPlatform = {
      ...settingsPlatform,
      configError: { message: built.error, field: built.field },
      configNotice: null,
    };
    redrawSettings(true);
    return;
  }
  if (Object.keys(built.updates).length === 0) return;

  const epoch = settingsHubEpoch;
  const saveId = ++settingsConfigSaves;
  settingsConfigReads++;
  settingsPlatform = { ...settingsPlatform, configSaving: true, configError: null, configNotice: null };
  redrawSettings(true);
  const res = await bg.ask({ type: "SETTINGS_CONFIG_SET", requestId: requestId("set-cfg-save"), updates: built.updates });
  if (epoch !== settingsHubEpoch || saveId !== settingsConfigSaves) return;
  if (res?.ok) {
    // Invalidate any older in-flight SETTINGS_CONFIG_GET so it cannot overwrite the freshly saved config.
    settingsConfigReads++;
    const summary = res.changed.length > 0 ? `Saved ${res.changed.join(", ")} to config.yaml.` : "No changes to save.";
    settingsPlatform = {
      ...settingsPlatform,
      configSaving: false,
      configRefreshing: false,
      configLoad: { state: "ok", data: res.state },
      configDraft: configDraftFromState(res.state),
      configError: null,
      configNotice: summary,
    };
    showToast("info", summary);
  } else {
    const error = res ? res.error : LOST_WORKER;
    settingsPlatform = {
      ...settingsPlatform,
      configSaving: false,
      configError: { message: error, field: res && !res.ok ? (res.field ?? null) : null, code: res && !res.ok ? res.code : undefined },
      configNotice: null,
    };
    showToast("error", `Couldn't save config: ${error}`);
  }
  redrawSettings(true);
}

function resetSettingsConfig(): void {
  if (settingsPlatform.configSaving || settingsPlatform.configLoad.state !== "ok") return;
  settingsPlatform = {
    ...settingsPlatform,
    configDraft: configDraftFromState(settingsPlatform.configLoad.data),
    configError: null,
    configNotice: null,
  };
  redrawSettings(true);
}

async function loadSettingsProjects(opts: { userInitiated?: boolean; silent?: boolean } = {}): Promise<void> {
  const userInitiated = opts.userInitiated ?? false;
  if (state?.connection !== "connected") return render(userInitiated);
  const epoch = settingsHubEpoch;
  const mine = ++settingsProjectsReads;
  const hasExisting = settingsPlatform.projectsLoad.state === "ok";
  if (hasExisting) {
    settingsPlatform = { ...settingsPlatform, projectsRefreshing: true };
    render(userInitiated);
  } else {
    settingsPlatform = { ...settingsPlatform, projectsLoad: { state: "loading" }, projectsRefreshing: false };
    render(userInitiated);
  }
  const res = await bg.ask({ type: "SETTINGS_PROJECTS_LIST", requestId: requestId("set-projs") });
  if (epoch !== settingsHubEpoch || mine !== settingsProjectsReads) return;
  if (res?.ok) {
    settingsPlatform = {
      ...settingsPlatform,
      projectsLoad: { state: "ok", data: res.projects },
      projectsRefreshing: false,
    };
  } else {
    const error = res ? res.error : LOST_WORKER;
    if (hasExisting && settingsPlatform.projectsLoad.state === "ok") {
      if (!opts.silent || userInitiated) showToast("warn", `Couldn't refresh projects: ${error}`);
      settingsPlatform = { ...settingsPlatform, projectsRefreshing: false };
    } else {
      settingsPlatform = { ...settingsPlatform, projectsLoad: { state: "error", error }, projectsRefreshing: false };
    }
  }
  redrawSettings(false);
}

async function submitAddProject(): Promise<void> {
  if (state?.connection !== "connected" || settingsPlatform.addProject.saving) return;
  const source = settingsPlatform.addProject.source.trim();
  const name = settingsPlatform.addProject.name.trim();
  const dir = settingsPlatform.addProject.dir.trim();
  if (!source) {
    settingsPlatform = {
      ...settingsPlatform,
      addProject: { ...settingsPlatform.addProject, error: { field: "source", message: "Enter a local git repository path or clone URL." } },
    };
    redrawSettings(true);
    return;
  }
  const epoch = settingsHubEpoch;
  const opId = ++settingsAddOps;
  settingsPlatform = { ...settingsPlatform, addProject: { ...settingsPlatform.addProject, saving: true, error: null } };
  redrawSettings(true);
  const res = await bg.ask({
    type: "SETTINGS_PROJECT_ADD",
    requestId: requestId("set-proj-add"),
    source,
    ...(name ? { name } : {}),
    ...(dir ? { dir } : {}),
  });
  if (epoch !== settingsHubEpoch || opId !== settingsAddOps || !settingsPlatform.addProject.saving) return;
  if (res?.ok) {
    settingsProjectsReads++;
    settingsPlatform = {
      ...settingsPlatform,
      projectsLoad: { state: "ok", data: res.projects },
      projectsRefreshing: false,
      addProject: { ...EMPTY_ADD_PROJECT },
    };
    showToast("info", res.project.cloned ? `Cloned and added ${res.project.name}.` : `Added ${res.project.name}.`);
  } else {
    const error = res ? res.error : LOST_WORKER;
    settingsPlatform = {
      ...settingsPlatform,
      addProject: {
        ...settingsPlatform.addProject,
        saving: false,
        error: { message: error, field: res && !res.ok ? (res.field ?? null) : null, code: res && !res.ok ? res.code : undefined },
      },
    };
    showToast("error", `Couldn't add project: ${error}`);
  }
  redrawSettings(true);
}

function toggleEditProject(projectName: string): void {
  if (settingsPlatform.editProject?.saving) return;
  if (settingsPlatform.yamlEditor?.project === projectName && settingsPlatform.yamlEditor.saving) return;
  if (settingsPlatform.editProject?.project === projectName) {
    settingsPlatform = { ...settingsPlatform, editProject: null };
    return redrawSettings(true);
  }
  const list = settingsPlatform.projectsLoad.state === "ok" ? settingsPlatform.projectsLoad.data : [];
  const proj = list.find((p) => p.name === projectName);
  if (!proj) return;
  settingsPlatform = {
    ...settingsPlatform,
    editProject: { project: proj.name, name: proj.name, repo: proj.repo, saving: false, error: null },
    projectEditNotice: null,
  };
  pageFocusKeeper.aim('[data-set-edit-field="name"]');
  redrawSettings(true);
}

async function submitEditProject(): Promise<void> {
  const edit = settingsPlatform.editProject;
  if (!edit || edit.saving || state?.connection !== "connected") return;
  const list = settingsPlatform.projectsLoad.state === "ok" ? settingsPlatform.projectsLoad.data : [];
  const proj = list.find((p) => p.name === edit.project);
  if (!proj) return;
  const nextName = edit.name.trim();
  const nextRepo = edit.repo.trim();
  const nameChanged = nextName !== "" && nextName !== proj.name;
  const repoChanged = nextRepo !== "" && nextRepo !== proj.repo;
  if (!nameChanged && !repoChanged) return;

  const epoch = settingsHubEpoch;
  const opId = ++settingsEditOps;
  settingsPlatform = { ...settingsPlatform, editProject: { ...edit, saving: true, error: null } };
  redrawSettings(true);
  const res = await bg.ask({
    type: "SETTINGS_PROJECT_EDIT",
    requestId: requestId("set-proj-edit"),
    project: edit.project,
    ...(nameChanged ? { name: nextName } : {}),
    ...(repoChanged ? { repo: nextRepo } : {}),
  });
  if (epoch !== settingsHubEpoch || opId !== settingsEditOps) return;
  const currentEdit = settingsPlatform.editProject;
  if (!currentEdit || currentEdit.project !== edit.project || !currentEdit.saving) return;
  if (res?.ok) {
    settingsProjectsReads++;
    let notice: SettingsPlatformState["projectEditNotice"];
    if (res.edit.yamlRefused) {
      notice = {
        project: res.edit.name,
        tone: "warn",
        message: `Updated ${res.edit.name}, but cuddy.yaml was not changed: ${res.edit.yamlRefused}`,
      };
      showToast("warn", notice.message);
    } else if (res.edit.yamlUpdated) {
      notice = {
        project: res.edit.name,
        tone: "info",
        message: `Saved ${res.edit.name} and updated project.name in cuddy.yaml.`,
      };
      showToast("info", notice.message);
    } else {
      notice = { project: res.edit.name, tone: "info", message: `Updated ${res.edit.name}.` };
      showToast("info", notice.message);
    }
    let nextYaml = settingsPlatform.yamlEditor;
    if (nextYaml && nextYaml.project === res.edit.from) {
      if (res.edit.repointed || (res.edit.yamlUpdated && !isYamlEditorDirty(nextYaml))) {
        settingsYamlReads++;
        settingsYamlSaves++;
        nextYaml = null;
      } else {
        nextYaml = { ...nextYaml, project: res.edit.name };
      }
    }
    const nextExpanded =
      res.edit.from !== res.edit.name
        ? settingsPlatform.expandedWorkspaces.map((p) => (p === res.edit.from ? res.edit.name : p))
        : settingsPlatform.expandedWorkspaces;
    settingsPlatform = {
      ...settingsPlatform,
      projectsLoad: { state: "ok", data: res.projects },
      projectsRefreshing: false,
      editProject: null,
      projectEditNotice: notice,
      yamlEditor: nextYaml,
      expandedWorkspaces: nextExpanded,
    };
  } else {
    const error = res ? res.error : LOST_WORKER;
    settingsPlatform = {
      ...settingsPlatform,
      editProject: {
        ...currentEdit,
        saving: false,
        error: { message: error, field: res && !res.ok ? (res.field ?? null) : null, code: res && !res.ok ? res.code : undefined },
      },
    };
    showToast("error", `Couldn't update project: ${error}`);
  }
  redrawSettings(true);
}

async function setProjectArchived(name: string, archived: boolean): Promise<void> {
  if (state?.connection !== "connected" || settingsPlatform.archivingProject) return;
  if (archived && settingsPlatform.yamlEditor?.project === name && settingsPlatform.yamlEditor.saving) return;
  const epoch = settingsHubEpoch;
  const opId = ++settingsArchiveOps;
  settingsPlatform = { ...settingsPlatform, archivingProject: name };
  redrawSettings(true);
  const res = await bg.ask({ type: "SETTINGS_PROJECT_ARCHIVE", requestId: requestId("set-proj-arch"), name, archived });
  if (epoch !== settingsHubEpoch || opId !== settingsArchiveOps) return;
  if (res?.ok) {
    settingsProjectsReads++;
    if (archived && settingsPlatform.yamlEditor?.project === name) {
      settingsYamlReads++;
      settingsYamlSaves++;
    }
    if (archived && settingsPlatform.editProject?.project === name) {
      settingsEditOps++;
    }
    settingsPlatform = {
      ...settingsPlatform,
      archivingProject: null,
      projectsLoad: { state: "ok", data: res.projects },
      projectsRefreshing: false,
      editProject: archived && settingsPlatform.editProject?.project === name ? null : settingsPlatform.editProject,
      yamlEditor: archived && settingsPlatform.yamlEditor?.project === name ? null : settingsPlatform.yamlEditor,
      archivedOpen: archived ? true : settingsPlatform.archivedOpen,
    };
    showToast("info", archived ? `Archived ${res.name}.` : `Restored ${res.name}.`);
  } else {
    const error = res ? res.error : LOST_WORKER;
    settingsPlatform = { ...settingsPlatform, archivingProject: null };
    showToast("error", `Couldn't ${archived ? "archive" : "restore"} ${name}: ${error}`);
  }
  redrawSettings(true);
}

async function openProjectYaml(project: string): Promise<boolean> {
  if (state?.connection !== "connected") return false;
  if (settingsPlatform.yamlEditor?.project === project && settingsPlatform.yamlEditor.saving) return false;
  const epoch = settingsHubEpoch;
  const mine = ++settingsYamlReads;
  settingsYamlSaves++;
  const sessionId = ++settingsYamlNextSessionId;
  settingsPlatform = {
    ...settingsPlatform,
    yamlEditor: {
      sessionId,
      project,
      loading: true,
      loadError: null,
      repo: "",
      path: "",
      exists: true,
      baseText: "",
      draftText: "",
      was: null,
      parsed: null,
      parseError: null,
      refused: null,
      saving: false,
      saveError: null,
      conflict: null,
    },
  };
  redrawSettings(true);
  const res = await bg.ask({ type: "SETTINGS_PROJECT_YAML_GET", requestId: requestId("set-yaml-get"), project });
  if (epoch !== settingsHubEpoch || mine !== settingsYamlReads) return false;
  if (res?.ok) {
    const initialText = res.exists ? res.text : (res.suggestedText ?? "");
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: {
        sessionId,
        project: res.project,
        loading: false,
        loadError: null,
        repo: res.repo,
        path: res.path,
        exists: res.exists,
        baseText: initialText,
        draftText: initialText,
        was: res.was,
        parsed: res.parsed,
        parseError: res.parseError,
        refused: res.refused,
        saving: false,
        saveError: null,
        conflict: null,
      },
    };
    if (appTabOf(shown) === "settings" && settingsPlatform.tab === "projects") {
      pageFocusKeeper.aim("[data-set-yaml-text]");
    }
    redrawSettings(true);
    return true;
  }
  const error = res ? res.error : LOST_WORKER;
  settingsPlatform = {
    ...settingsPlatform,
    yamlEditor:
      settingsPlatform.yamlEditor && settingsPlatform.yamlEditor.sessionId === sessionId
        ? { ...settingsPlatform.yamlEditor, loading: false, loadError: error }
        : settingsPlatform.yamlEditor,
  };
  redrawSettings(true);
  return false;
}

async function saveProjectYaml(wasOverride?: string | null): Promise<void> {
  const editor = settingsPlatform.yamlEditor;
  if (!editor || editor.loading || editor.saving || state?.connection !== "connected") return;
  const epoch = settingsHubEpoch;
  const saveId = ++settingsYamlSaves;
  const sessionId = editor.sessionId;
  const was = wasOverride !== undefined ? wasOverride : editor.was;
  settingsPlatform = {
    ...settingsPlatform,
    yamlEditor: { ...editor, saving: true, saveError: null },
  };
  redrawSettings(true);
  const res = await bg.ask({
    type: "SETTINGS_PROJECT_YAML_SAVE",
    requestId: requestId("set-yaml-save"),
    project: editor.project,
    text: editor.draftText,
    was,
  });
  if (epoch !== settingsHubEpoch || saveId !== settingsYamlSaves) return;
  const current = settingsPlatform.yamlEditor;
  if (!current || current.sessionId !== sessionId) return;
  if (res?.ok) {
    settingsProjectsReads++;
    settingsPlatform = {
      ...settingsPlatform,
      projectsLoad: { state: "ok", data: res.projects },
      projectsRefreshing: false,
      yamlEditor: {
        ...current,
        project: res.project,
        exists: true,
        baseText: res.text,
        draftText: res.text,
        was: res.was,
        parsed: res.parsed,
        parseError: null,
        refused: null,
        saving: false,
        saveError: null,
        conflict: null,
      },
    };
    showToast("info", editor.exists ? `Saved cuddy.yaml for ${res.project}.` : `Created cuddy.yaml for ${res.project}.`);
  } else if (res && !res.ok && res.code === "FILE_CHANGED") {
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: {
        ...current,
        saving: false,
        saveError: null,
        conflict: {
          error: res.error,
          ...(res.currentText !== undefined ? { currentText: res.currentText } : {}),
          ...(res.currentWas !== undefined ? { currentWas: res.currentWas } : {}),
        },
      },
    };
    showToast("warn", "cuddy.yaml changed on disk — review before overwriting.");
  } else {
    const error = res ? res.error : LOST_WORKER;
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: { ...current, saving: false, saveError: error },
    };
    showToast("error", `Couldn't save cuddy.yaml: ${error}`);
  }
  redrawSettings(true);
}

async function reloadYamlFromDisk(): Promise<void> {
  const editor = settingsPlatform.yamlEditor;
  if (!editor || !editor.conflict || editor.saving) return;
  if (state?.connection === "connected") {
    void loadSettingsProjects({ silent: true });
    const loaded = await openProjectYaml(editor.project);
    if (loaded) showToast("info", "Reloaded cuddy.yaml from disk.");
    return;
  }
  if (editor.conflict.currentText !== undefined) {
    const diskText = editor.conflict.currentText;
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: {
        ...editor,
        exists: true,
        baseText: diskText,
        draftText: diskText,
        was: editor.conflict.currentWas ?? null,
        parsed: null,
        parseError: null,
        refused: null,
        conflict: null,
        saveError: null,
      },
    };
    showToast("info", "Reloaded cuddy.yaml from disk.");
    redrawSettings(true);
  }
}

async function runSettingsDoctor(fresh: boolean, userInitiated = false): Promise<void> {
  if (state?.connection !== "connected") return render(userInitiated);
  const epoch = settingsHubEpoch;
  const mine = ++settingsDoctorReads;
  const hasExisting = settingsPlatform.doctorLoad.state === "ok";
  settingsPlatform = hasExisting
    ? { ...settingsPlatform, doctorRefreshing: true }
    : { ...settingsPlatform, doctorLoad: { state: "loading" }, doctorRefreshing: false };
  render(userInitiated);
  const res = await bg.ask({ type: "SETTINGS_DOCTOR_RUN", requestId: requestId("set-doc"), ...(fresh ? { fresh: true } : {}) });
  if (epoch !== settingsHubEpoch || mine !== settingsDoctorReads) return;
  if (res?.ok) {
    settingsPlatform = {
      ...settingsPlatform,
      doctorLoad: { state: "ok", data: res.doctor },
      doctorRefreshing: false,
    };
  } else {
    const error = res ? res.error : LOST_WORKER;
    if (hasExisting) showToast("warn", `Couldn't re-run doctor: ${error}`);
    settingsPlatform = {
      ...settingsPlatform,
      doctorLoad: hasExisting ? settingsPlatform.doctorLoad : { state: "error", error },
      doctorRefreshing: false,
    };
  }
  redrawSettings(false);
}

function copyTextViaTextarea(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  ta.style.opacity = "0";
  document.body.append(ta);
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    ta.remove();
    prevFocus?.focus?.({ preventScroll: true });
  }
  return ok;
}

function copyDoctorCommand(cmd: string, key: string): void {
  if (!cmd) return;
  const done = () => {
    settingsPlatform = { ...settingsPlatform, copiedFixKey: key };
    redrawSettings(true);
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      if (settingsPlatform.copiedFixKey === key) {
        settingsPlatform = { ...settingsPlatform, copiedFixKey: null };
        redrawSettings(false);
      }
    }, 1_800);
  };
  const fail = () => showToast("warn", "Copy failed — select and copy the command manually.");
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(cmd).then(done, () => {
      if (copyTextViaTextarea(cmd)) done();
      else fail();
    });
  } else if (copyTextViaTextarea(cmd)) {
    done();
  } else {
    fail();
  }
}

/** Sync Save/Reset disabled flags in place while typing in Platform Config so keystrokes never trigger full innerHTML redraws. */
function syncConfigButtonsInPlace(): void {
  if (settingsPlatform.configLoad.state !== "ok") return;
  const dirty = isConfigDraftDirty(settingsPlatform.configLoad.data, settingsPlatform.configDraft);
  const connected = state?.connection === "connected";
  const saveBtn = pageEl.querySelector<HTMLButtonElement>("[data-set-config-save]");
  const resetBtn = pageEl.querySelector<HTMLButtonElement>("[data-set-config-reset]");
  if (saveBtn) saveBtn.disabled = !dirty || !connected || settingsPlatform.configSaving;
  if (resetBtn) resetBtn.disabled = !dirty || settingsPlatform.configSaving;
}

/** Sync Save/Revert disabled flags and Unsaved pill in place while typing in cuddy.yaml so editing stays 60fps flicker-free. */
function syncYamlButtonsInPlace(): void {
  const editor = settingsPlatform.yamlEditor;
  if (!editor) return;
  const connected = state?.connection === "connected";
  const dirty = isYamlEditorDirty(editor);
  const dirtyBadge = pageEl.querySelector<HTMLElement>("[data-set-yaml-dirty]");
  const saveBtn = pageEl.querySelector<HTMLButtonElement>("[data-set-yaml-save]");
  const revertBtn = pageEl.querySelector<HTMLButtonElement>("[data-set-yaml-revert]");
  if (dirtyBadge) dirtyBadge.hidden = !dirty;
  if (saveBtn) saveBtn.disabled = !connected || editor.saving || !dirty;
  if (revertBtn) revertBtn.disabled = editor.saving || editor.draftText === editor.baseText;
}

// ── Insights ────────────────────────────────────────────────────────────────

/** The Insights page as he left it: what he picked, what was read, and his change on its way. */
interface InsightsPage {
  rangeDays: InsightsRangeDays;
  project: string | null;
  load: InsightsLoad;
  refreshing: boolean;
  saving: InsightsSaving | null;
  confirmingClear: boolean;
}

let insights: InsightsPage = { rangeDays: 30, project: null, load: { state: "loading" }, refreshing: false, saving: null, confirmingClear: false };
/** Counts every read: the answer to any but the newest is stale (he picked another range, or read again). */
let insightsReads = 0;

const insightsShown = () => (insights.load.state === "ok" ? insights.load.insights : null);

function insightsModel(s: ExtensionStateSnapshot): InsightsViewModel {
  const known = [...s.projects.map((p) => p.name), ...(s.sea?.projects ?? []).map((p) => p.name)];
  return {
    ...insights,
    projects: insightsProjectsOf({ known, excluded: insightsShown()?.telemetry.excludedProjects ?? [], selected: insights.project }),
    connected: s.connection === "connected",
    now: Date.now(),
  };
}

/**
 * Read insights for the range and project picked. Read again for what is
 * shown, it stays until the answer lands (and stays, said so, if that
 * fails); for a new range or project, the page waits on it. Offline, the
 * page says so, and the hub's connecting reads it.
 */
async function loadInsights(userInitiated = false): Promise<void> {
  if (state?.connection !== "connected") return render(userInitiated);
  const { rangeDays, project } = insights;
  const mine = ++insightsReads;
  const shownNow = insightsShown();
  const again = shownNow !== null && shownNow.rangeDays === rangeDays && shownNow.project === project;
  insights = again ? { ...insights, refreshing: true } : { ...insights, load: { state: "loading" }, refreshing: false };
  render(userInitiated);
  const res = await bg.ask({ type: "INSIGHTS_GET", requestId: requestId("insights"), rangeDays, project });
  if (mine !== insightsReads) return;
  if (res?.ok) insights = { ...insights, load: { state: "ok", insights: res.insights }, refreshing: false };
  else {
    const error = res ? res.error : LOST_WORKER;
    if (again) showToast("warn", `Couldn't refresh insights: ${error}`);
    insights = { ...insights, load: again ? insights.load : { state: "error", error }, refreshing: false };
  }
  render();
}

/** He picked a range or a project: read it, unless it is what is picked already. */
function pickInsights(next: Partial<Pick<InsightsPage, "rangeDays" | "project">>): void {
  const picked = { ...insights, ...next };
  if (picked.rangeDays === insights.rangeDays && picked.project === insights.project) return;
  insights = { ...picked, confirmingClear: false };
  void loadInsights(true);
}

/** His change to tool-call recording: drawn as asked until the hub answers, then as saved, and the page read again. */
async function changeTelemetry(change: { enabled?: boolean; excludedProjects?: string[] }, done: string): Promise<void> {
  if (insights.saving || state?.connection !== "connected") return;
  insights = { ...insights, saving: { op: "config", ...change } };
  render(true);
  const res = await bg.ask({ type: "INSIGHTS_CONFIG", requestId: requestId("telemetry"), ...change });
  const shownNow = insightsShown();
  // The settings as saved show at once: the read that follows brings the coverage they change.
  if (res?.ok && shownNow) insights = { ...insights, load: { state: "ok", insights: { ...shownNow, telemetry: { ...shownNow.telemetry, ...res.settings } } } };
  insights = { ...insights, saving: null };
  if (!res?.ok) {
    showToast("error", `Couldn't change tool-call recording: ${res ? res.error : LOST_WORKER}`);
    return render();
  }
  showToast("info", done);
  void loadInsights();
}

/** His confirmed Delete collected metrics: every recorded tool call, gone. */
async function clearToolCalls(): Promise<void> {
  if (insights.saving || state?.connection !== "connected") return;
  insights = { ...insights, saving: { op: "clear" } };
  render(true);
  const res = await bg.ask({ type: "INSIGHTS_CLEAR", requestId: requestId("clear") });
  insights = { ...insights, saving: null, confirmingClear: false };
  if (!res?.ok) {
    showToast("error", `Couldn't delete the tool calls: ${res ? res.error : LOST_WORKER}`);
    return render();
  }
  showToast("info", `Deleted ${countOf(res.deleted, "tool call")}.`);
  void loadInsights();
}

pageEl.addEventListener("pointerdown", () => {
  pagePointerDown = true;
});
const onPagePointerRelease = () => {
  if (!pagePointerDown) return;
  pagePointerDown = false;
  if (pageDeferred) {
    // Wait a tick so the click ending this pointer press fires on the original control before redrawing.
    setTimeout(() => {
      if (pageDeferred && !pagePointerDown) render();
    }, 0);
  }
};
window.addEventListener("pointerup", onPagePointerRelease);
window.addEventListener("pointercancel", onPagePointerRelease);

document.addEventListener("focusin", (e) => {
  const intent = pageFocusKeeper.intent();
  if (!intent) return;
  const t = e.target;
  if (t instanceof HTMLElement && t !== document.body) {
    let matches = false;
    if (pageEl.contains(t)) {
      try {
        matches = t.matches(intent);
      } catch {
        matches = false;
      }
    }
    if (!matches) pageFocusKeeper.aim(null);
  }
});

pageEl.addEventListener("keydown", (e) => {
  const el = e.target;
  if (!(el instanceof HTMLButtonElement) || !el.hasAttribute("data-set-tab") || !pageEl.contains(el)) return;
  const idx = SETTINGS_SUB_TABS.findIndex((t) => t.id === el.dataset.setTab);
  if (idx < 0) return;
  let nextIdx = idx;
  if (e.key === "ArrowRight") nextIdx = (idx + 1) % SETTINGS_SUB_TABS.length;
  else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + SETTINGS_SUB_TABS.length) % SETTINGS_SUB_TABS.length;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = SETTINGS_SUB_TABS.length - 1;
  else return;
  e.preventDefault();
  selectSettingsSubTab(SETTINGS_SUB_TABS[nextIdx]!.id);
});

pageEl.addEventListener("submit", (e) => {
  const form = e.target;
  if (!(form instanceof HTMLFormElement) || !pageEl.contains(form)) return;
  if (form.hasAttribute("data-set-config-form")) {
    e.preventDefault();
    void saveSettingsConfig();
  } else if (form.hasAttribute("data-set-add-form")) {
    e.preventDefault();
    void submitAddProject();
  } else if (form.hasAttribute("data-set-edit-form")) {
    e.preventDefault();
    void submitEditProject();
  }
});

pageEl.addEventListener("input", (e) => {
  const el = e.target;
  if (!(el instanceof HTMLElement) || !pageEl.contains(el)) return;
  if (el instanceof HTMLInputElement && el.hasAttribute("data-set-config-field")) {
    const field = el.dataset.setConfigField;
    if (settingsPlatform.configLoad.state !== "ok") return;
    const loadedConfig = settingsPlatform.configLoad.data;
    const base = settingsPlatform.configDraft ?? configDraftFromState(loadedConfig);
    if (field === "org" || field === "base_domain" || field === "min_free_memory_mb") {
      const nextErr = settingsPlatform.configError?.field === field ? null : settingsPlatform.configError;
      settingsPlatform = {
        ...settingsPlatform,
        configDraft: { ...base, [field]: el.value },
        configError: nextErr,
        configNotice: null,
      };
      if (field === "org") {
        const preview = pageEl.querySelector<HTMLElement>("[data-set-org-preview]");
        if (preview) preview.textContent = `${el.value.trim() || loadedConfig.defaults.org}-12`;
      }
      if (nextErr === null) pageEl.querySelector(`[data-set-field-error="${field}"]`)?.remove();
      pageEl.querySelector("[data-set-config-notice]")?.remove();
      syncConfigButtonsInPlace();
    }
    return;
  }
  if (el instanceof HTMLInputElement && el.hasAttribute("data-set-add-field")) {
    const field = el.dataset.setAddField;
    if (field === "source" || field === "name" || field === "dir") {
      const nextErr = settingsPlatform.addProject.error?.field === field ? null : settingsPlatform.addProject.error;
      settingsPlatform = {
        ...settingsPlatform,
        addProject: { ...settingsPlatform.addProject, [field]: el.value, error: nextErr },
      };
      if (nextErr === null) pageEl.querySelector(`[data-set-add-error="${field}"]`)?.remove();
      const btn = pageEl.querySelector<HTMLButtonElement>("[data-set-add-submit]");
      if (btn) btn.disabled = state?.connection !== "connected" || settingsPlatform.addProject.saving || !settingsPlatform.addProject.source.trim();
    }
    return;
  }
  if (el instanceof HTMLInputElement && el.hasAttribute("data-set-edit-field") && settingsPlatform.editProject) {
    const field = el.dataset.setEditField;
    if (field === "name" || field === "repo") {
      const nextErr = settingsPlatform.editProject.error?.field === field ? null : settingsPlatform.editProject.error;
      const nextEdit = { ...settingsPlatform.editProject, [field]: el.value, error: nextErr };
      settingsPlatform = { ...settingsPlatform, editProject: nextEdit };
      if (nextErr === null) pageEl.querySelector(`[data-set-edit-error="${field}"]`)?.remove();
      const list = settingsPlatform.projectsLoad.state === "ok" ? settingsPlatform.projectsLoad.data : [];
      const proj = list.find((p) => p.name === nextEdit.project);
      const btn = pageEl.querySelector<HTMLButtonElement>("[data-set-edit-save]");
      if (btn && proj) btn.disabled = state?.connection !== "connected" || nextEdit.saving || !isEditProjectDirty(proj, nextEdit);
    }
    return;
  }
  if (el instanceof HTMLTextAreaElement && el.hasAttribute("data-set-yaml-text") && settingsPlatform.yamlEditor) {
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: { ...settingsPlatform.yamlEditor, draftText: el.value, saveError: null },
    };
    pageEl.querySelector("[data-set-yaml-save-error]")?.remove();
    syncYamlButtonsInPlace();
  }
});

pageEl.addEventListener(
  "toggle",
  (e) => {
    const el = e.target;
    if (!(el instanceof HTMLDetailsElement) || !pageEl.contains(el)) return;
    if (el.hasAttribute("data-set-archived-fold")) {
      settingsPlatform = { ...settingsPlatform, archivedOpen: el.open };
      return;
    }
    const wsProj = el.dataset.setWsFold;
    if (wsProj) {
      const rest = settingsPlatform.expandedWorkspaces.filter((p) => p !== wsProj);
      settingsPlatform = { ...settingsPlatform, expandedWorkspaces: el.open ? [...rest, wsProj] : rest };
    }
  },
  true,
);

pageEl.addEventListener("click", (e) => {
  const el = e.target instanceof Element ? e.target.closest<HTMLButtonElement>("button") : null;
  if (!el || el.disabled || !pageEl.contains(el)) return;
  if (el.hasAttribute("data-app-backend-refresh")) {
    bg.post({ type: "BACKEND_REFRESH" });
    return showToast("info", "Asked the hub for its terminal backend again.");
  }
  const backend = pressedBackend(el, state?.terminalBackend ?? null);
  if (backend) return void switchBackend(backend);

  // Settings sub-tabs & actions
  const setTab = SETTINGS_SUB_TABS.find((t) => t.id === el.dataset.setTab)?.id;
  if (setTab) return selectSettingsSubTab(setTab);
  if (el.hasAttribute("data-set-config-refresh")) {
    return void loadSettingsConfig({ userInitiated: true });
  }
  if (el.hasAttribute("data-set-config-retry")) return void loadSettingsConfig({ userInitiated: true });
  if (el.hasAttribute("data-set-config-reset")) return resetSettingsConfig();
  if (el.hasAttribute("data-set-projects-refresh")) {
    return void loadSettingsProjects({ userInitiated: true });
  }
  if (el.hasAttribute("data-set-projects-retry")) return void loadSettingsProjects({ userInitiated: true });
  if (el.hasAttribute("data-set-add-toggle")) {
    if (settingsPlatform.addProject.saving) return;
    const open = !settingsPlatform.addProject.open;
    settingsPlatform = {
      ...settingsPlatform,
      addProject: open ? { ...EMPTY_ADD_PROJECT, open: true } : { ...EMPTY_ADD_PROJECT },
    };
    pageFocusKeeper.aim(open ? '[data-set-add-field="source"]' : "[data-set-add-toggle]");
    return redrawSettings(true);
  }
  if (el.hasAttribute("data-set-add-cancel")) {
    if (settingsPlatform.addProject.saving) return;
    settingsPlatform = { ...settingsPlatform, addProject: { ...EMPTY_ADD_PROJECT } };
    pageFocusKeeper.aim("[data-set-add-toggle]");
    return redrawSettings(true);
  }
  if (el.dataset.setProjYaml) return void openProjectYaml(el.dataset.setProjYaml);
  if (el.dataset.setProjEdit) return toggleEditProject(el.dataset.setProjEdit);
  if (el.hasAttribute("data-set-edit-cancel")) {
    if (settingsPlatform.editProject?.saving) return;
    const closedEdit = settingsPlatform.editProject?.project ?? null;
    settingsPlatform = { ...settingsPlatform, editProject: null };
    if (closedEdit) pageFocusKeeper.aim(`[data-set-proj-edit="${escapeCssAttr(closedEdit)}"]`);
    return redrawSettings(true);
  }
  if (el.dataset.setProjArchive) return void setProjectArchived(el.dataset.setProjArchive, true);
  if (el.dataset.setProjUnarchive) return void setProjectArchived(el.dataset.setProjUnarchive, false);
  if (el.hasAttribute("data-set-yaml-close")) {
    const closedYaml = settingsPlatform.yamlEditor?.project ?? null;
    settingsYamlReads++;
    settingsYamlSaves++;
    settingsPlatform = { ...settingsPlatform, yamlEditor: null };
    if (closedYaml) pageFocusKeeper.aim(`[data-set-proj-yaml="${escapeCssAttr(closedYaml)}"]`);
    return redrawSettings(true);
  }
  if (el.hasAttribute("data-set-yaml-save")) return void saveProjectYaml();
  if (el.hasAttribute("data-set-yaml-revert") && settingsPlatform.yamlEditor) {
    if (settingsPlatform.yamlEditor.saving) return;
    settingsPlatform = {
      ...settingsPlatform,
      yamlEditor: {
        ...settingsPlatform.yamlEditor,
        draftText: settingsPlatform.yamlEditor.baseText,
        saveError: null,
        conflict: null,
      },
    };
    return redrawSettings(true);
  }
  if (el.hasAttribute("data-set-yaml-reload")) return void reloadYamlFromDisk();
  if (el.hasAttribute("data-set-yaml-overwrite") && settingsPlatform.yamlEditor?.conflict) {
    return void saveProjectYaml(settingsPlatform.yamlEditor.conflict.currentWas ?? null);
  }
  if (el.hasAttribute("data-set-doctor-run")) {
    const fresh = settingsPlatform.doctorLoad.state === "ok";
    return void runSettingsDoctor(fresh, true);
  }
  if (el.dataset.setCopyCmd !== undefined) {
    return copyDoctorCommand(el.dataset.setCopyCmd, el.dataset.setCopyKey ?? el.dataset.setCopyCmd);
  }

  // Insights
  const range = INSIGHTS_RANGE_DAYS.find((d) => String(d) === el.dataset.insRange);
  if (range !== undefined) return pickInsights({ rangeDays: range });
  if (el.hasAttribute("data-ins-refresh") || el.hasAttribute("data-ins-retry")) return void loadInsights(true);
  if (el.hasAttribute("data-ins-clear")) {
    insights = { ...insights, confirmingClear: true };
    pageFocusKeeper.aim("[data-ins-clear-cancel]");
    return render(true);
  }
  if (el.hasAttribute("data-ins-clear-cancel")) {
    insights = { ...insights, confirmingClear: false };
    pageFocusKeeper.aim("[data-ins-clear]");
    return render(true);
  }
  if (el.hasAttribute("data-ins-clear-confirm")) return void clearToolCalls();
});

pageEl.addEventListener("change", (e) => {
  const el = e.target;
  if (el instanceof HTMLInputElement && el.dataset.setConfigField === "quiet_nudges") {
    if (settingsPlatform.configLoad.state !== "ok") return;
    const base = settingsPlatform.configDraft ?? configDraftFromState(settingsPlatform.configLoad.data);
    const nextErr = settingsPlatform.configError?.field === "quiet_nudges" ? null : settingsPlatform.configError;
    settingsPlatform = {
      ...settingsPlatform,
      configDraft: { ...base, quiet_nudges: el.checked },
      configError: nextErr,
      configNotice: null,
    };
    if (nextErr === null) pageEl.querySelector('[data-set-field-error="quiet_nudges"]')?.remove();
    pageEl.querySelector("[data-set-config-notice]")?.remove();
    syncConfigButtonsInPlace();
    return;
  }
  if (el instanceof HTMLSelectElement && el.hasAttribute("data-ins-project")) return pickInsights({ project: el.value || null });
  const shownNow = insightsShown();
  if (!(el instanceof HTMLInputElement) || !shownNow) return;
  if (el.hasAttribute("data-ins-enabled")) return void changeTelemetry({ enabled: el.checked }, el.checked ? "Tool-call recording is on." : "Tool-call recording is off.");
  const project = el.dataset.insExclude;
  if (project === undefined) return;
  const others = shownNow.telemetry.excludedProjects.filter((p) => p !== project);
  void changeTelemetry({ excludedProjects: el.checked ? [...others, project] : others }, el.checked ? `${project} is never recorded.` : `${project} is no longer excluded.`);
});

/** Links to the hub's own ticket and project pages (in a ticket's Markdown) open here, in the Sea. */
interceptHubLinks(document, () => (state ? hubOriginOf(state.settings) : null), (route) => seaNav.open(route));

function handleBgMessage(msg: BgToPanelMessage): void {
  if (msg.type === "STATE_SNAPSHOT") {
    const was = state?.connection ?? null;
    const recovered = workerLost;
    workerLost = false;
    state = msg.state;
    const nextHubOrigin = hubOriginOf(msg.state.settings);
    let hubSwitched = false;
    if (currentHubOrigin === null) {
      currentHubOrigin = nextHubOrigin;
    } else if (nextHubOrigin !== currentHubOrigin) {
      currentHubOrigin = nextHubOrigin;
      hubSwitched = true;
      resetSettingsForHubSwitch();
    }
    const activeTab = appTabOf(shown);
    const justConnected = state.connection === "connected" && (was !== "connected" || recovered);
    // The hub came back (or switched, or first answered, or the worker reconnected) while Insights or Settings shows: read the active view now.
    if (activeTab === "insights" && (justConnected || (hubSwitched && state.connection === "connected"))) {
      return void loadInsights();
    }
    if (activeTab === "settings") {
      if (hubSwitched) {
        if (state.connection === "connected") return ensureSettingsSubTabLoaded(false, { allowDoctor: false });
        return render(true);
      }
      if (justConnected) {
        return ensureSettingsSubTabLoaded(false, { allowDoctor: false, silentIfLoaded: true });
      }
    }
    render();
    return;
  }
  // The background's own TOASTs speak of the active tab and its Side Panel, which says them; this page has its own.
  seaActions.handleMessage(msg);
}

window.addEventListener("pagehide", (e) => {
  // Kept in the back/forward cache, the page comes back: its dropped port must still reconnect then.
  if (e.persisted) return;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = null;
  window.removeEventListener("pointerup", onPagePointerRelease);
  window.removeEventListener("pointercancel", onPagePointerRelease);
  bg.close();
  seaNav.destroy();
});

// ── Start ───────────────────────────────────────────────────────────────────

history.replaceState(null, "", formatFullTabHash(shown));
const start = seaRouteOf(shown);
if (start && start.view !== "overview") {
  following = true;
  seaNav.open(start);
  following = false;
}
showView();
bg.post({ type: "STATE_GET" });
