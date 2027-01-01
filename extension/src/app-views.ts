/**
 * The full-tab workspace's top bar and its Settings page (app.ts): a summary
 * of the hub this browser talks to, where only the terminal backend new runs
 * start in can be switched (backend-choice.ts). The hub, its token and site
 * access are changed in the Side Panel's Settings (⚙), so there is one place
 * to change a hub. Insights is insights-view.ts's. Built as escaped strings
 * (pure, testable without a DOM), as sea-view.ts is.
 */
import type { ChromeMachineDetail, ChromeSelectableBackend, ChromeTerminalBackendInfo } from "../../src/core/chrome-protocol";
import { cls, html, type Html } from "../../src/web/html";
import type { FullTabRoute } from "./app-route";
import { backendNote, backendSwitchHtml } from "./backend-choice";
import type { ExtensionStateSnapshot } from "./messages";
import { CAPABILITY_LABELS, CONNECTION_WORD, connectionTitle, formatInstalledVersion, formatMachineStateLabel, hubOriginOf } from "./session-format";
import {
  createInitialSettingsPlatformState,
  doctorSubTabHtml,
  platformConfigCardsHtml,
  projectsSubTabHtml,
  settingsSubTabsHtml,
  type SettingsPlatformState,
  type SettingsSubTab,
} from "./settings-view";

/** The top bar's tabs, in order: each its route and its label. */
export const APP_TABS: readonly { view: "sea" | "insights" | "settings"; label: string }[] = [
  { view: "sea", label: "Sea" },
  { view: "insights", label: "Insights" },
  { view: "settings", label: "Settings" },
];

/** The top bar tab a route belongs to: a project or a ticket is on the Sea. */
export const appTabOf = (route: FullTabRoute): "sea" | "insights" | "settings" => (route.view === "insights" || route.view === "settings" ? route.view : "sea");

/** The browser tab's title for a route. */
export function appTitle(route: FullTabRoute): string {
  const what = route.view === "project" ? route.project : route.view === "ticket" ? route.slug : APP_TABS.find((t) => t.view === route.view)!.label;
  return `${what} · cuddy`;
}

const machineRow = (m: ChromeMachineDetail): Html =>
  html`<li class="${cls("app-machine", `is-${m.state}`)}"><span class="app-machine-name">${m.name}${m.home && html` <span class="app-tag">Home</span>`}</span><span class="app-machine-state">${formatMachineStateLabel(m.state)}</span><span class="app-machine-meta">${[m.host ?? m.target, m.version].filter(Boolean).join(" · ")}</span></li>`;

function backendCard(tb: ChromeTerminalBackendInfo | null, connected: boolean, saving: ChromeSelectableBackend | null): Html {
  const refresh = connected && html`<button type="button" class="btn sm ghost" data-app-backend-refresh>Refresh</button>`;
  if (!tb) {
    return html`<section class="app-card app-card-wide" aria-labelledby="app-backend-h"><div class="app-card-h"><h2 id="app-backend-h">Terminal backend</h2>${refresh}</div><p class="app-quiet">${
      connected ? "This hub did not advertise terminal backend details." : "Connect to a hub to see its terminal backend and machines."
    }</p></section>`;
  }
  const daemon = tb.capabilities.daemonControl
    ? tb.daemon
      ? [tb.daemon.running ? "Running" : "Stopped", tb.daemon.version, tb.daemon.homeHost && `on ${tb.daemon.homeHost}`].filter(Boolean).join(" · ")
      : "Unknown"
    : null;
  const choose = backendSwitchHtml(tb, saving, connected);
  const note = backendNote(tb);
  return html`<section class="app-card app-card-wide" aria-labelledby="app-backend-h">
  <div class="app-card-h"><h2 id="app-backend-h">Terminal backend</h2>${refresh}</div>
  <dl class="app-dl">
    <dt>Backend</dt><dd>${tb.label}${tb.version && html` <code>${tb.version.startsWith("v") ? tb.version : `v${tb.version}`}</code>`}</dd>
    ${choose && html`<dt>New runs in</dt><dd>${choose}</dd>`}
    ${daemon !== null && html`<dt>Daemon</dt><dd>${daemon}</dd>`}
    <dt>Can</dt><dd class="app-caps">${CAPABILITY_LABELS.map(([key, label]) => html`<span class="cap-chip" data-cap="${key}" data-supported="${String(Boolean(tb.capabilities[key]))}">${label}</span>`)}${
      note && html`<span class="backend-note" data-backend-note>${note}</span>`
    }</dd>
  </dl>
  ${
    tb.capabilities.machines &&
    html`<h3 class="app-sub">Machines <span class="tnum">${tb.machines.length}</span></h3>${
      tb.machines.length > 0 ? html`<ul class="app-machines">${tb.machines.map(machineRow)}</ul>` : html`<p class="app-quiet">No machines yet.</p>`
    }`
  }
</section>`;
}

const SETTINGS_HEADING: Readonly<Record<SettingsSubTab, string>> = {
  config: "Connection & platform",
  projects: "Projects & cuddy.yaml",
  doctor: "Doctor",
};

