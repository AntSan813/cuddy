/**
 * What the Sea's overview asks beyond reading (sea-view.ts, sea-nav.ts): map
 * a chat to a project, bring a chat's or project's open tab forward, gather
 * open tabs into Chrome tab groups — and the toasts that say how each went.
 * The Side Panel's Ticket pane and the full-tab workspace (app.ts) both draw
 * the Sea, so both hand these to mountSeaNav and route the background's
 * answers through `handleMessage`.
 */
import type { SeaNavDeps } from "./sea-nav";
import type { BgToPanelMessage, ExtensionStateSnapshot, PanelToBgMessage } from "./messages";
import { requestId } from "./panel-port";
import { groupSummary, nextTabToFocus } from "./tab-focus";

export interface SeaActionsIo {
  post(msg: PanelToBgMessage): void;
  toast(tone: "info" | "warn" | "error", text: string): void;
  state(): ExtensionStateSnapshot | null;
  /** Draw again: a project change started or settled. */
  render(): void;
}

export interface OrchestratorRestartResult {
  ok: boolean;
  created?: boolean;
  error?: string;
}

export interface SeaActions {
  deps: Pick<SeaNavDeps, "mapProject" | "focusTabs" | "groupTabs" | "restartOrchestrator">;
  /** The terminals whose project change is on its way to the hub. */
  mapping(): ReadonlySet<string>;
  /** Take the background's answer to one of these; false for any other message. */
  handleMessage(msg: BgToPanelMessage): boolean;
  /** The background went away: changes on their way are forgotten. Whether there were any. */
  connectionLost(): boolean;
}

/** Bring a tab and its window to the front. */
export async function focusChromeTab(tab: { tabId: number; windowId: number }): Promise<void> {
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.tabId, { active: true });
}

export function createSeaActions(io: SeaActionsIo): SeaActions {
  /** requestId → the terminal being mapped. */
  const maps = new Map<string, string>();
  /** requestId → waiter for a ticket-detail Restart orchestrator call. */
  const orchRestarts = new Map<string, (res: OrchestratorRestartResult | null) => void>();
  let groupRequest: string | null = null;

  return {
    deps: {
      mapProject(target, project) {
        const id = requestId("map");
        maps.set(id, target);
        io.post({ type: "SESSION_SET_PROJECT", requestId: id, target, project });
        io.render();
      },
      focusTabs(tabIds) {
        const state = io.state();
        if (!state) return;
        const tabs = tabIds.flatMap((id) => state.tabs.filter((t) => t.tabId === id));
        const next = nextTabToFocus(tabs, state.activeTab?.tabId ?? null);
        if (!next) return io.toast("warn", "That tab is closed.");
        void focusChromeTab(next).catch(() => io.toast("warn", "That tab is closed."));
      },
      groupTabs() {
        groupRequest = requestId("group");
        io.post({ type: "GROUP_PROJECT_TABS", requestId: groupRequest });
      },
      restartOrchestrator(project) {
        const id = requestId("orch-restart");
        return new Promise<OrchestratorRestartResult | null>((resolve) => {
          orchRestarts.set(id, resolve);
          io.post({ type: "ORCHESTRATOR_START", requestId: id, project, preserveSelection: true });
        });
      },
    },
    mapping: () => new Set(maps.values()),
    handleMessage(msg) {
      if (msg.type === "ORCHESTRATOR_START_RESULT") {
        const resolve = orchRestarts.get(msg.requestId);
        if (!resolve) return false;
        orchRestarts.delete(msg.requestId);
        resolve({ ok: msg.ok, created: msg.created, error: msg.error });
        return true;
      }
      if (msg.type === "SESSION_SET_PROJECT_RESULT") {
        const target = maps.get(msg.requestId);
        // Every open page hears the result; only the one that asked says so.
        if (target === undefined) return true;
        maps.delete(msg.requestId);
        if (msg.ok) io.toast("info", msg.project ? `Mapped ${target} to ${msg.project}.` : `Took ${target} off its project.`);
        else io.toast("error", msg.error ?? `Couldn't change ${target}'s project.`);
        io.render();
        return true;
      }
      if (msg.type === "GROUP_PROJECT_TABS_RESULT") {
        if (msg.requestId !== groupRequest) return true;
        groupRequest = null;
        if (!msg.ok) io.toast("error", msg.error ?? "Couldn't group tabs.");
        else if (msg.groupedTabs === 0) io.toast("info", "No open tabs belong to a project yet.");
        else io.toast("info", groupSummary(msg.groupedTabs, msg.projects));
        return true;
      }
      return false;
    },
    connectionLost() {
      const had = maps.size > 0 || orchRestarts.size > 0;
      maps.clear();
      for (const [id, resolve] of orchRestarts) {
        orchRestarts.delete(id);
        resolve(null);
      }
      return had;
    },
  };
}
