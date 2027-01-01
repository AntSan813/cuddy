/**
 * cuddy's two right-click menu items, and the pure decisions behind them:
 *
 * - "Send selection to cuddy" on any http(s) page: Chrome hands the click
 *   handler the selected text and page URL, so nothing is injected into or
 *   read from the page, and every page tool stays local-only.
 * - "Annotate with cuddy" on a page, image, or link: opens the element picker
 *   on any http(s) page, as Annotate and Alt+Shift+P do. Agents still can't
 *   read or drive the page unless he allows them on it.
 */
/// <reference path="./chrome.d.ts" />
import type { ChromeBinding, ChromeSessionSummary, ChromeTab, ChromeWorkspaceEntry } from "../../src/core/chrome-protocol";
import { resolveTabSessionKey } from "./session-format";

export const MENU_SEND_SELECTION = "cuddy-send-selection";
export const MENU_ANNOTATE_PAGE = "cuddy-annotate-page";

const WEB_PAGES = ["http://*/*", "https://*/*"];

export const NO_SELECTION_TARGET_HINT = "Connect a cuddy agent session first to send selections.";
export const ANNOTATE_WEB_PAGE_HINT = "Switch to a web page (http/https) to annotate.";

/**
 * Replace cuddy's menu items with the current set. Chrome keeps menu items
 * across worker restarts, so this runs on install and update only; clearing
 * first means a reload never trips a duplicate-id error.
 */
export async function registerContextMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  const created = () => void chrome.runtime.lastError;
  chrome.contextMenus.create(
    { id: MENU_SEND_SELECTION, title: "Send selection to cuddy", contexts: ["selection"], documentUrlPatterns: WEB_PAGES },
    created,
  );
  chrome.contextMenus.create(
    { id: MENU_ANNOTATE_PAGE, title: "Annotate with cuddy", contexts: ["page", "image", "link"], documentUrlPatterns: WEB_PAGES },
    created,
  );
}

/** A session a selection can be sent to: an AI agent on a terminal cuddy reaches. */
function isPromptableAgent(s: ChromeSessionSummary): boolean {
  return s.controllable && s.kind !== "shell";
}

/**
 * Where a selection from `tab` goes: the agent the Side Panel shows for it
 * (resolveTabSessionKey: a workspace tab's own, else the one picked last),
 * else the only agent running. Null when none of those is an agent cuddy can
 * prompt, so the user picks one rather than cuddy guessing among several.
 */
export function selectionTarget(opts: {
  tab: Pick<ChromeTab, "tabId" | "url"> | null;
  tabSessions: Readonly<Record<number, string>>;
  bindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  workspaces?: readonly ChromeWorkspaceEntry[];
  previewDomains?: readonly string[];
  localHosts?: readonly string[];
  preferredSessions: Readonly<Record<string, string>>;
  selectedSessionKey: string | null;
  sessions: readonly ChromeSessionSummary[];
}): ChromeSessionSummary | null {
  const agents = opts.sessions.filter(isPromptableAgent);
  const key = resolveTabSessionKey({
    tab: opts.tab,
    tabSessions: opts.tabSessions,
    bindings: opts.bindings,
    workspaces: opts.workspaces,
    previewDomains: opts.previewDomains,
    localHosts: opts.localHosts,
    preferredSessions: opts.preferredSessions,
    sessions: agents,
    currentSessionKey: opts.selectedSessionKey,
  });
  return (key ? agents.find((s) => s.key === key) : null) ?? (agents.length === 1 ? agents[0]! : null);
}
