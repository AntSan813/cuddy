/**
 * Unified Harness Configuration Popover, live per-session feature
 * gating, notify-on-attach for CLI terminals, Browser Control sharing, Telemetry
 * captions, bidirectional session-follow, and MV3 background messaging.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import {
  defaultHarnessFeatures,
  formatSessionBrief,
  type AnnotationThread,
  type ChromeSessionSummary,
  type ChromeTelemetrySettings,
  type ChromeTicketSummary,
  type LoopSnapshot,
} from "../src/core/chrome-protocol";
import { browserControlToggleView } from "../extension/src/agent-access";
import { toggleAgentAccessWithPermission } from "../extension/src/agent-access-ui";
import {
  CLI_BRIEF_BLOCKED_NOTE,
  HARNESS_MODAL_CONTROLS,
  effectiveHarnessStatus,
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
  telemetryFeatureCaption,
  type HarnessModalModel,
} from "../extension/src/harness-modal";
import type { ExtensionStateSnapshot, PanelHubRequest, PanelToBgMessage } from "../extension/src/messages";
import { mountSeaNav } from "../extension/src/sea-nav";
import {
  CHATS_GROUP_NAME,
  groupAndFilterSessions,
  resolveTabSessionKey,
  restoreWorkspaceTab,
  sessionGroupOf,
  sessionSearchHaystack,
  TICKET_GROUP_NAME,
} from "../extension/src/session-format";
import {
  adoptedSessions,
  detachedSessions,
  followSessionKeys,
  normalizeKnownRunTerminals,
  sessionKeyMoves,
  syncKnownRunTerminals,
} from "../extension/src/session-follow";
import { mountTasksView, type TasksView } from "../extension/src/tasks-view";
import { ThreadShotCache } from "../extension/src/thread-shots";
import { FakeDocument, FakeElement, FakeEvent, FakeFormElement } from "./fake-dom";

const ROOT = resolve(import.meta.dir, "..");
const NOW = 1_800_000_000_000;
const tick = () => new Promise((r) => setTimeout(r, 0));

const makeSession = (over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary => ({
  key: "hc:t5",
  target: "t5",
  backend: "hc",
  kind: "agent",
  terminalAddress: "t5",
  hcAddress: "t5",
  name: "styles chat",
  harness: "agy",
  machine: "dev-server",
  folder: "/scratch",
  ticketSlug: null,
  ticketTitle: null,
  status: "idle",
  blockedKind: null,
  message: null,
  controllable: true,
  reachable: true,
  harnessStatus: "off",
  toolReadiness: "cli",
  ...over,
});

const draftTicket: ChromeTicketSummary = {
  slug: "chat-1",
  title: "Ship the styles",
  status: "in_progress",
  project: "chat",
  draft: true,
};

const sampleLoop = (slug: string): LoopSnapshot => ({
  ticketSlug: slug,
  revision: 1,
  startedAt: NOW - 60_000,
  updatedAt: NOW,
  nodes: [
    { id: "plan", label: "Plan", state: "done", dependsOn: [], actor: "agent", reason: null, startedAt: NOW - 60_000, finishedAt: NOW - 30_000, taskIds: [], artifacts: [] },
    { id: "build", label: "Build", state: "active", dependsOn: ["plan"], actor: "agent", reason: null, startedAt: NOW - 30_000, finishedAt: null, taskIds: [], artifacts: [] },
  ],
  warnings: [],
});

// ── Shared Browser Control helper ───────────────────────────────────────────

describe("agent-access.ts & agent-access-ui.ts: shared Browser Control toggle across all 5 states", () => {
  test("browserControlToggleView handles local, granted, stopped, off, and unavailable/null", () => {
    expect(browserControlToggleView("local", "http://localhost:3000/app")).toEqual({
      eligible: true,
      checked: true,
      host: "localhost:3000",
      status: "Allowed on this site",
      note: null,
      needsPermissionPrompt: false,
    });
    expect(browserControlToggleView("granted", "https://github.com/org/repo")).toEqual({
      eligible: true,
      checked: true,
      host: "github.com",
      status: "Allowed on this site",
      note: null,
      needsPermissionPrompt: false,
    });
    expect(browserControlToggleView("stopped", "http://localhost:3000/app")).toEqual({
      eligible: true,
      checked: false,
      host: "localhost:3000",
      status: "Paused on this site",
      note: null,
      needsPermissionPrompt: false,
    });
    expect(browserControlToggleView("off", "https://github.com/org/repo")).toEqual({
      eligible: true,
      checked: false,
      host: "github.com",
      status: "Off on this site",
      note: null,
      needsPermissionPrompt: true,
    });
    const unavail = browserControlToggleView("unavailable", "chrome://extensions");
    expect(unavail).toMatchObject({
      eligible: false,
      checked: false,
      host: null,
      status: "Unavailable on browser pages",
      needsPermissionPrompt: false,
    });
    expect(unavail.note).toContain("chrome://");

    const noTab = browserControlToggleView(null, null);
    expect(noTab).toMatchObject({
      eligible: false,
      checked: false,
      host: null,
      status: "No web page open",
      needsPermissionPrompt: false,
    });
    expect(noTab.note).toContain("Open a web page");
  });

  test("toggleAgentAccessWithPermission requests single-origin permission only when turning a non-local site on", async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const permRequests: unknown[] = [];
    const changes: [number, string, boolean][] = [];
    const busyEvents: boolean[] = [];
    let permResult = true;

    (globalThis as Record<string, unknown>).chrome = {
      permissions: {
        request: async (opts: unknown) => {
          permRequests.push(opts);
          return permResult;
        },
      },
    };
    try {
      // local -> stopped: no permission prompt, flips directly to false.
      toggleAgentAccessWithPermission({ tabId: 7, url: "http://localhost:3000/a" }, "local", (id, url, ok) => changes.push([id, url, ok]));
      expect(permRequests).toEqual([]);
      expect(changes).toEqual([[7, "http://localhost:3000/a", false]]);

      // stopped -> local: no permission prompt, flips directly to true.
      toggleAgentAccessWithPermission({ tabId: 7, url: "http://localhost:3000/a" }, "stopped", (id, url, ok) => changes.push([id, url, ok]));
      expect(permRequests).toEqual([]);
      expect(changes.at(-1)).toEqual([7, "http://localhost:3000/a", true]);

      // off -> granted: synchronously requests single-origin permission, toggles busy, fires onChange only on grant.
      permResult = false;
      toggleAgentAccessWithPermission(
        { tabId: 9, url: "https://github.com/org/repo" },
        "off",
        (id, url, ok) => changes.push([id, url, ok]),
        (b) => busyEvents.push(b),
      );
      await tick();
      expect(permRequests).toEqual([{ origins: ["https://github.com/*"] }]);
      expect(busyEvents).toEqual([true, false]);
      expect(changes).toHaveLength(2);

      permResult = true;
      toggleAgentAccessWithPermission(
        { tabId: 9, url: "https://github.com/org/repo" },
        "off",
        (id, url, ok) => changes.push([id, url, ok]),
        (b) => busyEvents.push(b),
      );
      await tick();
      expect(changes.at(-1)).toEqual([9, "https://github.com/org/repo", true]);

      // unavailable: no-op.
      toggleAgentAccessWithPermission({ tabId: 10, url: "chrome://settings" }, "unavailable", (id, url, ok) => changes.push([id, url, ok]));
      expect(changes).toHaveLength(3);

      // Synchronous throw from chrome.permissions.request (e.g. non-default port URL in MV3) calls setBusy(false) and never wedges browserBusy.
      const syncBusyEvents: boolean[] = [];
      (globalThis as Record<string, unknown>).chrome = {
        permissions: {
          request: () => {
            throw new Error("Invalid value for origin pattern https://staging.example.com:8443/*");
          },
        },
      };
      expect(() =>
        toggleAgentAccessWithPermission(
          { tabId: 11, url: "https://staging.example.com:8443/app" },
          "off",
          (id, url, ok) => changes.push([id, url, ok]),
          (b) => syncBusyEvents.push(b),
        ),
      ).not.toThrow();
      expect(syncBusyEvents).toEqual([true, false]);
      expect(changes).toHaveLength(3);
    } finally {
      if (prevChrome === undefined) delete (globalThis as Record<string, unknown>).chrome;
      else (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });
});

// ── Pure harness-modal.ts renderers ─────────────────────────────────────────

describe("harness-modal.ts: subbar pill, unified Harness Configuration popover, and notify-on-attach", () => {
  test("subbar icon button: Workspace, Harness: On, Harness: Off, muted Shell, and hidden for null/orchestrator/host-auth", () => {
    expect(harnessPillModel(null)).toBeNull();
    expect(harnessPillHtml(null)).toBe("");
    expect(harnessPillModel(makeSession({ role: "orchestrator" }))).toBeNull();
    expect(harnessPillModel(makeSession({ role: "host-auth" }))).toBeNull();

    const wsModel = harnessPillModel(makeSession({ key: "run:4", harnessStatus: "workspace", ticketSlug: "app-1" }));
    expect(wsModel).toMatchObject({ state: "workspace", label: "Harness: Workspace", title: "Harness: Workspace — click to configure" });
    const wsHtml = harnessPillHtml(wsModel, true);
    expect(wsHtml).toContain('data-harness-toggle data-harness-state="workspace"');
    expect(wsHtml).toContain('aria-label="Harness: Workspace"');
    expect(wsHtml).toContain('aria-expanded="true"');
    expect(wsHtml).toContain("harness-icon-workspace");

    const onModel = harnessPillModel(makeSession({ key: "run:9", harnessStatus: "adopted", ticketSlug: "chat-1" }));
    expect(onModel).toMatchObject({ state: "on", label: "Harness: On", title: "Harness: On — click to configure" });
    const onHtml = harnessPillHtml(onModel);
    expect(onHtml).toContain('data-harness-toggle data-harness-state="on"');
    expect(onHtml).toContain('aria-label="Harness: On"');
    expect(onHtml).toContain('aria-expanded="false"');
    expect(onHtml).toContain("harness-pill-dot");

    const offModel = harnessPillModel(makeSession({ harnessStatus: "off", toolReadiness: "cli" }));
    expect(offModel).toMatchObject({ state: "off", label: "Harness: Off", title: "Harness: Off — click to configure" });
    const offHtml = harnessPillHtml(offModel);
    expect(offHtml).toContain('data-harness-toggle data-harness-state="off"');
    expect(offHtml).not.toContain("harness-pill-dot");

    const shellModel = harnessPillModel(makeSession({ kind: "shell", harness: "shell", harnessStatus: "off", toolReadiness: "shell" }));
    expect(shellModel).toMatchObject({ state: "shell", label: "Shell terminal", title: "Shell terminal — click for details" });
    const shellHtml = harnessPillHtml(shellModel);
    expect(shellHtml).toContain('data-harness-toggle data-harness-state="shell"');
    expect(shellHtml).toContain('aria-label="Shell terminal"');

    // Older hub fallback without harnessStatus field.
    expect(effectiveHarnessStatus(makeSession({ harnessStatus: undefined, ticketSlug: null }))).toBe("off");
    expect(effectiveHarnessStatus(makeSession({ harnessStatus: undefined, ticketSlug: "app-1" }))).toBe("adopted");
    expect(effectiveToolReadiness(makeSession({ toolReadiness: undefined, kind: "shell", harness: "shell" }))).toBe("shell");
    expect(effectiveToolReadiness(makeSession({ toolReadiness: undefined, kind: "agent", harness: "claude" }))).toBe("cli");
  });

  test("telemetryFeatureCaption handles all 4 honest captions (global on, global off, project excluded, session paused)", () => {
    const globalOn: ChromeTelemetrySettings = { enabled: true, excludedProjects: ["payroll-api"] };
    const globalOff: ChromeTelemetrySettings = { enabled: false, excludedProjects: [] };

    expect(telemetryFeatureCaption(false, globalOn, "app")).toBe("Paused for this session — excluded from Insights");
    expect(telemetryFeatureCaption(true, globalOn, "payroll-api")).toBe("Excluded by project settings (payroll-api)");
    expect(telemetryFeatureCaption(true, globalOff, "app")).toBe("Tool calls off globally; records attention spans here");
    expect(telemetryFeatureCaption(true, globalOn, "app")).toBe("Records tool calls & attention spans for Insights");
    expect(telemetryFeatureCaption(true, null, "app")).toBe("Records tool calls & attention spans for Insights");
  });

  test("Unified popover in off / shell states: anchored markup, 4 switches, pre-configure toggles, live Browser Control even on shell, and XSS escaping", () => {
    const base: HarnessModalModel = {
      status: "off",
      mode: "enable",
      sessionKey: "hc:t5",
      sessionTitle: 'Fix <script> & "quotes"',
      harness: "claude",
      backend: "hc",
      terminalAddress: "t5",
      toolReadiness: "native",
      ticketSlug: null,
      project: "app",
      features: defaultHarnessFeatures({ isDraft: true }),
      telemetry: { enabled: true, excludedProjects: [] },
      browserControl: browserControlToggleView("local", "http://localhost:3000/app"),
      firstTaskDraft: 'Test "draft" <b>',
      busy: false,
      connected: true,
      error: null,
    };

    const nativeHtml = harnessModalHtml(base);
    expect(nativeHtml).toContain("hm-popover-wrap");
    expect(nativeHtml).not.toContain("hm-backdrop");
    expect(nativeHtml).toContain('data-harness-dialog data-status="off" data-mode="enable"');
    expect(nativeHtml).toContain("Harness configuration");
    expect(nativeHtml).toContain('data-harness-status-pill="off">Off<');
    expect(nativeHtml).toContain('data-readiness="native"');
    expect(nativeHtml).toContain("Tools wired");
    expect(nativeHtml).toContain("Direct <code>task_*</code> tools");
    expect(nativeHtml).not.toContain("MCP");
    expect(nativeHtml).not.toContain("data-harness-brief-on-attach");
    expect(nativeHtml).toContain('aria-checked="true" aria-label="Tasks &amp; Pins" data-harness-feature="tasks"');
    expect(nativeHtml).toContain('aria-checked="false" aria-label="Dev Loop" data-harness-feature="loop"');
    expect(nativeHtml).toContain('aria-checked="true" aria-label="Browser Control for localhost:3000" data-harness-browser-access');
    expect(nativeHtml).toContain("Allowed on this site");
    expect(nativeHtml).toContain('aria-checked="true" aria-label="Telemetry / Insights" data-harness-feature="telemetry"');
    expect(nativeHtml).toContain("Never edits your global Claude, Codex, Antigravity, or Pi config files. Never kills or restarts this terminal.");
    expect(nativeHtml).toContain('data-harness-first-task value="Test &quot;draft&quot; &lt;b&gt;"');
    expect(nativeHtml).toContain('placeholder="Optional first task…"');
    expect(nativeHtml).toContain("Fix &lt;script&gt; &amp; &quot;quotes&quot;");
    expect(nativeHtml).not.toContain("<script>");
    expect(nativeHtml).toMatch(/data-harness-confirm-enable>Attach harness</);
    expect(nativeHtml).toContain("claude · hc:t5");

    // CLI off state: plain-English readiness + Notify-on-Attach checkbox checked by default, unchecked when toggled off, hidden when both tasks & loop are off.
    const cliOffSess = makeSession({ harnessStatus: "off", toolReadiness: "cli" });
    const cliOffDefault = harnessModalHtml(
      harnessModalModelFromSession(cliOffSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
      }),
    );
    expect(cliOffDefault).toContain('data-readiness="cli"');
    expect(cliOffDefault).toContain("No restart needed — agent uses cuddy commands");
    expect(cliOffDefault).toContain("data-harness-brief-on-attach checked");
    expect(cliOffDefault).toContain("Tell agent about enabled tools on attach");
    expect(HARNESS_MODAL_CONTROLS).toContain("data-harness-brief-on-attach");

    // briefOnAttach: null defaults checked when readiness transitions to off/cli (e.g. shell -> off/cli while popover stays open).
    const cliFromNull = harnessModalHtml(
      harnessModalModelFromSession(cliOffSess, {
        firstTaskDraft: "",
        briefOnAttach: null,
        busy: false,
        connected: true,
        error: null,
      }),
    );
    expect(cliFromNull).toContain("data-harness-brief-on-attach checked");

    const cliOffUnchecked = harnessModalHtml(
      harnessModalModelFromSession(cliOffSess, {
        firstTaskDraft: "",
        briefOnAttach: false,
        busy: false,
        connected: true,
        error: null,
      }),
    );
    expect(cliOffUnchecked).toContain("data-harness-brief-on-attach");
    expect(cliOffUnchecked).not.toContain("data-harness-brief-on-attach checked");

    const cliOffBothToolsOff = harnessModalHtml(
      harnessModalModelFromSession(cliOffSess, {
        firstTaskDraft: "",
        briefOnAttach: true,
        pendingFeatures: { tasks: false, loop: false, telemetry: true },
        busy: false,
        connected: true,
        error: null,
      }),
    );
    expect(cliOffBothToolsOff).not.toContain("data-harness-brief-on-attach");
    expect(cliOffBothToolsOff).not.toContain("data-harness-first-task");

    const cliOffBusy = harnessModalHtml(
      harnessModalModelFromSession(cliOffSess, {
        firstTaskDraft: "",
        briefOnAttach: true,
        busy: true,
        connected: true,
        error: null,
      }),
    );
    expect(cliOffBusy).toContain("data-harness-brief-on-attach checked disabled");

    // Pre-configuring Tasks & Pins OFF hides optional first-task input cleanly while keeping Attach harness enabled.
    const tasksOffPreAttach = harnessModalHtml({
      ...base,
      features: { tasks: false, loop: true, telemetry: false },
    });
    expect(tasksOffPreAttach).not.toContain("data-harness-first-task");
    expect(tasksOffPreAttach).toContain('aria-checked="false" aria-label="Tasks &amp; Pins" data-harness-feature="tasks"');
    expect(tasksOffPreAttach).toContain('aria-checked="true" aria-label="Dev Loop" data-harness-feature="loop"');
    expect(tasksOffPreAttach).toContain("Paused for this session — excluded from Insights");
    expect(tasksOffPreAttach).toMatch(/data-harness-confirm-enable>Attach harness</);

    // Shell terminal: disables the 3 harness feature switches, omits Attach/first-task, keeps Browser Control live!
    const shellSess = makeSession({ harness: "shell", kind: "shell", toolReadiness: "shell", harnessStatus: "off" });
    expect(harnessConfigStatusFor(shellSess)).toBe("shell");
    const shellHtml = harnessModalHtml(
      harnessModalModelFromSession(shellSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        activeTabAccess: "local",
        activeTabUrl: "http://localhost:3000/",
      }),
    );
    expect(shellHtml).toContain('data-status="shell"');
    expect(shellHtml).toContain('data-harness-status-pill="shell">Shell<');
    expect(shellHtml).toContain('data-readiness="shell"');
    expect(shellHtml).toContain('data-harness-feature="tasks" disabled');
    expect(shellHtml).toContain('data-harness-feature="loop" disabled');
    expect(shellHtml).toContain('data-harness-feature="telemetry" disabled');
    expect(shellHtml).toContain('data-harness-browser-access><span');
    expect(shellHtml).not.toContain("data-harness-first-task");
    expect(shellHtml).not.toContain("data-harness-confirm-enable");

    // Busy and inline error states lock Browser Control too even when the active tab is eligible.
    const busyHtml = harnessModalHtml({ ...base, busy: true, error: "Could not adopt <err>" });
    expect(busyHtml).toMatch(/data-harness-confirm-enable disabled>Attaching…</);
    expect(busyHtml).toContain("Could not adopt &lt;err&gt;");
    expect(busyHtml).toContain('data-harness-modal-close aria-label="Close" title="Close (Esc)" disabled');
    expect(busyHtml).toContain("data-harness-browser-access disabled");
  });

  test("Unified popover in adopted & workspace states: live switches, inline CLI brief, Turn into ticket picker, Detach vs Workspace-managed footer", () => {
    const adoptedSess = makeSession({
      key: "run:9",
      harnessStatus: "adopted",
      toolReadiness: "cli",
      ticketSlug: "chat-1",
      ticketTitle: "Ship styles",
      project: "chat",
      features: { tasks: true, loop: false, telemetry: true },
    });
    expect(harnessModalModeFor(adoptedSess)).toBe("disable");
    expect(harnessConfigStatusFor(adoptedSess)).toBe("adopted");

    const adoptedDraftHtml = harnessModalHtml(
      harnessModalModelFromSession(adoptedSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        isDraft: true,
        telemetry: { enabled: false, excludedProjects: [] },
        activeTabAccess: "off",
        activeTabUrl: "https://github.com/org/repo",
      }),
    );
    expect(adoptedDraftHtml).toContain('data-status="adopted" data-mode="disable"');
    expect(adoptedDraftHtml).toContain('data-harness-status-pill="adopted">Attached<');
    expect(adoptedDraftHtml).not.toContain("hm-ticket-chip");
    expect(adoptedDraftHtml).not.toContain("chat-1");
    expect(adoptedDraftHtml).toContain("data-harness-brief-send");
    expect(adoptedDraftHtml).toMatch(/data-harness-brief-send[^>]*>Tell agent</);
    expect(adoptedDraftHtml).toContain("data-harness-brief-copy");
    expect(adoptedDraftHtml).toMatch(/data-harness-brief-copy[^>]*>Copy</);
    expect(adoptedDraftHtml).toContain("data-harness-turn-into-ticket");
    expect(adoptedDraftHtml).toContain("Move this chat into a project backlog &amp; unlock workspaces.");
    expect(adoptedDraftHtml).not.toContain("data-harness-brief-on-attach");
    expect(adoptedDraftHtml).toContain("Off on this site");
    expect(adoptedDraftHtml).toContain("github.com");
    expect(adoptedDraftHtml).toContain("Tool calls off globally; records attention spans here");
    expect(adoptedDraftHtml).toContain("Terminal keeps running untouched; tasks stay saved.");
    expect(adoptedDraftHtml).toMatch(/data-harness-confirm-disable>Detach harness</);

    // Turning both Tasks & Pins and Dev Loop off hides Tell agent / Copy buttons in the CLI strip.
    const bothOffHtml = harnessModalHtml(
      harnessModalModelFromSession({ ...adoptedSess, features: { tasks: false, loop: false, telemetry: true } }, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        isDraft: true,
      }),
    );
    expect(bothOffHtml).not.toContain("data-harness-brief-send");
    expect(bothOffHtml).not.toContain("data-harness-brief-copy");
    expect(bothOffHtml).toContain("Enable Tasks &amp; Pins or Dev Loop to share commands");

    // Promoted real ticket: keeps ticket chip, omits Turn into ticket, shows project exclusion caption when excluded.
    const adoptedRealHtml = harnessModalHtml(
      harnessModalModelFromSession({ ...adoptedSess, project: "payroll-api", features: { tasks: true, loop: true, telemetry: true } }, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        isDraft: false,
        telemetry: { enabled: true, excludedProjects: ["payroll-api"] },
      }),
    );
    expect(adoptedRealHtml).toContain("hm-ticket-chip");
    expect(adoptedRealHtml).toContain("chat-1");
    expect(adoptedRealHtml).toContain("Excluded by project settings (payroll-api)");
    expect(adoptedRealHtml).not.toContain("data-harness-turn-into-ticket");

    // Inline promote picker states.
    const promoteHtml = harnessModalHtml(
      harnessModalModelFromSession(adoptedSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        isDraft: true,
        promoteOpen: true,
        promoteProject: "payroll-api",
        projects: ["app", "payroll-api"],
      }),
    );
    expect(promoteHtml).toContain('data-harness-turn-into-ticket aria-expanded="true"');
    expect(promoteHtml).toContain("data-harness-promote-picker");
    expect(promoteHtml).toContain('<option value="payroll-api" selected>payroll-api</option>');

    const promoteEmptyHtml = harnessModalHtml(
      harnessModalModelFromSession(adoptedSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        isDraft: true,
        promoteOpen: true,
        projects: [],
      }),
    );
    expect(promoteEmptyHtml).toContain("data-harness-no-projects");
    expect(promoteEmptyHtml).not.toContain("data-harness-promote-confirm");

    // Workspace state: NO Detach button, ALL 4 feature switches live, CLI tools shown when readiness is cli.
    const wsCliSess = makeSession({
      key: "run:4",
      harnessStatus: "workspace",
      toolReadiness: "cli",
      ticketSlug: "app-1",
      project: "app",
      features: { tasks: true, loop: true, telemetry: true },
    });
    expect(harnessModalModeFor(wsCliSess)).toBe("workspace");
    expect(harnessConfigStatusFor(wsCliSess)).toBe("workspace");
    const wsCliHtml = harnessModalHtml(
      harnessModalModelFromSession(wsCliSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        activeTabAccess: "unavailable",
        activeTabUrl: "chrome://extensions",
        briefNote: { tone: "blocked", text: CLI_BRIEF_BLOCKED_NOTE },
      }),
    );
    expect(wsCliHtml).toContain('data-status="workspace" data-mode="workspace"');
    expect(wsCliHtml).toContain('data-harness-status-pill="workspace">Workspace<');
    expect(wsCliHtml).toContain("Managed by workspace — stays connected automatically.");
    expect(wsCliHtml).toContain('data-harness-feature="tasks"><span');
    expect(wsCliHtml).toContain('data-harness-feature="loop"><span');
    expect(wsCliHtml).toContain('data-harness-feature="telemetry"><span');
    expect(wsCliHtml).toContain('data-browser-eligible="false"');
    expect(wsCliHtml).toContain("data-harness-browser-access disabled");
    expect(wsCliHtml).toContain("data-harness-brief-send");
    expect(wsCliHtml).toContain('class="hm-brief-note"');
    expect(wsCliHtml).toContain(CLI_BRIEF_BLOCKED_NOTE);
    expect(wsCliHtml).not.toContain("cli-brief-note");
    expect(wsCliHtml).not.toContain("data-harness-confirm-disable");
    expect(wsCliHtml).not.toContain("data-harness-turn-into-ticket");

    // promoteBusy locks Browser Control even when busy is false and active tab is eligible.
    const promoteBusyHtml = harnessModalHtml(
      harnessModalModelFromSession(adoptedSess, {
        firstTaskDraft: "",
        busy: false,
        promoteOpen: true,
        promoteProject: "app",
        promoteBusy: true,
        projects: ["app"],
        connected: true,
        error: null,
        isDraft: true,
        activeTabAccess: "local",
        activeTabUrl: "http://localhost:3000/app",
      }),
    );
    expect(promoteBusyHtml).toContain("data-harness-browser-access disabled");

    // Saving a feature marks that switch saving, disables header ×, Browser Control, and Tell agent/Copy controls, and locks feature switches cleanly.
    const savingHtml = harnessModalHtml(
      harnessModalModelFromSession(wsCliSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        savingFeature: "loop",
        activeTabAccess: "local",
        activeTabUrl: "http://localhost:3000/app",
      }),
    );
    expect(savingHtml).toContain('data-harness-feature="loop" data-saving="true" disabled');
    expect(savingHtml).toContain("Saving…");
    expect(savingHtml).toContain('data-harness-modal-close aria-label="Close" title="Close (Esc)" disabled');
    expect(savingHtml).toContain("data-harness-browser-access disabled");
    expect(savingHtml).toMatch(/data-harness-brief-send[^>]* disabled>Tell agent</);
    expect(savingHtml).toMatch(/data-harness-brief-copy[^>]* disabled>Copy</);

    // browserBusy disables header × button so Chrome's permission dialog cannot be orphaned behind a closed popover.
    const browserBusyHtml = harnessModalHtml(
      harnessModalModelFromSession(wsCliSess, {
        firstTaskDraft: "",
        busy: false,
        connected: true,
        error: null,
        browserBusy: true,
      }),
    );
    expect(browserBusyHtml).toContain('data-harness-modal-close aria-label="Close" title="Close (Esc)" disabled');
    expect(browserBusyHtml).toContain("Waiting for Chrome permission…");

    // Native readiness copy adapts accurately across all 4 (tasks, loop) combinations with zero MCP jargon.
    const nativeSess = makeSession({
      key: "run:7",
      harnessStatus: "workspace",
      toolReadiness: "native",
      ticketSlug: "app-1",
    });
    const nativeWith = (tasks: boolean, loop: boolean) =>
      harnessModalHtml(
        harnessModalModelFromSession(
          { ...nativeSess, features: { tasks, loop, telemetry: true } },
          { firstTaskDraft: "", busy: false, connected: true, error: null },
        ),
      );
    expect(nativeWith(true, true)).toContain("Tools wired");
    expect(nativeWith(true, true)).toContain("Direct <code>task_*</code> &amp; <code>loop_*</code> tools");
    expect(nativeWith(true, false)).toContain("Direct <code>task_*</code> tools");
    expect(nativeWith(false, true)).toContain("Direct <code>loop_*</code> tools");
    expect(nativeWith(false, false)).toContain("All session tools paused");
    for (const [t, l] of [[true, true], [true, false], [false, true], [false, false]] as const) {
      expect(nativeWith(t, l)).not.toContain("MCP");
    }
  });

  test("Session Picker keeps adopted backing drafts under Chats until promoted, and sidepanel.css has no dead .now-strip rules", () => {
    const adoptedDraftSess = makeSession({
      key: "run:9",
      harnessStatus: "adopted",
      ticketSlug: "chat-1",
      ticketTitle: "Ship the styles",
      project: "chat",
      name: "UX Triage",
    });
    const wsSess = makeSession({
      key: "run:4",
      harnessStatus: "workspace",
      ticketSlug: "app-1",
      ticketTitle: "Planner",
      project: "app",
      name: "planner",
    });
    const tickets = new Map<string, ChromeTicketSummary>([
      ["chat-1", { ...draftTicket, draft: true }],
      ["app-1", { slug: "app-1", title: "Planner", status: "in_progress", project: "app" }],
    ]);
    const isDraftPred = (s: ChromeSessionSummary) =>
      Boolean(s.ticketSlug && isBackingDraftTicket(tickets.get(s.ticketSlug) ?? null, s));

    expect(sessionGroupOf(adoptedDraftSess, { isBackingDraft: isDraftPred })).toEqual({ kind: "chats", label: CHATS_GROUP_NAME });
    expect(sessionGroupOf(wsSess, { isBackingDraft: isDraftPred })).toEqual({ kind: "tickets", label: `${TICKET_GROUP_NAME} · app` });
    expect(sessionSearchHaystack(adoptedDraftSess, { isBackingDraft: isDraftPred })).not.toContain("ticket workspaces");
    expect(sessionSearchHaystack(adoptedDraftSess, { isBackingDraft: isDraftPred })).not.toContain("chat-1");

    const beforePromote = groupAndFilterSessions([adoptedDraftSess, wsSess], "", { isBackingDraft: isDraftPred });
    expect(beforePromote.map((g) => [g.kind, g.label, g.items.map((i) => i.key)])).toEqual([
      ["tickets", `${TICKET_GROUP_NAME} · app`, ["run:4"]],
      ["chats", CHATS_GROUP_NAME, ["run:9"]],
    ]);

    tickets.set("chat-1", { ...draftTicket, project: "app", draft: false });
    const promotedSess = { ...adoptedDraftSess, project: "app" };
    expect(sessionGroupOf(promotedSess, { isBackingDraft: isDraftPred })).toEqual({ kind: "tickets", label: `${TICKET_GROUP_NAME} · app` });

    const css = readFileSync(resolve(ROOT, "extension/src/sidepanel.css"), "utf8");
    expect(css).not.toMatch(/\.now-strip\b/);
    expect(css).not.toMatch(/\.now-pill\b/);
    expect(css).not.toMatch(/\.now-elapsed\b/);
    expect(css).not.toMatch(/\.cli-brief\b/);
    expect(css).not.toMatch(/\.cli-brief-/);
    expect(css).not.toMatch(/\.turn-into-ticket-btn\b/);
    expect(css).not.toMatch(/\.is-quiet-promote\b/);

    const sidepanelHtml = readFileSync(resolve(ROOT, "extension/src/sidepanel.html"), "utf8");
    expect(sidepanelHtml).not.toContain("data-cli-brief-strip");
    expect(sidepanelHtml).not.toContain("data-turn-into-ticket");
  });

  test("formatCliSessionBrief delegates to formatSessionBrief for all feature combinations", () => {
    expect(formatCliSessionBrief("chat-42")).toBe(formatSessionBrief("chat-42"));
    expect(formatCliSessionBrief("chat-42", { tasks: true, loop: false })).toBe(formatSessionBrief("chat-42", { tasks: true, loop: false }));
    expect(formatCliSessionBrief("chat-42", { tasks: false, loop: true })).toBe(formatSessionBrief("chat-42", { tasks: false, loop: true }));
    expect(formatCliSessionBrief("chat-42", { tasks: false, loop: false })).toBe("");
  });

  test("resolveHarnessModalSession keeps unified popover anchored across hc:t5 <-> run:9 and mode transitions, closing only if session disappears while idle", () => {
    const t5Off = makeSession({ key: "hc:t5", backend: "hc", terminalAddress: "t5", harnessStatus: "off", name: "styles chat" });
    const t5Adopted = makeSession({ key: "run:9", backend: "hc", terminalAddress: "t5", harnessStatus: "adopted", ticketSlug: "chat-1", name: "styles chat" });
    const t5Workspace = makeSession({ key: "run:9", backend: "hc", terminalAddress: "t5", harnessStatus: "workspace", ticketSlug: "app-1", name: "styles chat" });
    const unrelated = makeSession({ key: "hc:t99", backend: "hc", terminalAddress: "t99", harnessStatus: "off", name: "other chat" });

    // Busy + gone: keeps snapshot, never closes or flashes unrelated.
    expect(resolveHarnessModalSession({ mode: "enable", sessionKey: "hc:t5", sessionSnapshot: t5Off, busy: true }, [unrelated])).toEqual({
      action: "render",
      session: t5Off,
    });
    expect(resolveHarnessModalSession({ mode: "disable", sessionKey: "run:9", sessionSnapshot: t5Adopted, busy: true }, [])).toEqual({
      action: "render",
      session: t5Adopted,
    });

    // Idle + same terminal transitions (hc:t5 -> run:9, run:9 -> hc:t5, adopted -> workspace): stays open and tracks live session!
    expect(resolveHarnessModalSession({ mode: "enable", sessionKey: "hc:t5", sessionSnapshot: t5Off, busy: false }, [unrelated, t5Adopted])).toEqual({
      action: "render",
      session: t5Adopted,
    });
    expect(resolveHarnessModalSession({ mode: "disable", sessionKey: "run:9", sessionSnapshot: t5Adopted, busy: false }, [t5Off])).toEqual({
      action: "render",
      session: t5Off,
    });
    expect(resolveHarnessModalSession({ mode: "disable", sessionKey: "run:9", sessionSnapshot: t5Adopted, busy: false }, [t5Workspace])).toEqual({
      action: "render",
      session: t5Workspace,
    });

    // Idle + target session completely gone: closes cleanly.
    expect(resolveHarnessModalSession({ mode: "enable", sessionKey: "hc:t5", sessionSnapshot: t5Off, busy: false }, [unrelated])).toEqual({
      action: "close",
    });
  });

  test("handleHarnessModalKeydown: Escape takes capture precedence over File Drawer, yields to higher lightbox, and Tab/Shift+Tab stays strictly trapped across switches & form controls", () => {
    const model = harnessModalModelFromSession(makeSession({ key: "hc:t5", harnessStatus: "off", toolReadiness: "cli" }), {
      firstTaskDraft: "",
      busy: false,
      connected: true,
      error: null,
      activeTabAccess: "local",
      activeTabUrl: "http://localhost:3000/",
    });
    const doc = new FakeDocument(
      `<div class="shot-lightbox" hidden></div><div class="file-drawer" data-open="true"></div><div id="host">${harnessModalHtml(model)}</div><button id="behind">Behind</button>`,
      {},
    );
    const dialog = doc.querySelector("[data-harness-dialog]")!;
    const closeIcon = doc.querySelector(".hm-close")!;
    const input = doc.querySelector("[data-harness-first-task]")!;
    const briefOpt = doc.querySelector("[data-harness-brief-on-attach]")!;
    const confirmBtn = doc.querySelector("[data-harness-confirm-enable]")!;
    const behindBtn = doc.querySelector("#behind")!;
    const lightbox = doc.querySelector(".shot-lightbox")!;

    let closed = 0;
    const makeKey = (key: string, shiftKey = false) =>
      Object.assign(new FakeEvent("keydown"), {
        key,
        shiftKey,
        immediateStopped: false,
        stopImmediatePropagation() {
          this.immediateStopped = true;
        },
      });

    // Forward Tab cycles input -> briefOpt -> confirmBtn -> wraps back to closeIcon (never escaping to #behind).
    input.focus();
    const t1 = makeKey("Tab");
    expect(handleHarnessModalKeydown(t1, { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ })).toBe(true);
    expect(t1.defaultPrevented).toBe(true);
    expect(t1.immediateStopped).toBe(true);
    expect(doc.activeElement).toBe(briefOpt);

    handleHarnessModalKeydown(makeKey("Tab"), { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ });
    expect(doc.activeElement).toBe(confirmBtn);

    handleHarnessModalKeydown(makeKey("Tab"), { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ });
    expect(doc.activeElement).toBe(closeIcon);

    // Shift+Tab wraps first -> last.
    handleHarnessModalKeydown(makeKey("Tab", true), { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ });
    expect(doc.activeElement).toBe(confirmBtn);

    // Tab when focus starts outside dialog pulls focus into dialog.
    behindBtn.focus();
    handleHarnessModalKeydown(makeKey("Tab"), { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ });
    expect(doc.activeElement).toBe(closeIcon);

    // Higher-z lightbox open: Escape yields.
    lightbox.hidden = false;
    const escUnderLightbox = makeKey("Escape");
    expect(handleHarnessModalKeydown(escUnderLightbox, { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ })).toBe(false);
    expect(closed).toBe(0);
    lightbox.hidden = true;

    // Busy popover: Escape is swallowed without closing.
    const escBusy = makeKey("Escape");
    expect(handleHarnessModalKeydown(escBusy, { dialog: dialog as never, busy: true, doc: doc as never, close: () => closed++ })).toBe(true);
    expect(closed).toBe(0);

    // Idle popover: Escape closes and stops immediate propagation.
    const escIdle = makeKey("Escape");
    expect(handleHarnessModalKeydown(escIdle, { dialog: dialog as never, busy: false, doc: doc as never, close: () => closed++ })).toBe(true);
    expect(escIdle.immediateStopped).toBe(true);
    expect(closed).toBe(1);

    // Busy popover locks ALL controls (including eligible Browser Control) and traps Tab on dialog itself.
    const busyDoc = new FakeDocument(
      `<div id="host">${harnessModalHtml({ ...model, busy: true })}</div><button id="behind">Behind</button>`,
      {},
    );
    const busyDialog = busyDoc.querySelector("[data-harness-dialog]")!;
    busyDoc.querySelector("#behind")!.focus();
    handleHarnessModalKeydown(makeKey("Tab"), { dialog: busyDialog as never, busy: true, doc: busyDoc as never, close: () => {} });
    expect(busyDoc.activeElement).toBe(busyDialog);
  });
});

// ── Tab gating pure helpers ─────────────────────────────────────────────────

describe("panelTabVisibility & restoreWorkspaceTab: Harness status & per-session features gating", () => {
  test("gates Tasks & Ticket by harnessStatus and features.tasks / features.loop", () => {
    const offAgent = makeSession({ harnessStatus: "off", ticketSlug: null });
    const shell = makeSession({ kind: "shell", harness: "shell", harnessStatus: "off", ticketSlug: null });
    const adopted = makeSession({
      key: "run:9",
      harnessStatus: "adopted",
      ticketSlug: "chat-1",
      features: { tasks: true, loop: false, telemetry: true },
    });
    const workspace = makeSession({
      key: "run:4",
      harnessStatus: "workspace",
      ticketSlug: "app-1",
      features: { tasks: true, loop: true, telemetry: true },
    });
    const orch = makeSession({ role: "orchestrator", harnessStatus: "off", ticketSlug: null });

    expect(isSessionHarnessOn(offAgent)).toBe(false);
    expect(isSessionHarnessOn(adopted)).toBe(true);
    expect(isSessionHarnessOn(workspace)).toBe(true);

    // Untracked agent / shell on non-workspace tab: Tasks & Ticket hidden.
    expect(panelTabVisibility({ session: offAgent, hasWorkspaceUrlTicket: false, activeTicketSlug: null })).toEqual({
      harnessOn: false,
      showTasks: false,
      showTicket: false,
    });
    expect(panelTabVisibility({ session: shell, hasWorkspaceUrlTicket: false, activeTicketSlug: null })).toEqual({
      harnessOn: false,
      showTasks: false,
      showTicket: false,
    });

    // Workspace URL tab keeps Tasks & Ticket visible even when terminal is off or Tasks feature is off.
    expect(panelTabVisibility({ session: offAgent, hasWorkspaceUrlTicket: true, activeTicketSlug: "app-1" })).toEqual({
      harnessOn: false,
      showTasks: true,
      showTicket: true,
    });
    expect(
      panelTabVisibility({
        session: { ...workspace, features: { tasks: false, loop: false, telemetry: true } },
        hasWorkspaceUrlTicket: true,
        activeTicketSlug: "app-1",
      }),
    ).toEqual({
      harnessOn: true,
      showTasks: true,
      showTicket: true,
    });

    // Adopted backing draft:
    // - tasks: true, loop: false -> Tasks visible, Ticket hidden.
    expect(panelTabVisibility({ session: adopted, hasWorkspaceUrlTicket: false, activeTicketSlug: "chat-1", isBackingDraft: true })).toEqual({
      harnessOn: true,
      showTasks: true,
      showTicket: false,
    });
    // - tasks: false, loop: false -> Tasks HIDDEN!
    expect(
      panelTabVisibility({
        session: { ...adopted, features: { tasks: false, loop: false, telemetry: true } },
        hasWorkspaceUrlTicket: false,
        activeTicketSlug: "chat-1",
        isBackingDraft: true,
      }),
    ).toEqual({
      harnessOn: true,
      showTasks: false,
      showTicket: false,
    });
    // - tasks: false, loop: true -> Tasks pane stays reachable so Dev Loop strip is visible without a Ticket tab!
    expect(
      panelTabVisibility({
        session: { ...adopted, features: { tasks: false, loop: true, telemetry: true } },
        hasWorkspaceUrlTicket: false,
        activeTicketSlug: "chat-1",
        isBackingDraft: true,
      }),
    ).toEqual({
      harnessOn: true,
      showTasks: true,
      showTicket: false,
    });

    // Real promoted ticket / workspace on non-workspace tab with tasks: false -> Tasks HIDDEN, Ticket visible!
    expect(
      panelTabVisibility({
        session: { ...adopted, features: { tasks: false, loop: true, telemetry: true } },
        hasWorkspaceUrlTicket: false,
        activeTicketSlug: "chat-1",
        isBackingDraft: false,
      }),
    ).toEqual({
      harnessOn: true,
      showTasks: false,
      showTicket: true,
    });
    expect(
      panelTabVisibility({
        session: { ...workspace, features: { tasks: false, loop: true, telemetry: true } },
        hasWorkspaceUrlTicket: false,
        activeTicketSlug: "app-1",
        isBackingDraft: false,
      }),
    ).toEqual({
      harnessOn: true,
      showTasks: false,
      showTicket: true,
    });

    // Orchestrator & null session keep Tasks visible.
    expect(panelTabVisibility({ session: orch, hasWorkspaceUrlTicket: false, activeTicketSlug: null })).toEqual({
      harnessOn: false,
      showTasks: true,
      showTicket: false,
    });
    expect(panelTabVisibility({ session: null, hasWorkspaceUrlTicket: false, activeTicketSlug: null })).toEqual({
      harnessOn: false,
      showTasks: true,
      showTicket: false,
    });
  });

  test("restoreWorkspaceTab falls back from saved Tasks to Terminal when Tasks is gated off, waiting while connecting", () => {
    expect(restoreWorkspaceTab("threads", { connection: "connected", hasTicket: false, hasTasks: false })).toBe("terminal");
    expect(restoreWorkspaceTab("threads", { connection: "connecting", hasTicket: false, hasTasks: false })).toBeNull();
    expect(restoreWorkspaceTab("threads", { connection: "connected", hasTicket: false, hasTasks: true })).toBe("threads");
  });
});

// ── Bidirectional session-follow (hc & tmux) + MV3 background ───────────────

describe("session-follow.ts & background.ts: features, telemetry, SESSION_CONFIGURE, SESSION_DETACH, SESSION_BRIEF, and TERMINAL_LAUNCH", () => {
  test("pure: sessionKeyMoves, adoptedSessions (with features), and detachedSessions (clearing features)", () => {
    const hcChat = makeSession({ key: "hc:t5", backend: "hc", terminalAddress: "t5", hcAddress: "t5" });
    const hcRun = makeSession({
      key: "run:9",
      backend: "hc",
      terminalAddress: "t5",
      hcAddress: "t5",
      harnessStatus: "adopted",
      ticketSlug: "chat-1",
      features: { tasks: true, loop: true, telemetry: false },
    });
    const tmuxChat = makeSession({ key: "tmux:%12", target: "%12", backend: "tmux", terminalAddress: "%12", hcAddress: null });
    const tmuxRun = makeSession({
      key: "run:14",
      target: "%12",
      backend: "tmux",
      terminalAddress: "%12",
      hcAddress: null,
      harnessStatus: "adopted",
      ticketSlug: "chat-2",
      features: { tasks: true, loop: false, telemetry: true },
    });

    expect([...sessionKeyMoves([hcChat], [hcRun])]).toEqual([["hc:t5", "run:9"]]);
    expect([...sessionKeyMoves([hcRun], [hcChat])]).toEqual([["run:9", "hc:t5"]]);
    expect([...sessionKeyMoves([tmuxChat], [tmuxRun])]).toEqual([["tmux:%12", "run:14"]]);
    expect([...sessionKeyMoves([tmuxRun], [tmuxChat])]).toEqual([["run:14", "tmux:%12"]]);
    expect([...sessionKeyMoves([], [hcRun, tmuxRun], ["hc:t5", "tmux:%12"])]).toEqual([
      ["hc:t5", "run:9"],
      ["tmux:%12", "run:14"],
    ]);
    expect([...sessionKeyMoves([], [hcChat, tmuxChat], ["run:9", "run:14"], { "run:9": "hc:t5", "run:14": "tmux:%12" })]).toEqual([
      ["run:9", "hc:t5"],
      ["run:14", "tmux:%12"],
    ]);
    expect(normalizeKnownRunTerminals({ "run:9": "hc:t5", bad: "hc:t1", "run:11": "nope" })).toEqual({ "run:9": "hc:t5" });
    const synced = syncKnownRunTerminals({ "run:1": "hc:t1", "run:9": "hc:t5" }, [tmuxRun], ["run:9"]);
    expect(synced).toEqual({ "run:9": "hc:t5", "run:14": "tmux:%12" });
    expect(syncKnownRunTerminals(synced, [tmuxRun], ["run:9"])).toBe(synced);

    // adoptedSessions attaches returned features cleanly.
    const adopted = adoptedSessions([hcChat], "hc:t5", "run:9", draftTicket, { tasks: true, loop: true, telemetry: false });
    expect(adopted[0]).toMatchObject({
      key: "run:9",
      ticketSlug: "chat-1",
      ticketTitle: "Ship the styles",
      harnessStatus: "adopted",
      features: { tasks: true, loop: true, telemetry: false },
    });

    // adoptedSessions NEVER overwrites fresher features when sessions.updated already added runKey with features,
    // but DOES attach features when runKey is present without features yet.
    const fresherRun = { ...hcRun, features: { tasks: false, loop: true, telemetry: false } };
    const existingWithFeatures = [fresherRun];
    const keptFresher = adoptedSessions(existingWithFeatures, "hc:t5", "run:9", draftTicket, { tasks: true, loop: false, telemetry: true });
    expect(keptFresher).toBe(existingWithFeatures);
    expect(keptFresher[0]!.features).toEqual({ tasks: false, loop: true, telemetry: false });
    const withoutFeatures = [{ ...hcRun, features: undefined }];
    const filledMissing = adoptedSessions(withoutFeatures, "hc:t5", "run:9", draftTicket, { tasks: true, loop: false, telemetry: true });
    expect(filledMissing[0]!.features).toEqual({ tasks: true, loop: false, telemetry: true });

    // detachedSessions clears features: undefined.
    const detachedHc = detachedSessions([hcRun, tmuxRun], "run:9", "hc:t5");
    expect(detachedHc[0]).toMatchObject({ key: "hc:t5", ticketSlug: null, ticketTitle: null, harnessStatus: "off" });
    expect(detachedHc[0]!.features).toBeUndefined();
    expect(detachedHc[1]!.features).toEqual({ tasks: true, loop: false, telemetry: true });

    const tab = { tabId: 42, url: "http://localhost:3000/" };
    const followed = followSessionKeys(
      {
        selected: "run:9",
        tabSessions: { 42: "run:9" },
        preferredSessions: { "http://localhost:3000": "run:9" },
        bindings: [{ tabId: 42, sessionKey: "run:9", boundBy: "user", boundAt: 1, url: tab.url, title: "App" }],
      },
      new Map([["run:9", "hc:t5"]]),
    );
    expect(resolveTabSessionKey({ tab, tabSessions: followed.tabSessions, bindings: followed.bindings, preferredSessions: followed.preferredSessions, sessions: detachedHc, currentSessionKey: followed.selected })).toBe("hc:t5");
  });

  test("MV3 background: welcome.telemetry + telemetry.updated, SESSION_CONFIGURE optimistic update, SESSION_ADOPT_DRAFT & TERMINAL_LAUNCH features, SESSION_DETACH & SESSION_BRIEF", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      const tab = { id: 42, windowId: 1, url: "http://localhost:3000/app", title: "App", active: true, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          getURL: (path) => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + path,
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc-42", result: tab.url }] : [{}]) },
        tabs: { query: async () => [tab], get: async () => tab, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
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
      const run9 = {
        key: "run:9", target: "t5", backend: "hc", kind: "agent", terminalAddress: "t5", hcAddress: "t5",
        harness: "agy", machine: "home", folder: "/scratch", ticketSlug: "chat-1", ticketTitle: "Styles",
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true,
        harnessStatus: "adopted", toolReadiness: "cli", features: { tasks: true, loop: false, telemetry: true },
      };
      const run14 = {
        key: "run:14", target: "%12", backend: "tmux", kind: "agent", terminalAddress: "%12", hcAddress: null,
        harness: "claude", machine: "home", folder: "/scratch", ticketSlug: "chat-2", ticketTitle: "Tmux chat",
        status: "idle", blockedKind: null, message: null, controllable: false, reachable: true,
        harnessStatus: "adopted", toolReadiness: "cli", features: { tasks: true, loop: false, telemetry: true },
      };
      ws.serve({
        type: "welcome", protocolVersion: 1, serverVersion: "test",
        sessions: [run9, run14], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [],
        telemetry: { enabled: true, excludedProjects: ["payroll-api"] },
      });
      await sleep(10);

      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const fromPanel = (m) => portMsg[0](m);
      const lastState = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;
      const welcomeTelemetry = lastState().telemetry;

      // 1. Live telemetry.updated pushes into ExtensionStateSnapshot.telemetry.
      ws.serve({ type: "telemetry.updated", telemetry: { enabled: false, excludedProjects: ["app", "payroll-api"] } });
      await sleep(5);
      const updatedTelemetry = lastState().telemetry;

      // 2. SESSION_CONFIGURE forwards session.configure and optimistically updates run:9 features BEFORE SESSION_CONFIGURE_RESULT.
      const beforeCfg = panelMsgs.length;
      fromPanel({ type: "SESSION_CONFIGURE", requestId: "cfg-1", sessionKey: "run:9", features: { loop: true, telemetry: false } });
      await sleep(5);
      ws.serve({ type: "session.configure.result", requestId: "cfg-1", ok: true, runId: 9, features: { tasks: true, loop: true, telemetry: false } });
      await sleep(5);
      const cfgOrder = panelMsgs.slice(beforeCfg).map((m) => m.type);
      const run9AfterCfg = lastState().sessions.find((s) => s.key === "run:9");

      // 3. Bind run:9, brief it, then detach -> clears features.
      fromPanel({ type: "SESSION_BIND", tabId: 42, sessionKey: "run:9", url: tab.url, title: tab.title });
      fromPanel({ type: "SESSION_BRIEF", requestId: "brief-1", sessionKey: "run:9" });
      await sleep(5);
      ws.serve({ type: "session.brief.result", requestId: "brief-1", ok: false, status: "blocked", briefText: "line1\\nline2", message: "Waiting on prompt" });
      await sleep(5);

      const beforeDetach = panelMsgs.length;
      fromPanel({ type: "SESSION_DETACH", requestId: "detach-1", sessionKey: "run:9" });
      await sleep(5);
      ws.serve({ type: "session.detach.result", requestId: "detach-1", ok: true, terminalKey: "hc:t5" });
      await sleep(5);
      const detachOrder = panelMsgs.slice(beforeDetach).map((m) => m.type);
      const afterDetachResult = lastState();

      // 4. SESSION_ADOPT_DRAFT with features patch -> forwards features & stores returned features on run:19.
      fromPanel({ type: "SESSION_ADOPT_DRAFT", requestId: "adopt-1", sessionKey: "hc:t5", features: { loop: true } });
      await sleep(5);
      ws.serve({
        type: "session.adopt_draft.result",
        requestId: "adopt-1",
        ok: true,
        runId: 19,
        ticket: { slug: "chat-1", title: "Styles", status: "in_progress", project: "chat", draft: true },
        features: { tasks: true, loop: true, telemetry: true },
      });
      await sleep(5);
      const run19AfterAdopt = lastState().sessions.find((s) => s.key === "run:19");

      // 5. TERMINAL_LAUNCH forwards enableHarness + features.
      fromPanel({ type: "TERMINAL_LAUNCH", requestId: "launch-1", machine: null, mode: "agent", harness: "claude", enableHarness: true, features: { loop: true, telemetry: false }, tabId: 42, url: tab.url, title: tab.title });
      await sleep(5);

      // 6. Socket close clears telemetry back to null and fails pending SESSION_CONFIGURE cleanly.
      fromPanel({ type: "SESSION_CONFIGURE", requestId: "cfg-drop", sessionKey: "run:19", features: { tasks: false } });
      await sleep(5);
      ws.emit("close", { code: 1006, reason: "" });
      await sleep(5);
      const afterDisconnectTelemetry = lastState().telemetry;

      console.log(JSON.stringify({
        welcomeTelemetry,
        updatedTelemetry,
        afterDisconnectTelemetry,
        cfgWire: ws.sent.filter((m) => m.type === "session.configure"),
        adoptWire: ws.sent.filter((m) => m.type === "session.adopt_draft"),
        launchWire: ws.sent.filter((m) => m.type === "terminal.launch"),
        cfgOrder,
        run9AfterCfg,
        detachOrder,
        afterDetachResult,
        run19AfterAdopt,
        cfgResults: panelMsgs.filter((m) => m.type === "SESSION_CONFIGURE_RESULT"),
        briefResults: panelMsgs.filter((m) => m.type === "SESSION_BRIEF_RESULT"),
      }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`MV3 harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      welcomeTelemetry: ChromeTelemetrySettings | null;
      updatedTelemetry: ChromeTelemetrySettings | null;
      afterDisconnectTelemetry: ChromeTelemetrySettings | null;
      cfgWire: unknown[];
      adoptWire: unknown[];
      launchWire: unknown[];
      cfgOrder: string[];
      run9AfterCfg: ChromeSessionSummary;
      detachOrder: string[];
      afterDetachResult: ExtensionStateSnapshot;
      run19AfterAdopt: ChromeSessionSummary;
      cfgResults: Record<string, unknown>[];
      briefResults: Record<string, unknown>[];
    };

    expect(out.welcomeTelemetry).toEqual({ enabled: true, excludedProjects: ["payroll-api"] });
    expect(out.updatedTelemetry).toEqual({ enabled: false, excludedProjects: ["app", "payroll-api"] });
    expect(out.afterDisconnectTelemetry).toBeNull();
    expect(out.cfgWire[0]).toEqual({
      type: "session.configure",
      requestId: "cfg-1",
      sessionKey: "run:9",
      features: { loop: true, telemetry: false },
    });
    expect(out.cfgOrder.indexOf("STATE_SNAPSHOT")).toBeGreaterThanOrEqual(0);
    expect(out.cfgOrder.indexOf("STATE_SNAPSHOT")).toBeLessThan(out.cfgOrder.indexOf("SESSION_CONFIGURE_RESULT"));
    expect(out.run9AfterCfg.features).toEqual({ tasks: true, loop: true, telemetry: false });
    expect(out.cfgResults[0]).toEqual({
      type: "SESSION_CONFIGURE_RESULT",
      requestId: "cfg-1",
      ok: true,
      runId: 9,
      features: { tasks: true, loop: true, telemetry: false },
    });
    expect(out.cfgResults[1]).toMatchObject({ type: "SESSION_CONFIGURE_RESULT", requestId: "cfg-drop", ok: false });

    expect(out.detachOrder.indexOf("STATE_SNAPSHOT")).toBeLessThan(out.detachOrder.indexOf("SESSION_DETACH_RESULT"));
    const detachedHc = out.afterDetachResult.sessions.find((s) => s.key === "hc:t5");
    expect(detachedHc?.harnessStatus).toBe("off");
    expect(detachedHc?.features).toBeUndefined();

    expect(out.adoptWire[0]).toEqual({
      type: "session.adopt_draft",
      requestId: "adopt-1",
      sessionKey: "hc:t5",
      features: { loop: true },
    });
    expect(out.run19AfterAdopt.features).toEqual({ tasks: true, loop: true, telemetry: true });
    expect(out.launchWire[0]).toMatchObject({
      type: "terminal.launch",
      enableHarness: true,
      features: { loop: true, telemetry: false },
    });
    expect(out.briefResults).toEqual([
      { type: "SESSION_BRIEF_RESULT", requestId: "brief-1", ok: false, status: "blocked", briefText: "line1\nline2", message: "Waiting on prompt" },
    ]);
  });

  test("MV3 background cold restart: welcome after offline detach follows saved run:9 -> hc:t5 and run:10 -> tmux:%12 across selected, tabSessions, preferredSessions, and user bindings", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const localStored = [];
      const sessionStored = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      const tab42 = { id: 42, windowId: 1, url: "http://localhost:3000/app", title: "App", active: true, status: "complete" };
      const tab43 = { id: 43, windowId: 1, url: "http://localhost:4000/docs", title: "Docs", active: false, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          getURL: (path) => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + path,
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc-42", result: tab42.url }] : [{}]) },
        tabs: { query: async () => [tab42, tab43], get: async (id) => (id === 43 ? tab43 : tab42), sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: {
            get: async () => ({
              cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" },
              cuddy_selected_session: "run:9",
              cuddy_preferred_sessions: { "http://localhost:3000": "run:9", "http://localhost:4000": "run:10" },
              cuddy_known_run_terminals: { "run:9": "hc:t5", "run:10": "tmux:%12", "run:999": "hc:t999" },
            }),
            set: async (o) => void localStored.push(o),
          },
          session: {
            get: async () => ({ cuddy_tab_sessions: { 42: "run:9", 43: "run:10" } }),
            set: async (o) => void sessionStored.push(o),
          },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");

      const panelMsgs = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: () => {} },
        onDisconnect: noop,
      });

      const hcOff = {
        key: "hc:t5", target: "t5", backend: "hc", kind: "agent", terminalAddress: "t5", hcAddress: "t5",
        harness: "agy", machine: "home", folder: "/scratch", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true,
        harnessStatus: "off", toolReadiness: "cli",
      };
      const tmuxOff = {
        key: "tmux:%12", target: "%12", backend: "tmux", kind: "agent", terminalAddress: "%12", hcAddress: null,
        harness: "claude", machine: "home", folder: "/scratch", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: false, reachable: true,
        harnessStatus: "off", toolReadiness: "cli",
      };
      ws.serve({
        type: "welcome",
        protocolVersion: 1,
        serverVersion: "test",
        sessions: [hcOff, tmuxOff],
        threads: [],
        bindings: [
          { tabId: 42, sessionKey: "run:9", boundBy: "user", boundAt: 1, url: tab42.url, title: tab42.title },
          { tabId: 43, sessionKey: "run:10", boundBy: "user", boundAt: 1, url: tab43.url, title: tab43.title },
        ],
        tickets: [],
        tasks: [],
        workspaces: [],
      });
      await sleep(20);
      const lastState = panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;
      console.log(JSON.stringify({
        lastState,
        rebound: ws.sent.filter((m) => m.type === "session.bind"),
        localStored,
        sessionStored,
      }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`MV3 cold-restart harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      lastState: ExtensionStateSnapshot;
      rebound: { tabId: number; sessionKey: string }[];
      localStored: Record<string, unknown>[];
      sessionStored: Record<string, unknown>[];
    };

    expect(out.lastState.selectedSessionKey).toBe("hc:t5");
    expect(out.lastState.tabSessions).toEqual({ 42: "hc:t5", 43: "tmux:%12" });
    expect(out.lastState.preferredSessions).toEqual({ "http://localhost:3000": "hc:t5", "http://localhost:4000": "tmux:%12" });
    expect(out.rebound.map((b) => [b.tabId, b.sessionKey])).toEqual([
      [42, "hc:t5"],
      [43, "tmux:%12"],
    ]);
  });

  test("MV3 background: stale session.configure.result never clobbers newer unrelated feature keys, adoptedSessions keeps fresher features, and SETTINGS_SAVE hub switch / token clear resets telemetry to null", () => {
    const bgPath = resolve(ROOT, "extension", "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      const tab = { id: 42, windowId: 1, url: "http://localhost:3000/app", title: "App", active: true, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          getURL: (path) => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + path,
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc-42", result: tab.url }] : [{}]) },
        tabs: { query: async () => [tab], get: async () => tab, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws1 = sockets.at(-1);
      ws1.readyState = 1;
      ws1.emit("open");
      const baseRun9 = {
        key: "run:9", target: "t5", backend: "hc", kind: "agent", terminalAddress: "t5", hcAddress: "t5",
        harness: "agy", machine: "home", folder: "/scratch", ticketSlug: "chat-1", ticketTitle: "Styles",
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true,
        harnessStatus: "adopted", toolReadiness: "cli", features: { tasks: true, loop: false, telemetry: true },
      };
      const hcT6 = {
        key: "hc:t6", target: "t6", backend: "hc", kind: "agent", terminalAddress: "t6", hcAddress: "t6",
        harness: "claude", machine: "home", folder: "/scratch", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true,
        harnessStatus: "off", toolReadiness: "cli",
      };
      ws1.serve({
        type: "welcome", protocolVersion: 1, serverVersion: "test",
        sessions: [baseRun9, hcT6], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [],
        telemetry: { enabled: true, excludedProjects: ["hub-a"] },
      });
      await sleep(10);

      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "cuddy-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const fromPanel = (m) => portMsg[0](m);
      const lastState = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;

      // Case A: sessions.updated lands BEFORE stale session.configure.result with our loop: true AND another client's tasks: false.
      fromPanel({ type: "SESSION_CONFIGURE", requestId: "cfg-a", sessionKey: "run:9", features: { loop: true } });
      await sleep(5);
      ws1.serve({
        type: "sessions.updated",
        sessions: [{ ...baseRun9, features: { tasks: false, loop: true, telemetry: true } }, hcT6],
      });
      await sleep(5);
      ws1.serve({
        type: "session.configure.result",
        requestId: "cfg-a",
        ok: true,
        runId: 9,
        features: { tasks: true, loop: true, telemetry: true },
      });
      await sleep(5);
      const featuresAfterCaseA = lastState().sessions.find((s) => s.key === "run:9").features;

      // Case B: sessions.updated lands BEFORE stale session.configure.result with unrelated tasks: true (telemetry: false not yet in push).
      fromPanel({ type: "SESSION_CONFIGURE", requestId: "cfg-b", sessionKey: "run:9", features: { telemetry: false } });
      await sleep(5);
      ws1.serve({
        type: "sessions.updated",
        sessions: [{ ...baseRun9, features: { tasks: true, loop: true, telemetry: true } }, hcT6],
      });
      await sleep(5);
      ws1.serve({
        type: "session.configure.result",
        requestId: "cfg-b",
        ok: true,
        runId: 9,
        features: { tasks: false, loop: true, telemetry: false },
      });
      await sleep(5);
      const featuresAfterCaseB = lastState().sessions.find((s) => s.key === "run:9").features;

      // Case C: sessions.updated adds run:21 with fresher features BEFORE session.adopt_draft.result arrives -> fresher features preserved!
      fromPanel({ type: "SESSION_ADOPT_DRAFT", requestId: "adopt-race", sessionKey: "hc:t6" });
      await sleep(5);
      const run21Fresh = {
        ...hcT6,
        key: "run:21",
        ticketSlug: "chat-21",
        ticketTitle: "Fresh chat",
        harnessStatus: "adopted",
        features: { tasks: false, loop: true, telemetry: false },
      };
      ws1.serve({
        type: "sessions.updated",
        sessions: [lastState().sessions.find((s) => s.key === "run:9"), run21Fresh],
      });
      await sleep(5);
      ws1.serve({
        type: "session.adopt_draft.result",
        requestId: "adopt-race",
        ok: true,
        runId: 21,
        ticket: { slug: "chat-21", title: "Fresh chat", status: "in_progress", project: "chat", draft: true },
        features: { tasks: true, loop: false, telemetry: true },
      });
      await sleep(5);
      const run21Features = lastState().sessions.find((s) => s.key === "run:21").features;

      // Case D: SETTINGS_SAVE switching hubs clears Hub A's telemetry immediately BEFORE Hub B welcomes;
      // clearing token also clears Hub B's telemetry back to null.
      const telemetryBeforeSwitch = lastState().telemetry;
      fromPanel({ type: "SETTINGS_SAVE", settings: { host: "127.0.0.1", port: 8559, token: "tok-b" } });
      await sleep(10);
      const telemetryDuringSwitch = lastState().telemetry;
      const ws2 = sockets.at(-1);
      ws2.readyState = 1;
      ws2.emit("open");
      ws2.serve({
        type: "welcome", protocolVersion: 1, serverVersion: "test",
        sessions: [], threads: [], bindings: [], tickets: [], tasks: [], workspaces: [],
        telemetry: { enabled: false, excludedProjects: ["hub-b"] },
      });
      await sleep(10);
      const telemetryOnHubB = lastState().telemetry;
      fromPanel({ type: "SETTINGS_SAVE", settings: { host: "127.0.0.1", port: 8559, token: "" } });
      await sleep(10);
      const telemetryAfterClearToken = lastState().telemetry;

      console.log(JSON.stringify({
        featuresAfterCaseA,
        featuresAfterCaseB,
        run21Features,
        telemetryBeforeSwitch,
        telemetryDuringSwitch,
        telemetryOnHubB,
        telemetryAfterClearToken,
      }));
      process.exit(0);
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`MV3 regression harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      featuresAfterCaseA: Record<string, boolean>;
      featuresAfterCaseB: Record<string, boolean>;
      run21Features: Record<string, boolean>;
      telemetryBeforeSwitch: ChromeTelemetrySettings | null;
      telemetryDuringSwitch: ChromeTelemetrySettings | null;
      telemetryOnHubB: ChromeTelemetrySettings | null;
      telemetryAfterClearToken: ChromeTelemetrySettings | null;
    };

    expect(out.featuresAfterCaseA).toEqual({ tasks: false, loop: true, telemetry: true });
    expect(out.featuresAfterCaseB).toEqual({ tasks: true, loop: true, telemetry: false });
    expect(out.run21Features).toEqual({ tasks: false, loop: true, telemetry: false });
    expect(out.telemetryBeforeSwitch).toEqual({ enabled: true, excludedProjects: ["hub-a"] });
    expect(out.telemetryDuringSwitch).toBeNull();
    expect(out.telemetryOnHubB).toEqual({ enabled: false, excludedProjects: ["hub-b"] });
    expect(out.telemetryAfterClearToken).toBeNull();
  });
});

// ── FakeDOM tasks-view.ts & sea-nav.ts live feature gating ──────────────────

const PANE = `<div data-ws-banner hidden></div><div data-ticket-bar hidden></div><div data-now-strip hidden></div><div data-loop-strip hidden></div>
<div class="threads-toolbar">
<div class="seg-group" data-thread-status-group><button data-thread-status="active"></button><button data-thread-status="resolved"></button></div>
<div data-thread-scope-group><button data-thread-scope="page"></button><button data-thread-scope="app"></button></div>
<div data-thread-view-group><button data-thread-view="list"></button><button data-thread-view="ticket"></button></div>
</div>
<span data-thread-active-n></span><span data-thread-resolved-n></span>
<div data-threads-empty hidden></div><div data-threads-list></div>`;

const GLOBALS = ["document", "window", "CSS", "requestAnimationFrame", "getComputedStyle", "setInterval", "clearInterval", "Element", "HTMLInputElement", "HTMLFormElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLDetailsElement"] as const;

describe("tasks-view.ts & sea-nav.ts: live features.loop / features.tasks gating", () => {
  const saved: Record<string, unknown> = {};
  let view: TasksView | null = null;

  beforeEach(() => {
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    for (const k of GLOBALS) (globalThis as Record<string, unknown>)[k] = saved[k];
  });

  function installDom(htmlMarkup: string) {
    const doc = new FakeDocument(htmlMarkup, {});
    Object.assign(globalThis, {
      document: doc,
      window: { matchMedia: () => ({ matches: true }), addEventListener: () => {}, removeEventListener: () => {} },
      CSS: { escape: (s: string) => s },
      Element: FakeElement,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLDetailsElement: class {},
      HTMLFormElement: FakeFormElement,
      requestAnimationFrame: (fn: () => void) => (fn(), 0),
      getComputedStyle: () => ({ rowGap: "6px" }),
      setInterval: () => 0,
      clearInterval: () => {},
    });
    return doc;
  }

  test("tasks-view.ts: adopted draft toggles Dev Loop ON/OFF and Tasks OFF live; workspace toggles Dev Loop OFF/ON; zero CLI banner or toolbar Turn-into-ticket button", () => {
    const doc = installDom(PANE);
    const adoptedCli = makeSession({
      key: "run:9",
      harnessStatus: "adopted",
      toolReadiness: "cli",
      ticketSlug: "chat-1",
      ticketTitle: "Ship styles",
      features: { tasks: true, loop: false, telemetry: true },
    });
    const activePin: AnnotationThread = {
      id: "thr-1",
      kind: "element",
      status: "open",
      ticketSlug: "chat-1",
      sessionId: "run:9",
      pageUrl: "https://docs.example.test/guide",
      pageKey: "https://docs.example.test/guide",
      pageTitle: "Guide",
      selector: "button.save",
      anchor: { tag: "button", text: "Save", rect: { x: 0, y: 0, width: 40, height: 20 } },
      createdAt: NOW - 10_000,
      updatedAt: NOW - 5_000,
      resolvedAt: null,
      messages: [{ id: "m1", author: "user", authorLabel: "You", body: "Check save button", createdAt: NOW - 10_000 }],
    };
    let state: ExtensionStateSnapshot = {
      connection: "connected",
      connectionError: null,
      settings: { host: "127.0.0.1", port: 8558, token: "tok" },
      activeTab: { tabId: 9, windowId: 1, url: "https://docs.example.test/guide", title: "Guide", active: true, updatedAt: NOW },
      activeTabAllowed: false,
      selectedSessionKey: "run:9",
      sessions: [adoptedCli],
      projects: [{ name: "app", path: "/repos/app" }],
      tabs: [],
      bindings: [],
      threads: [activePin],
      tickets: [draftTicket, { slug: "app-1", title: "Planner", status: "in_progress", project: "app", draft: false }],
      tasks: [],
      loops: { "chat-1": sampleLoop("chat-1"), "app-1": sampleLoop("app-1") },
      annotations: [],
      workspaces: [],
      activeWorkspace: null,
      previewDomains: [],
      preferredSessions: {},
      tabSessions: {},
      activePinStates: {},
    } as unknown as ExtensionStateSnapshot;

    const posted: PanelToBgMessage[] = [];
    const asked: PanelHubRequest[] = [];
    const toasts: [string, string][] = [];
    let chosen: ChromeSessionSummary | null = adoptedCli;

    const q = (s: string) => doc.querySelector(s);

    view = mountTasksView({
      client: {
        post: (msg) => void posted.push(msg),
        ask: (req) => new Promise(() => void asked.push(req)) as never,
      },
      els: {
        list: q("[data-threads-list]") as never,
        empty: q("[data-threads-empty]") as never,
        banner: q("[data-ws-banner]") as never,
        ticketBar: q("[data-ticket-bar]") as never,
        nowStrip: q("[data-now-strip]") as never,
        loopStrip: q("[data-loop-strip]") as never,
        statusBtns: doc.querySelectorAll("[data-thread-status]") as never,
        scopeGroup: q("[data-thread-scope-group]") as never,
        scopeBtns: doc.querySelectorAll("[data-thread-scope]") as never,
        viewGroup: q("[data-thread-view-group]") as never,
        viewBtns: doc.querySelectorAll("[data-thread-view]") as never,
        activeCount: q("[data-thread-active-n]") as never,
        resolvedCount: q("[data-thread-resolved-n]") as never,
      },
      state: () => state,
      selectedSession: () => chosen,
      shown: () => true,
      showTab: () => view!.render(),
      requestRender: () => view!.render(),
      toast: (tone, text) => void toasts.push([tone, text]),
      shots: { hub: () => null, cache: new ThreadShotCache(), open: () => {} },
      ticketUrl: (slug) => `http://127.0.0.1:8558/t/${slug}`,
      openFile: () => {},
      locateInPanel: () => {},
      onViewModeChange: () => {},
      now: () => NOW,
    });
    view.render();

    // Adopted backing draft default: loopStrip hidden, Tasks board shown cleanly with zero CLI banner and zero toolbar Turn-into-ticket button.
    expect(q("[data-loop-strip]")?.hidden).toBe(true);
    expect(q("[data-cli-brief]")).toBeNull();
    expect(q("[data-turn-into-ticket]")).toBeNull();
    expect(q("[data-task-section=\"human\"] .tb-head")?.textContent).toBe("Tasks");
    expect(asked).toEqual([]);

    // Live toggle Dev Loop ON on adopted draft -> loopStrip immediately appears!
    chosen = { ...adoptedCli, features: { tasks: true, loop: true, telemetry: true } };
    state = { ...state, sessions: [chosen] };
    view.render();
    expect(q("[data-loop-strip]")?.hidden).toBe(false);

    // Select an active pin on the page, then toggle Tasks OFF while Dev Loop stays ON:
    // loopStrip stays visible, .threads-toolbar and Active/Resolved .seg-group hide, and page selection clears!
    view.openThread("thr-1");
    expect(posted.filter((m) => m.type === "THREAD_SELECT_PAGE").at(-1)).toEqual({ type: "THREAD_SELECT_PAGE", threadId: "thr-1" });
    expect(q(".threads-toolbar")?.hidden).toBe(false);
    expect(q("[data-thread-status-group]")?.hidden).toBe(false);
    chosen = { ...adoptedCli, features: { tasks: false, loop: true, telemetry: true } };
    state = { ...state, sessions: [chosen] };
    view.render();
    expect(q("[data-loop-strip]")?.hidden).toBe(false);
    expect(q(".threads-toolbar")?.hidden).toBe(true);
    expect(q("[data-thread-status-group]")?.hidden).toBe(true);
    expect(q("[data-tasks-feature-off]")?.textContent).toContain("Tasks & Pins are off for this session");
    expect(q('[data-task-input="add"]')).toBeNull();
    expect(posted.filter((m) => m.type === "THREAD_SELECT_PAGE").at(-1)).toEqual({ type: "THREAD_SELECT_PAGE", threadId: null });

    // Re-enabling Tasks restores .threads-toolbar and the Active/Resolved .seg-group cleanly.
    chosen = { ...adoptedCli, features: { tasks: true, loop: true, telemetry: true } };
    state = { ...state, sessions: [chosen] };
    view.render();
    expect(q(".threads-toolbar")?.hidden).toBe(false);
    expect(q("[data-thread-status-group]")?.hidden).toBe(false);

    // Live toggle Dev Loop OFF on workspace -> loopStrip hides immediately!
    const wsSess = makeSession({
      key: "run:4",
      harnessStatus: "workspace",
      toolReadiness: "native",
      ticketSlug: "app-1",
      features: { tasks: true, loop: true, telemetry: true },
    });
    chosen = wsSess;
    state = { ...state, sessions: [wsSess] };
    view.render();
    expect(q("[data-loop-strip]")?.hidden).toBe(false);

    chosen = { ...wsSess, features: { tasks: true, loop: false, telemetry: true } };
    state = { ...state, sessions: [chosen] };
    view.render();
    expect(q("[data-loop-strip]")?.hidden).toBe(true);
  });

  test("sea-nav.ts: Side Panel Ticket tab hides its Dev Loop DAG when liveSession.features.loop === false, keeping full-tab Ticket DAG intact", () => {
    const doc = installDom('<div id="side"></div><div id="full"></div>');
    const sideRoot = doc.querySelector("#side")!;
    const fullRoot = doc.querySelector("#full")!;

    const baseCtx = (loopOn: boolean) => ({
      connected: true,
      attachedKey: "run:4",
      attachable: new Set(["run:4"]),
      mapping: new Set<string>(),
      openTabs: { bySession: new Map(), byProject: new Map(), deck: [] },
      projects: ["app"],
      sessions: [
        makeSession({
          key: "run:4",
          harnessStatus: "workspace",
          ticketSlug: "app-1",
          features: { tasks: true, loop: loopOn, telemetry: true },
        }),
      ],
      tickets: [{ slug: "app-1", title: "Planner", status: "in_progress", project: "app", draft: false }],
      tasks: [],
      annotations: [],
      loops: { "app-1": sampleLoop("app-1") },
    });

    const commonDeps = {
      ask: async () => null as never,
      attach: () => {},
      mapProject: () => {},
      focusTabs: () => {},
      groupTabs: () => {},
      showTab: () => {},
      toast: () => {},
      now: () => NOW,
    };

    const sideNav = mountSeaNav(sideRoot as never, { ...commonDeps, showTimeline: false, loopFollowsSession: true });
    const fullNav = mountSeaNav(fullRoot as never, { ...commonDeps, showTimeline: true });
    try {
      sideNav.setRoot({ view: "ticket", slug: "app-1" });
      fullNav.setRoot({ view: "ticket", slug: "app-1" });

      // Loop ON: both the Side Panel DAG and the full-tab DAG visible.
      sideNav.render(null, baseCtx(true));
      fullNav.render(null, baseCtx(true));
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);
      expect(fullRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);

      // Loop OFF: the Side Panel DAG hides, while the full-tab DAG stays visible!
      sideNav.render(null, baseCtx(false));
      fullNav.render(null, baseCtx(false));
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(true);
      expect(fullRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);

      // Loop back ON: the Side Panel DAG reappears.
      sideNav.render(null, baseCtx(true));
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);

      // Older-hub untracked terminal (harnessStatus === undefined, non-run key) does NOT hide the DAG.
      sideNav.render(null, {
        ...baseCtx(true),
        attachedKey: "hc:t4",
        sessions: [
          makeSession({
            key: "hc:t4",
            harnessStatus: undefined,
            ticketSlug: "app-1",
            features: { tasks: true, loop: false, telemetry: true },
          }),
        ],
      });
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);

      // When two live sessions share a ticket slug, ctx.attachedKey wins over array order.
      const runLoopOff = makeSession({
        key: "run:1",
        harnessStatus: "workspace",
        ticketSlug: "app-1",
        features: { tasks: true, loop: false, telemetry: true },
      });
      const runLoopOn = makeSession({
        key: "run:2",
        harnessStatus: "workspace",
        ticketSlug: "app-1",
        features: { tasks: true, loop: true, telemetry: true },
      });
      sideNav.render(null, {
        ...baseCtx(true),
        attachedKey: "run:2",
        sessions: [runLoopOff, runLoopOn],
      });
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(false);

      sideNav.render(null, {
        ...baseCtx(true),
        attachedKey: "run:1",
        sessions: [runLoopOn, runLoopOff],
      });
      expect(sideRoot.querySelector(".sv-loop-dag")?.hidden).toBe(true);
    } finally {
      sideNav.destroy();
      fullNav.destroy();
    }
  });
});
