/**
 * The extension's stored settings (chrome.storage.local): the worker's first
 * read of them, tried until it works, and the pages that wait for it, so
 * settings that couldn't be read are never taken for none and written over.
 * Against an in-memory area, and with background.ts under a fake `chrome`.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "path";
import {
  createPageStorage,
  startStorageLoad,
  storageRetryDelayMs,
  waitForStorageReady,
  STORAGE_SAVED_HUBS,
  type StorageArea,
  type StorageReadiness,
} from "../extension/src/storage-keys";

const ROOT = resolve(import.meta.dir, "..");

const SETTINGS = { host: "192.168.0.10", port: 8558, token: "tok-stored" };
const HUBS = [
  { id: "h1", name: "home", host: "192.168.0.10", port: 8558, token: "tok-stored" },
  { id: "h2", name: "work", host: "192.168.0.48", port: 8558, token: "tok-work" },
];
const STORED = { cuddy_settings: SETTINGS, cuddy_saved_hubs: HUBS };

/** An in-memory `chrome.storage` area that records each call. */
function memoryArea(initial: Record<string, unknown>): StorageArea & { data: Record<string, unknown>; calls: string[] } {
  const data = { ...initial };
  const calls: string[] = [];
  return {
    data,
    calls,
    get: async (keys) => {
      calls.push("get");
      return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    set: async (items) => {
      calls.push(`set ${Object.keys(items).sort().join(",")}`);
      Object.assign(data, items);
    },
  };
}

/**
 * background.ts under a fake `chrome` whose local storage starts as `initial`,
 * then `body`. `storage` (JS source) may wrap get/set: it gets `base` (the
 * plain in-memory area) and returns the area the worker uses. `body` sees
 * `listeners`, `localStore`, `wsInstances`, `wsSent`, `warnings`, `settle()`,
 * `ask()` (a page's STORAGE_READY) and `out`, which is printed.
 */
function runBackground(initial: Record<string, unknown>, body: string, storage = "base"): Record<string, unknown> {
  const code = `
    const listeners = { onConnect: [], onMessage: [], onActivated: [], onRemoved: [], onUpdated: [], onFocusChanged: [], onCommand: [], onClicked: [], onAlarm: [] };
    const localStore = ${JSON.stringify(initial)};
    const wsInstances = [];
    const wsSent = [];
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(" "));
    class FakeWebSocket {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url) { this.url = url; this.readyState = 0; this._l = new Map(); wsInstances.push(this); }
      addEventListener(type, fn) { if (!this._l.has(type)) this._l.set(type, []); this._l.get(type).push(fn); }
      emit(type, ev = {}) { for (const fn of this._l.get(type) ?? []) fn(ev); }
      send(data) { wsSent.push(JSON.parse(data)); }
      close() { this.readyState = 3; }
    }
    globalThis.WebSocket = FakeWebSocket;
    const base = {
      get: async (keys) => Object.fromEntries(keys.filter((k) => k in localStore).map((k) => [k, structuredClone(localStore[k])])),
      set: async (items) => { Object.assign(localStore, structuredClone(items)); },
      remove: async (keys) => { for (const k of keys) delete localStore[k]; },
    };
    globalThis.chrome = {
      runtime: {
        id: "testext",
        getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
        onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      },
      tabs: {
        query: async () => [],
        get: async () => undefined,
        sendMessage: async () => ({}),
        onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
        onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
        onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
      },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: (fn) => listeners.onFocusChanged.push(fn) } },
      storage: { local: (${storage}), session: { get: async () => ({}), set: async () => {} } },
      action: { onClicked: { addListener: (fn) => listeners.onClicked.push(fn) } },
      alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) } },
      commands: { onCommand: { addListener: (fn) => listeners.onCommand.push(fn) } },
      scripting: { executeScript: async () => {} },
    };
    const settle = () => new Promise((r) => setTimeout(r, 25));
    const ask = () => new Promise((resolve) => listeners.onMessage[0]({ type: "STORAGE_READY" }, {}, resolve));
    const out = {};
    await import(${JSON.stringify(resolve(ROOT, "extension", "src", "background.ts"))});
    ${body}
    console.log(JSON.stringify(out));
  `;
  const res = Bun.spawnSync([process.execPath, "-e", code], { cwd: ROOT });
  if (res.exitCode !== 0) throw new Error(`harness failed:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  return JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as Record<string, unknown>;
}

describe("background.ts starting on stored settings", () => {
  test("it comes up paired: the stored hub and token connect, and nothing stored changes", () => {
    const out = runBackground(
      STORED,
      `await settle();
      if (wsInstances[0]) { wsInstances[0].readyState = 1; wsInstances[0].emit("open"); }
      out.urls = wsInstances.map((w) => w.url);
      out.hello = wsSent.find((m) => m.type === "hello") ?? null;
      out.readiness = await ask();
      out.stored = localStore;`,
    );
    expect(out.urls).toEqual(["ws://192.168.0.10:8558/chrome/ws"]);
    expect((out.hello as { token: string }).token).toBe("tok-stored");
    expect(out.readiness).toEqual({ state: "ready" });
    expect(out.stored).toEqual(STORED);
  });

  test("a settings read that fails is never taken for no settings: unready, no connect and no write until a wake reads them, then paired", () => {
    const out = runBackground(
      STORED,
      `await settle();
      out.afterFirst = { urls: wsInstances.length, stored: structuredClone(localStore) };
      // A page asking wakes a second read, which fails too: the page hears failed, not ready.
      out.failed = await ask();
      // A worker write meanwhile waits for the read; its message wakes a third read, which fails as well.
      const port = { name: "cuddy-sidepanel", sender: { url: "chrome-extension://testext/sidepanel.html" }, postMessage() {}, onMessage: { addListener: (fn) => (port.send = fn) }, onDisconnect: { addListener() {} } };
      listeners.onConnect[0](port);
      port.send({ type: "SIDE_PANEL_MODE_SET", mode: "global", tabId: null });
      await settle();
      out.beforeSuccess = { urls: wsInstances.length, stored: structuredClone(localStore) };
      // The keepalive's wake reads them at last, and the worker connects with the stored token.
      listeners.onAlarm[0]({ name: "cuddy-chrome-keepalive" });
      await settle();
      out.ready = await ask();
      if (wsInstances[0]) { wsInstances[0].readyState = 1; wsInstances[0].emit("open"); }
      out.after = { urls: wsInstances.map((w) => w.url), stored: localStore };
      out.hello = wsSent.find((m) => m.type === "hello") ?? null;
      out.warnings = warnings.filter((w) => w.includes("reading the stored settings failed") && w.includes("settings unreadable")).length;`,
      `(() => { let fails = 3; return { ...base, get: async (keys) => { if (keys.includes("cuddy_settings") && fails-- > 0) throw new Error("settings unreadable"); return base.get(keys); } }; })()`,
    );
    expect(out.afterFirst).toEqual({ urls: 0, stored: STORED });
    expect(out.failed).toEqual({ state: "failed", error: "settings unreadable", attempts: 2 });
    expect(out.beforeSuccess).toEqual({ urls: 0, stored: STORED });
    expect(out.ready).toEqual({ state: "ready" });
    expect(out.after).toEqual({ urls: ["ws://192.168.0.10:8558/chrome/ws"], stored: { ...STORED, cuddy_side_panel_mode: "global" } });
    expect((out.hello as { token: string }).token).toBe("tok-stored");
    expect(out.warnings).toBe(3);
  });

  test("a Side Panel opened while the worker still reads waits for it, so saving one hub keeps the others and their tokens", () => {
    const out = runBackground(
      STORED,
      `const { createPageStorage, waitForStorageReady, STORAGE_SAVED_HUBS } = await import(${JSON.stringify(resolve(ROOT, "extension", "src", "storage-keys.ts"))});
      const { normalizeSavedHubs, upsertSavedHub } = await import(${JSON.stringify(resolve(ROOT, "extension", "src", "session-format.ts"))});
      let savedHubs = [];
      const storage = createPageStorage(chrome.storage.local, waitForStorageReady(ask));
      void storage.load([STORAGE_SAVED_HUBS], (stored) => { savedHubs = normalizeSavedHubs(stored[STORAGE_SAVED_HUBS]); });
      await settle();
      out.panelHubsMeanwhile = savedHubs.length;
      releaseRead();
      await settle();
      savedHubs = upsertSavedHub(savedHubs, { name: "home", host: "192.168.0.10", port: 8558, token: "tok-rotated" }, 100);
      await storage.write(() => ({ [STORAGE_SAVED_HUBS]: savedHubs }));
      out.stored = localStore.cuddy_saved_hubs;`,
      // The worker's first read waits until the panel has opened.
      `(() => { let first = true; const held = new Promise((r) => (globalThis.releaseRead = r)); return { ...base, get: async (keys) => { const v = await base.get(keys); if (first) { first = false; await held; } return v; } }; })()`,
    );
    expect(out.panelHubsMeanwhile).toBe(0);
    const stored = out.stored as { name: string; token: string }[];
    expect(stored.map((h) => [h.name, h.token])).toEqual([["home", "tok-rotated"], ["work", "tok-work"]]);
  });
});

describe("readiness helpers", () => {
  test("a failed read is tried again after 1 s, doubling to at most a minute", () => {
    expect([1, 2, 3, 6, 7, 20].map(storageRetryDelayMs)).toEqual([1_000, 2_000, 4_000, 32_000, 60_000, 60_000]);
  });

  test("startStorageLoad: failed, then ready on a retry; ready resolves only then", async () => {
    let fails = 1;
    const logs: string[] = [];
    const loader = startStorageLoad(async () => { if (fails-- > 0) throw new Error("disk full"); }, { log: (m) => logs.push(m), delayMs: () => 60_000 });
    let ready = false;
    void loader.ready.then(() => (ready = true));
    expect(await loader.settled()).toEqual({ state: "failed", error: "disk full", attempts: 1 });
    expect(ready).toBe(false);
    expect(logs).toEqual(["reading the stored settings failed (attempt 1): disk full; trying again in 60 s"]);
    loader.retryNow();
    await loader.ready;
    expect(await loader.settled()).toEqual({ state: "ready" });
  });

  test("waitForStorageReady: asks again while there is no answer or a failure, says so, and resolves on ready", async () => {
    const replies: (StorageReadiness | undefined)[] = [undefined, { state: "failed", error: "disk full", attempts: 1 }, { state: "ready" }];
    const seen: string[] = [];
    await waitForStorageReady(async () => replies.shift(), {
      onFailed: (f) => seen.push(`failed: ${f.error}`),
      onReady: () => seen.push("ready"),
      sleep: async () => void seen.push("sleep"),
    });
    expect(seen).toEqual(["sleep", "failed: disk full", "sleep", "ready"]);
  });

  test("createPageStorage: nothing is read before ready, and a write waits for the read and carries what the page holds then", async () => {
    const area = memoryArea({ cuddy_saved_hubs: HUBS });
    let release!: () => void;
    const storage = createPageStorage(area, new Promise<void>((r) => (release = r)));
    let hubs: unknown[] = [];
    const loaded = storage.load([STORAGE_SAVED_HUBS], (s) => (hubs = s[STORAGE_SAVED_HUBS] as unknown[]));
    const write = storage.write(() => ({ [STORAGE_SAVED_HUBS]: hubs }));
    await Bun.sleep(5);
    expect(area.calls).toEqual([]);
    release();
    await Promise.all([loaded, write]);
    expect(area.calls).toEqual(["get", "set cuddy_saved_hubs"]);
    expect(area.data.cuddy_saved_hubs).toEqual(HUBS);
  });
});
