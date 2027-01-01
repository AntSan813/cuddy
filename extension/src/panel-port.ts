/**
 * An extension page's line to the background worker: the Side Panel and the
 * full-tab workspace (app.html) each hold one, on the `cuddy-sidepanel` port.
 *
 * - Messages posted while the worker is away (MV3 puts it to sleep) wait in a
 *   short queue (enqueuePanelMessage) and go out once it is back.
 * - A dropped port reconnects with a short backoff (portReconnectDelayMs) and
 *   asks for the state again, so the page redraws from the worker's truth.
 * - `ask` sends a hub request and resolves with its `*_RESULT`, matched by
 *   requestId: the worker tells every open page each result, and only the
 *   page that asked is waiting. It resolves null when the worker went away
 *   first, so no caller waits forever.
 */
import type { BgToPanelMessage, PanelHubRequest, PanelHubResult, PanelHubResultFor, PanelToBgMessage } from "./messages";
import { enqueuePanelMessage, portReconnectDelayMs } from "./resilience";

export const PANEL_PORT_NAME = "cuddy-sidepanel";

/** What a page says when an `ask` resolved null: the worker went away before the hub answered. */
export const LOST_WORKER = "Lost the extension's background worker — try again.";

/** A fresh id for a hub request, its kind first (`timeline-…`), so its answer finds the page that asked. */
export const requestId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

/** Every hub request's result type: these are answers to `ask`, never handed to `onMessage`. */
const HUB_RESULT_TYPES: Readonly<Record<PanelHubResult["type"], true>> = {
  PROMPT_READ_RESULT: true,
  PROMPT_RESPOND_RESULT: true,
  THREAD_DELIVER_RESULT: true,
  TASK_CHANGE_RESULT: true,
  TASK_UNBLOCK_REPLY_RESULT: true,
  LOOP_ACTION_RESULT: true,
  ANNOTATION_TRIAGE_RESULT: true,
  TICKETS_LIST_RESULT: true,
  TICKET_GET_RESULT: true,
  INSIGHTS_GET_RESULT: true,
  INSIGHTS_CONFIG_RESULT: true,
  INSIGHTS_CLEAR_RESULT: true,
  INSIGHTS_TICKET_RESULT: true,
  SESSION_ADOPT_DRAFT_RESULT: true,
  SESSION_CONFIGURE_RESULT: true,
  SESSION_DETACH_RESULT: true,
  SESSION_BRIEF_RESULT: true,
  TICKET_PROMOTE_RESULT: true,
  TICKET_WORKSPACE_CREATE_RESULT: true,
  TICKET_START_RESULT: true,
  BACKEND_SELECT_RESULT: true,
  SETTINGS_CONFIG_GET_RESULT: true,
  SETTINGS_CONFIG_SET_RESULT: true,
  SETTINGS_PROJECTS_LIST_RESULT: true,
  SETTINGS_PROJECT_ADD_RESULT: true,
  SETTINGS_PROJECT_EDIT_RESULT: true,
  SETTINGS_PROJECT_ARCHIVE_RESULT: true,
  SETTINGS_PROJECT_YAML_GET_RESULT: true,
  SETTINGS_PROJECT_YAML_SAVE_RESULT: true,
  SETTINGS_DOCTOR_RUN_RESULT: true,
};

export const isHubResult = (msg: BgToPanelMessage): msg is PanelHubResult => Object.hasOwn(HUB_RESULT_TYPES, msg.type);

export interface PanelPortHandlers {
  /** Every message but the answers to `ask`. */
  onMessage(msg: BgToPanelMessage): void;
  /** The worker went away: what the page had in flight with it is lost (its `ask`s have already resolved null). */
  onLost(): void;
  /** Opens the port; Chrome's by default. */
  connect?: () => chrome.runtime.Port;
}

export interface PanelPort {
  post(msg: PanelToBgMessage): void;
  ask<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null>;
  /** Whether a port is open now. */
  isOpen(): boolean;
  /** The page is going: stop reconnecting. */
  close(): void;
}

export function connectPanelPort(handlers: PanelPortHandlers): PanelPort {
  const open = handlers.connect ?? (() => chrome.runtime.connect({ name: PANEL_PORT_NAME }));
  let port: chrome.runtime.Port | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue: PanelToBgMessage[] = [];
  let closed = false;
  const asks = new Map<string, (res: PanelHubResult | null) => void>();

  function scheduleReconnect(): void {
    if (closed || timer || port) return;
    timer = setTimeout(() => {
      timer = null;
      connect(true);
    }, portReconnectDelayMs(attempt++));
  }

  function dropped(): void {
    port = null;
    for (const [id, resolve] of asks) {
      asks.delete(id);
      resolve(null);
    }
    handlers.onLost();
    scheduleReconnect();
  }

  function flush(): boolean {
    while (port && queue.length > 0) {
      try {
        port.postMessage(queue[0]);
        queue = queue.slice(1);
      } catch {
        port = null;
        scheduleReconnect();
        return false;
      }
    }
    return true;
  }

  function connect(isReconnect: boolean): void {
    if (closed || port) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    let next: chrome.runtime.Port;
    try {
      next = open();
    } catch {
      scheduleReconnect();
      return;
    }
    port = next;
    next.onMessage.addListener((msg: BgToPanelMessage) => {
      if (port !== next) return;
      attempt = 0;
      if (!isHubResult(msg)) return handlers.onMessage(msg);
      const resolve = asks.get(msg.requestId);
      asks.delete(msg.requestId);
      resolve?.(msg);
    });
    next.onDisconnect.addListener(() => {
      if (port === next) dropped();
    });
    const hadStateGet = queue.some((m) => m.type === "STATE_GET");
    // Back from a drop: ask for the state the worker holds now, unless it is already asked for.
    if (flush() && isReconnect && !hadStateGet && port === next) {
      try {
        next.postMessage({ type: "STATE_GET" } satisfies PanelToBgMessage);
      } catch {
        port = null;
        queue = enqueuePanelMessage(queue, { type: "STATE_GET" });
        scheduleReconnect();
      }
    }
  }

  function post(msg: PanelToBgMessage): void {
    if (port) {
      try {
        port.postMessage(msg);
        return;
      } catch {
        port = null;
      }
    }
    queue = enqueuePanelMessage(queue, msg);
    connect(true);
  }

  connect(false);

  return {
    post,
    ask<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null> {
      return new Promise((resolve) => {
        asks.set(req.requestId, (res) => resolve(res as PanelHubResultFor<R> | null));
        post(req);
      });
    },
    isOpen: () => port !== null,
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