/**
 * Settings: the hub this browser talks to, the installed build, the hub's
 * terminal backend, plus Platform Config (~/.cuddy/config.yaml), Projects &
 * cuddy.yaml editor, and on-demand Doctor (`platform` defaults cleanly to
 * the `config` tab for backward-compatible callers). Pure.
 */
export function settingsViewHtml(
  state: ExtensionStateSnapshot,
  extensionId: string,
  backendSaving: ChromeSelectableBackend | null = null,
  platform: SettingsPlatformState = createInitialSettingsPlatformState(),
  now: number = Date.now(),
): string {
  const connected = state.connection === "connected";
  const update = state.updateAvailable
    ? `Update ready on the hub${state.serverBuildId ? `: build ${state.serverBuildId.slice(0, 7)}` : ""}`
    : connected && state.serverBuildId
      ? "Up to date with the hub"
      : null;
  const liveBackendId: ChromeSelectableBackend | null =
    connected && (state.terminalBackend?.id === "hc" || state.terminalBackend?.id === "tmux") ? state.terminalBackend.id : null;

  const body =
    platform.tab === "projects"
      ? projectsSubTabHtml(platform, connected)
      : platform.tab === "doctor"
        ? doctorSubTabHtml(platform, connected, now)
        : html`<div class="app-cards">
    <section class="app-card" aria-labelledby="app-hub-h">
      <div class="app-card-h"><h2 id="app-hub-h">Hub</h2><span class="app-status" data-state="${state.connection}" title="${connectionTitle(state)}"><span class="conn-dot" aria-hidden="true"></span>${CONNECTION_WORD[state.connection]}</span></div>
      <dl class="app-dl">
        <dt>Address</dt><dd><code data-app-hub>${hubOriginOf(state.settings)}</code></dd>
        ${!connected && state.connectionError && html`<dt>Why</dt><dd class="app-why">${state.connectionError}</dd>`}
      </dl>
    </section>
    <section class="app-card" aria-labelledby="app-ext-h">
      <div class="app-card-h"><h2 id="app-ext-h">Extension</h2></div>
      <dl class="app-dl">
        <dt>Installed</dt><dd>${formatInstalledVersion(state.clientVersion, state.clientBuildId)}</dd>
        ${update && html`<dt>Updates</dt><dd>${update}</dd>`}
        ${extensionId && html`<dt>ID</dt><dd><code>${extensionId}</code></dd>`}
        <dt>Side panel</dt><dd>${state.sidePanelMode === "global" ? "One shared by every tab" : "One per tab"}</dd>
      </dl>
    </section>
    ${backendCard(connected ? state.terminalBackend : null, connected, backendSaving)}
    ${platformConfigCardsHtml(platform, connected, liveBackendId)}
  </div>
  <p class="app-note">The hub connection, its token, site access and the developer switches live in the cuddy Side Panel's Settings (⚙); this page only reads them. The terminal backend for new runs can be switched right here too.</p>`;

  return html`<section class="app-page set-page" data-app-view="settings" data-set-active-tab="${platform.tab}" aria-labelledby="app-settings-h">
  <div class="set-head">
    <header class="app-page-h"><p class="sv-kicker">Settings</p><h1 id="app-settings-h">${SETTINGS_HEADING[platform.tab]}</h1></header>
    ${settingsSubTabsHtml(platform)}
  </div>
  <div class="set-panel" role="tabpanel" id="set-panel-${platform.tab}" aria-labelledby="set-tab-${platform.tab}">
    ${body}
  </div>
</section>`.text;
}

/**
 * Structural render signature for the Settings page that excludes live-edited
 * draft text and in-place DOM tweaks (`configDraft`, form input values,
 * `yamlEditor.draftText`, inline error/notice removals, `<details>` folds).
 * Background `STATE_SNAPSHOT` pushes with an unchanged signature skip
 * `innerHTML` replacement so native textarea Undo/Redo, height, caret, and
 * open `<details>` folds stay intact; explicit UI actions bump `uiRev`.
 */
export function settingsExternalRenderKey(
  state: ExtensionStateSnapshot,
  extensionId: string,
  backendSaving: ChromeSelectableBackend | null,
  platform: SettingsPlatformState,
  uiRev: number,
): string {
  const stablePlatform: SettingsPlatformState = {
    ...platform,
    configDraft: null,
    configError: null,
    configNotice: null,
    addProject: { ...platform.addProject, source: "", name: "", dir: "", error: null },
    editProject: platform.editProject
      ? { ...platform.editProject, name: "", repo: "", error: null }
      : null,
    archivedOpen: false,
    expandedWorkspaces: [],
    yamlEditor: platform.yamlEditor
      ? { ...platform.yamlEditor, draftText: "", saveError: null }
      : null,
  };
  return `${uiRev}\0${platform.yamlEditor?.sessionId ?? 0}\0${settingsViewHtml(state, extensionId, backendSaving, stablePlatform, 0)}`;
}
