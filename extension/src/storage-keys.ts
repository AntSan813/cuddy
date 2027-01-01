/**
 * What the extension keeps in `chrome.storage.local`, by key, and who may read
 * and write it when. The worker reads its settings as it starts and tries
 * again until that works (startStorageLoad); it and every page wait for that
 * before they write any of these keys, so settings that couldn't be read are
 * never taken for none and written over.
 */

export const STORAGE_SETTINGS = "cuddy_settings";
export const STORAGE_PREFERRED = "cuddy_preferred_sessions";
export const STORAGE_SELECTED_SESSION = "cuddy_selected_session";
export const STORAGE_KNOWN_RUN_TERMINALS = "cuddy_known_run_terminals";
export const STORAGE_INCLUDE_SHOT = "cuddy_include_shot";
export const STORAGE_SIDE_PANEL_MODE = "cuddy_side_panel_mode";
export const STORAGE_AUTO_RELOAD = "cuddy_auto_reload_update";
/** The hub build the last reload was for, and the on-disk build the watcher last reloaded for (auto-reload.ts). */
export const STORAGE_RELOAD_FOR = "cuddy_reload_for";
export const STORAGE_AUTO_RELOAD_ATTEMPT = "cuddy_auto_reload_attempt";
export const STORAGE_PANEL_PREFS = "cuddy_panel_prefs";
export const STORAGE_PANEL_TAB = "cuddy_panel_tab";
export const STORAGE_SAVED_HUBS = "cuddy_saved_hubs";
export const STORAGE_PANEL_ANNOTATE = "cuddy_panel_annotate";
export const STORAGE_LAUNCH_ENABLE_HARNESS = "cuddyLaunchEnableHarness";

// ── Readiness: nothing is written over these keys before they could be read ──

/** Where the worker's first read stands. Pages ask the worker for it (STORAGE_READY) and wait. */
export type StorageReadiness = { state: "pending" } | { state: "ready" } | { state: "failed"; error: string; attempts: number };

/** The message a page sends the worker to learn where its read stands; it answers with a StorageReadiness. */
export const STORAGE_READY = "STORAGE_READY";

/** How long the worker waits before trying a failed read again: 1 s, doubling, at most a minute. */
export function storageRetryDelayMs(attempt: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
}

/** The worker's side: its first read, tried until it succeeds. */
export interface StorageLoader {
  /** Resolves once `load` has succeeded; never rejects. Every other read and every write of these keys waits on it. */
  ready: Promise<void>;
  /** The state once the attempt in flight, if any, has ended: ready or failed, never pending. */
  settled(): Promise<StorageReadiness>;
  /** Cut the wait before the next attempt short (a wake: the keepalive, a page asking, the browser starting). */
  retryNow(): void;
}

/**
 * `load` is the worker's own first read of these keys. While it fails the
 * worker stays unready (no connect, no write of defaults over his token and
 * hubs) and tries it again.
 */
export function startStorageLoad(
  load: () => Promise<void>,
  opts: { log?: (message: string) => void; delayMs?: (attempt: number) => number } = {},
): StorageLoader {
  const log = opts.log ?? (() => {});
  const delayMs = opts.delayMs ?? storageRetryDelayMs;
  let state: StorageReadiness = { state: "pending" };
  let attempts = 0;
  let inFlight: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => (resolveReady = resolve));

  const attempt = (): void => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const n = ++attempts;
    const run: Promise<void> = load()
      .then(
        () => {
          state = { state: "ready" };
          resolveReady();
        },
        (err: unknown) => {
          const error = err instanceof Error ? err.message : String(err);
          state = { state: "failed", error, attempts: n };
          const wait = delayMs(n);
          log(`reading the stored settings failed (attempt ${n}): ${error}; trying again in ${Math.round(wait / 1000)} s`);
          retryTimer = setTimeout(attempt, wait);
        },
      )
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
  };
  attempt();

  return {
    ready,
    settled: async () => {
      while (inFlight) await inFlight;
      return state;
    },
    // Only while it waits to try again: never a second attempt beside one in flight.
    retryNow: () => {
      if (retryTimer) attempt();
    },
  };
}

/**
 * A page's side: resolves once the worker says its read succeeded, asking
 * again every `retryMs` while it hasn't (no answer yet, or failed). Until then
 * the page must neither read nor write these keys.
 */
export async function waitForStorageReady(
  ask: () => Promise<StorageReadiness | undefined>,
  hooks: { onFailed?: (failed: Extract<StorageReadiness, { state: "failed" }>) => void; onReady?: () => void; sleep?: (ms: number) => Promise<void> } = {},
  retryMs = 2_000,
): Promise<void> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const reply = await ask().catch(() => undefined);
    if (reply?.state === "ready") {
      hooks.onReady?.();
      return;
    }
    if (reply?.state === "failed") hooks.onFailed?.(reply);
    await sleep(retryMs);
  }
}

/** The slice of a `chrome.storage` area a page uses. */
export interface StorageArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/** A page's reads and writes of these keys, held until the worker's read (`ready`) and then the page's own first one. */
export interface PageStorage {
  /** Read `keys` once the worker's read has succeeded and hand them to `apply`; writes wait for this. Rejects if the read fails, and writes then stay held. */
  load(keys: string[], apply: (stored: Record<string, unknown>) => void): Promise<void>;
  /**
   * Write what `items` returns once the page has loaded. `items` is called
   * then, so a write carries what the page holds after its read, never a
   * value from before it (an empty hub list written over the saved one).
   */
  write(items: () => Record<string, unknown>): Promise<void>;
}

export function createPageStorage(area: StorageArea, ready: Promise<void>): PageStorage {
  let markLoaded!: () => void;
  const loaded = new Promise<void>((resolve) => (markLoaded = resolve));
  return {
    load: (keys, apply) =>
      ready
        .then(() => area.get(keys))
        .then(apply)
        .then(markLoaded),
    write: (items) => loaded.then(() => area.set(items())),
  };
}
