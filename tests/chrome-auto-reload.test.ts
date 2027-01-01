/**
 * The fast reload loop for the extension: the hub's build pushed live, a
 * folder kept on it by a watcher command, and the extension reloading itself
 * once that folder holds the new build, never in a loop.
 *
 * - The pure decisions (extension/src/auto-reload.ts) and the watcher
 *   commands (session-format.ts extensionWatchCommands).
 * - The generated macOS/Linux watcher run for real under sh, bash and zsh
 *   against a live HTTP server: atomic updates with build-info.json last,
 *   no-op polls skipped, a broken archive retried, a foreign folder refused.
 * - background.ts under a fake `chrome`: `extension.build` pushes, the
 *   on-disk watcher's reload, its loop guard across a reload that kept the
 *   old build, the stale-reload warning, the toggle and the Reload button.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, watch, writeFileSync } from "fs";
import { join, resolve } from "path";
import {
  autoReloadTarget,
  buildIdOf,
  isUpdateAvailable,
  readDiskBuildId,
  reloadForAfterServerBuild,
  reloadKeptOldBuild,
  reloadStateAtStartup,
  shouldWatchDiskBuild,
} from "../extension/src/auto-reload";
import { extensionUpdateCommands, extensionWatchCommands } from "../extension/src/session-format";
import { buildZipBuffer } from "../src/core/chrome-extension-pkg";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const ROOT = resolve(import.meta.dir, "..");
const BG_PATH = resolve(ROOT, "extension", "src", "background.ts");

afterAll(() => cleanupTmpDirs());

describe("auto-reload decisions", () => {
  test("an update is a hub build other than the running one, never for an unbundled build", () => {
    expect(isUpdateAvailable("aaa", "bbb")).toBe(true);
    expect(isUpdateAvailable("aaa", "aaa")).toBe(false);
    expect(isUpdateAvailable("aaa", null)).toBe(false);
    expect(isUpdateAvailable("dev", "bbb")).toBe(false);
  });

  test("the folder's build-info.json is read past every cache; missing, half-written or foreign is null", async () => {
    const calls: { url: string; cache: unknown }[] = [];
    const fetchOf = (respond: () => Response | Promise<Response>) =>
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, cache: init?.cache });
        return respond();
      }) as unknown as typeof fetch;
    const URL_ = "chrome-extension://x/build-info.json";
    expect(await readDiskBuildId(fetchOf(() => Response.json({ buildId: "abc123def456" })), URL_)).toBe("abc123def456");
    expect(calls).toEqual([{ url: URL_, cache: "no-store" }]);
    expect(await readDiskBuildId(fetchOf(() => new Response("gone", { status: 404 })), URL_)).toBeNull();
    expect(await readDiskBuildId(fetchOf(() => new Response('{"buildId": "abc', { status: 200 })), URL_)).toBeNull();
    expect(await readDiskBuildId(fetchOf(() => Response.json({ buildId: "  " })), URL_)).toBeNull();
    expect(await readDiskBuildId(fetchOf(() => Promise.reject(new Error("net::ERR_FILE_NOT_FOUND"))), URL_)).toBeNull();
    expect(buildIdOf({ buildId: " x " })).toBe("x");
    expect(buildIdOf(["x"])).toBeNull();
    expect(buildIdOf(null)).toBeNull();
  });

  test("at startup a reload that worked is forgotten, one that kept the old build stays, and an attempt from another build is over", () => {
    const attempt = { from: "old", to: "new" };
    expect(reloadStateAtStartup({ reloadFor: "new", attempt }, "new")).toEqual({ reloadFor: null, attempt: null });
    expect(reloadStateAtStartup({ reloadFor: "new", attempt }, "old")).toEqual({ reloadFor: "new", attempt });
    expect(reloadStateAtStartup({ reloadFor: undefined, attempt: undefined }, "old")).toEqual({ reloadFor: null, attempt: null });
    expect(reloadStateAtStartup({ reloadFor: 7, attempt: { from: "old" } }, "old")).toEqual({ reloadFor: null, attempt: null });
    expect(reloadStateAtStartup({ reloadFor: "new", attempt }, "dev")).toEqual({ reloadFor: null, attempt: null });
  });

  test("the hub naming another build settles the last reload; not knowing it settles nothing", () => {
    expect(reloadForAfterServerBuild("new", "new")).toBe("new");
    expect(reloadForAfterServerBuild("new", "newer")).toBeNull();
    expect(reloadForAfterServerBuild("new", null)).toBe("new");
    expect(reloadForAfterServerBuild(null, "new")).toBeNull();
  });

  test("auto-reload goes to a different on-disk build once per running build, and only when on in a real build", () => {
    const base = { autoReload: true, clientBuildId: "old", diskBuildId: "new", attempt: null };
    expect(autoReloadTarget(base)).toBe("new");
    expect(autoReloadTarget({ ...base, autoReload: false })).toBeNull();
    expect(autoReloadTarget({ ...base, clientBuildId: "dev" })).toBeNull();
    expect(autoReloadTarget({ ...base, diskBuildId: "old" })).toBeNull();
    expect(autoReloadTarget({ ...base, diskBuildId: null })).toBeNull();
    // Already reloaded from "old" for "new" and came back "old": never again for it.
    expect(autoReloadTarget({ ...base, attempt: { from: "old", to: "new" } })).toBeNull();
    // A build newer still is worth one more try; so is the same one from another build.
    expect(autoReloadTarget({ ...base, diskBuildId: "newer", attempt: { from: "old", to: "new" } })).toBe("newer");
    expect(autoReloadTarget({ ...base, attempt: { from: "older", to: "new" } })).toBe("new");
  });

  test("the folder is watched only with auto-reload on in a real build, while an update waits or a panel is open", () => {
    const base = { autoReload: true, clientBuildId: "old", updateAvailable: false, panelCount: 0 };
    expect(shouldWatchDiskBuild(base)).toBe(false);
    expect(shouldWatchDiskBuild({ ...base, panelCount: 1 })).toBe(true);
    expect(shouldWatchDiskBuild({ ...base, updateAvailable: true })).toBe(true);
    expect(shouldWatchDiskBuild({ ...base, updateAvailable: true, autoReload: false })).toBe(false);
    expect(shouldWatchDiskBuild({ ...base, panelCount: 2, clientBuildId: "dev" })).toBe(false);
  });

  test("the panel warns only while the hub still offers the build the last reload was for", () => {
    expect(reloadKeptOldBuild({ staleReloadFor: "new", serverBuildId: "new", updateAvailable: true })).toBe(true);
    expect(reloadKeptOldBuild({ staleReloadFor: "new", serverBuildId: "newer", updateAvailable: true })).toBe(false);
    expect(reloadKeptOldBuild({ staleReloadFor: "new", serverBuildId: "new", updateAvailable: false })).toBe(false);
    expect(reloadKeptOldBuild({ staleReloadFor: null, serverBuildId: "new", updateAvailable: true })).toBe(false);
  });
});

describe("extensionWatchCommands", () => {
  test("poll the cheap build endpoint, pull the zip, and keep his folder quoted and never a root", () => {
    const c = extensionWatchCommands("192.168.0.10", 8558);
    expect(c.buildUrl).toBe("http://192.168.0.10:8558/chrome/extension-build");
    expect(c.zipUrl).toBe("http://192.168.0.10:8558/chrome/extension.zip");
    expect(extensionWatchCommands("fd00::1", 8558).buildUrl).toBe("http://[fd00::1]:8558/chrome/extension-build");
    // A subshell, so no variable nor exit reaches his shell; no `!` for an interactive shell's history to eat; no jq.
    expect(c.macLinux.startsWith("(")).toBe(true);
    expect(c.macLinux.endsWith("done)")).toBe(true);
    expect(c.macLinux).not.toContain("!");
    expect(c.macLinux).not.toContain("jq");
    expect(c.macLinux).toContain(`u='${c.buildUrl}'`);
    expect(c.macLinux).toContain(`z='${c.zipUrl}'`);
    expect(c.macLinux).toContain('t="$HOME"/cuddy-extension;');
    expect(c.macLinux).toContain("sleep 2");
    // build-info.json goes in last, renamed into place.
    const mac = c.macLinux;
    expect(mac.indexOf('cp -R "$s/x/." "$t/"')).toBeLessThan(mac.indexOf('mv -f "$t/.build-info.json.part" "$t/build-info.json"'));
    const win = c.windows;
    expect(win.startsWith("& {")).toBe(true);
    expect(win).toContain("$t='C:\\cuddy-extension'");
    expect(win).toContain("Invoke-RestMethod -Uri $u");
    // Only a folder holding this extension is ever replaced.
    expect(mac).toContain(`grep -Eq '"name"[[:space:]]*:[[:space:]]*"cuddy"' "$t/manifest.json"`);
    expect(win).toContain(".name -ne 'cuddy'");
    expect(win.indexOf("Where-Object Name -ne 'build-info.json' | ForEach-Object { Copy-Item -LiteralPath")).toBeGreaterThan(-1);
    expect(win.indexOf("Where-Object Name -ne 'build-info.json' | ForEach-Object { Copy-Item -LiteralPath")).toBeLessThan(
      win.indexOf("Move-Item -Force -LiteralPath (Join-Path $t '.build-info.json.part') -Destination (Join-Path $t 'build-info.json')"),
    );
    expect(win).toContain("Get-ChildItem -LiteralPath $t -Force");
    expect(win).toContain("Remove-Item -LiteralPath $_.FullName -Recurse -Force");
    expect(win).toContain("Start-Sleep -Seconds 2");

    const custom = extensionWatchCommands("127.0.0.1", 8558, { macLinuxDir: "~/My Ext/it's", windowsDir: "D:\\Tools\\cuddy\\" });
    expect(custom.macLinux).toContain(`t="$HOME"/'My Ext/it'\\''s';`);
    expect(custom.windows).toContain("$t='D:\\Tools\\cuddy'");
    const unsafe = extensionWatchCommands("127.0.0.1", 8558, { macLinuxDir: "/", windowsDir: "C:\\" });
    expect(unsafe.macLinux).toContain('t="$HOME"/cuddy-extension;');
    expect(unsafe.windows).toContain("$t='C:\\cuddy-extension'");
  });
});

// ── The generated watcher, run for real ─────────────────────────────────────

const SHELLS = ["sh", "bash", "zsh"].filter((sh) => Bun.which(sh) !== null);
const SETSID = Bun.which("setsid");
const enc = new TextEncoder();
const short = (id: string) => id.slice(0, 7);

/** An extension build as `extension.zip` carries it; `withInfo: false` is a broken archive. */
function buildZip(buildId: string, withInfo = true): Uint8Array {
  const files: Record<string, string> = {
    "manifest.json": '{"manifest_version":3,"name":"cuddy","version":"0.2.0"}\n',
    "background.js": `// build ${buildId}\n`,
    "icons/icon.png": `png ${buildId}`,
    ...(withInfo ? { "build-info.json": `${JSON.stringify({ buildId, version: "0.2.0", versionName: "0.2.0-beta", extensionId: null }, null, 2)}\n` } : {}),
  };
  return buildZipBuffer(Object.entries(files).map(([name, data]) => ({ name, data: enc.encode(data) })));
}

/** A stand-in hub serving `/chrome/extension-build` as `cuddy serve` does, and the zip, counting both. */
function standInHub() {
  const hub = { build: null as string | null, brokenZip: false, buildPolls: 0, zipPulls: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/chrome/extension-build") {
        hub.buildPolls += 1;
        if (!hub.build) return Response.json({ ok: false, message: "Chrome extension has not been built yet." }, { status: 404 });
        return new Response(JSON.stringify({ ok: true, buildId: hub.build, version: "0.2.0", versionName: "0.2.0-beta", extensionId: null }), {
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      if (path === "/chrome/extension.zip" && hub.build) {
        hub.zipPulls += 1;
        return new Response(Buffer.from(buildZip(hub.build, !hub.brokenZip)), { headers: { "content-type": "application/zip" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { hub, server };
}

/** Run `command` under `shell` in its own process group (its subshell and `sleep` die with it), collecting output. */
function runWatcher(shell: string, command: string, home: string) {
  const proc = Bun.spawn([SETSID!, shell, "-c", command], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = { stdout: "", stderr: "" };
  const drain = async (stream: ReadableStream<Uint8Array>, key: "stdout" | "stderr") => {
    const dec = new TextDecoder();
    for await (const chunk of stream) out[key] += dec.decode(chunk);
  };
  void drain(proc.stdout, "stdout");
  void drain(proc.stderr, "stderr");
  return {
    proc,
    out,
    async stop() {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      await proc.exited;
    },
  };
}

async function until(label: string, check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(25);
  }
}

/** Every file under `dir`, relative and sorted, with its text. */
function tree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) Object.assign(out, tree(full, rel));
    else out[rel] = readFileSync(full, "utf8");
  }
  return out;
}

const builtFolder = (buildId: string) => ({
  "background.js": `// build ${buildId}\n`,
  "build-info.json": `${JSON.stringify({ buildId, version: "0.2.0", versionName: "0.2.0-beta", extensionId: null }, null, 2)}\n`,
  "icons/icon.png": `png ${buildId}`,
  "manifest.json": '{"manifest_version":3,"name":"cuddy","version":"0.2.0"}\n',
});

describe.skipIf(SETSID === null || SHELLS.length === 0)("the macOS/Linux watcher command, run for real", () => {
  test(`under ${SHELLS.join(", ")}: syncs each new build with build-info.json last, skips no-op polls, retries a broken archive, and leaves a folder already current alone`, async () => {
    expect(SHELLS.length).toBeGreaterThan(0);
    await Promise.all(
      SHELLS.map(async (shell) => {
        const { hub, server } = standInHub();
        const home = tmpDir();
        const target = join(home, "cuddy-extension");
        // Last week's build, with a file and an icon the new build no longer has.
        mkdirSync(join(target, "icons"), { recursive: true });
        writeFileSync(join(target, "manifest.json"), '{"manifest_version":3,"name":"cuddy","version":"0.1.0"}\n');
        writeFileSync(join(target, "background.js"), "// build old\n");
        writeFileSync(join(target, "stale.js"), "// removed since\n");
        writeFileSync(join(target, "icons", "old.png"), "old");
        writeFileSync(join(target, "build-info.json"), `${JSON.stringify({ buildId: "0ld0ld0ld0ld" }, null, 2)}\n`);
        const A = "aaaaaaa11111";
        const B = "bbbbbbb22222";
        const C = "ccccccc33333";
        hub.build = A;

        // Every change to the folder's own entries, in order (inotify keeps it).
        const events: string[] = [];
        const watcher = watch(target, (_event, name) => events.push(String(name)));
        const command = extensionWatchCommands("127.0.0.1", server.port!).macLinux;
        let run = runWatcher(shell, command, home);
        try {
          await until(`${shell}: update to A`, () => run.out.stdout.includes(`Updated cuddy extension -> ${short(A)}`));
          expect(run.out.stdout).toContain(`Watching http://127.0.0.1:${server.port}/chrome/extension-build -> ${target} (Ctrl-C to stop)`);
          expect(run.out.stdout).toMatch(new RegExp(`^\\[\\d\\d:\\d\\d:\\d\\d\\] Updated cuddy extension -> ${short(A)}$`, "m"));
          expect([shell, tree(target)]).toEqual([shell, builtFolder(A)]);
          // build-info.json changed once, last: never replaced while any other file was still being copied.
          await Bun.sleep(100);
          const firstInfo = events.indexOf("build-info.json");
          const lastOther = Math.max(...["manifest.json", "background.js", "icons", "stale.js"].map((n) => events.lastIndexOf(n)));
          expect([shell, firstInfo > lastOther, lastOther >= 0]).toEqual([shell, true, true]);
          expect(events.slice(firstInfo).every((n) => n === "build-info.json" || n === ".build-info.json.part")).toBe(true);
          expect(hub.zipPulls).toBe(1);

          // Polls while the build stands still pull nothing.
          const polls = hub.buildPolls;
          await until(`${shell}: two more polls`, () => hub.buildPolls >= polls + 2);
          expect(hub.zipPulls).toBe(1);

          hub.build = B;
          await until(`${shell}: update to B`, () => run.out.stdout.includes(`-> ${short(B)}`));
          expect([shell, tree(target)]).toEqual([shell, builtFolder(B)]);
          expect(hub.zipPulls).toBe(2);

          // An archive without build-info.json changes nothing, and is tried again.
          hub.build = C;
          hub.brokenZip = true;
          await until(`${shell}: the broken archive refused`, () => run.out.stderr.includes(`Update to ${short(C)} failed; retrying`));
          expect([shell, tree(target)]).toEqual([shell, builtFolder(B)]);
          hub.brokenZip = false;
          await until(`${shell}: update to C`, () => run.out.stdout.includes(`-> ${short(C)}`));
          expect([shell, tree(target)]).toEqual([shell, builtFolder(C)]);
          await run.stop();

          // Started again on a folder already on the hub's build: it watches, and pulls nothing.
          const pulls = hub.zipPulls;
          const pollsAtStart = hub.buildPolls;
          run = runWatcher(shell, command, home);
          await until(`${shell}: two polls from the restart`, () => hub.buildPolls >= pollsAtStart + 2);
          expect(hub.zipPulls).toBe(pulls);
          expect(run.out.stdout).not.toContain("Updated");
          expect(run.out.stderr).toBe("");
          // No scratch folder left behind by any update.
          expect(readdirSync(target).filter((n) => n.startsWith("."))).toEqual([]);
        } finally {
          watcher.close();
          await run.stop();
          server.stop(true);
        }
      }),
    );
  }, 90_000);

  test("refuses a folder that is neither empty nor a cuddy extension (including unrelated manifest.json or .git repos), quotes apostrophe hosts, and stages one-shot updates safely", async () => {
    const { hub, server } = standInHub();
    hub.build = "aaaaaaa11111";
    try {
      for (const shell of SHELLS) {
        // 1. Plain non-empty folder refused.
        const home = tmpDir();
        const target = join(home, "cuddy-extension");
        mkdirSync(target);
        writeFileSync(join(target, "notes.txt"), "mine");
        const run = runWatcher(shell, extensionWatchCommands("127.0.0.1", server.port!).macLinux, home);
        expect([shell, await run.proc.exited]).toEqual([shell, 1]);
        await Bun.sleep(20);
        expect(run.out.stderr).toContain(`Not a cuddy extension folder, left alone: ${target}`);
        expect(tree(target)).toEqual({ "notes.txt": "mine" });

        // 2. Unrelated project containing manifest.json + .git refused without deleting anything.
        const projHome = tmpDir();
        const projTarget = join(projHome, "cuddy-extension");
        mkdirSync(join(projTarget, ".git"), { recursive: true });
        writeFileSync(join(projTarget, "manifest.json"), "{}\n");
        writeFileSync(join(projTarget, "notes.txt"), "keep");
        writeFileSync(join(projTarget, ".git", "config"), "[core]\n");
        const projRun = runWatcher(shell, extensionWatchCommands("127.0.0.1", server.port!).macLinux, projHome);
        expect([shell, await projRun.proc.exited]).toEqual([shell, 1]);
        await Bun.sleep(20);
        expect(projRun.out.stderr).toContain(`Not a cuddy extension folder, left alone: ${projTarget}`);
        expect(tree(projTarget)).toEqual({ ".git/config": "[core]\n", "manifest.json": "{}\n", "notes.txt": "keep" });

        // 3. Crafted apostrophe host cannot execute shell commands.
        const injHome = tmpDir();
        const injTarget = join(injHome, "cuddy-extension");
        mkdirSync(injTarget);
        writeFileSync(join(injTarget, "stop.txt"), "stop-guard");
        const marker = join(injHome, "pwned");
        const injCmd = extensionWatchCommands(`x';touch ${marker};'.localhost`, server.port!).macLinux;
        const injRun = runWatcher(shell, injCmd, injHome);
        expect([shell, await injRun.proc.exited]).toEqual([shell, 1]);
        expect(existsSync(marker)).toBe(false);

        // 4. One-shot command publishes build-info.json last and cleans up scratch temp files.
        const oneHome = tmpDir();
        const oneTarget = join(oneHome, "cuddy-extension");
        mkdirSync(oneTarget);
        const events: string[] = [];
        const w = watch(oneTarget, (_ev, name) => events.push(String(name)));
        try {
          const oneRun = runWatcher(shell, extensionUpdateCommands("127.0.0.1", server.port!).macLinux, oneHome);
          expect([shell, await oneRun.proc.exited]).toEqual([shell, 0]);
          await Bun.sleep(50);
          expect(tree(oneTarget)).toEqual(builtFolder("aaaaaaa11111"));
          const firstInfo = events.indexOf("build-info.json");
          const lastOther = Math.max(...["manifest.json", "background.js", "icons"].map((n) => events.lastIndexOf(n)));
          expect([shell, firstInfo > lastOther, lastOther >= 0]).toEqual([shell, true, true]);
        } finally {
          w.close();
        }
      }
      expect(hub.buildPolls).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 45_000);
});

// ── background.ts under a fake chrome ───────────────────────────────────────

interface Harness {
  /** `__CUDDY_EXT_BUILD_ID__`, or null for an unbundled ("dev") run. */
  client: string | null;
  /** What `chrome.storage.local` holds as the worker starts, beside the hub settings. */
  local?: Record<string, unknown>;
  /** The buildId the extension's own build-info.json names (null: missing). */
  disk: string | null;
  /** The scenario, with ws, welcome, openPanel, state, pick, sleep, setDisk, reloads, diskReads, localStore and out in scope. */
  body: string;
}

/** Runs background.ts in a fresh Bun process, as one service worker's life, and returns its `out`. */
async function runBackground(h: Harness): Promise<Record<string, any>> {
  const script = `
    const listeners = { onConnect: [], onMessage: [] };
    const noop = { addListener: () => {} };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sockets = [];
    ${h.client === null ? "" : `globalThis.__CUDDY_EXT_BUILD_ID__ = ${JSON.stringify(h.client)};`}
    globalThis.__CUDDY_EXT_VERSION__ = "0.2.0-beta";
    globalThis.WebSocket = class {
      static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
      readyState = 0; sent = []; handlers = {};
      constructor(url) { this.url = url; sockets.push(this); }
      addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
      emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
      serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
      send(data) { this.sent.push(JSON.parse(data)); }
      close() { this.readyState = 3; }
    };
    const EXT = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";
    let disk = ${JSON.stringify(h.disk)};
    const setDisk = (id) => { disk = id; };
    const diskReads = [];
    globalThis.fetch = async (url, init) => {
      if (String(url) !== EXT + "build-info.json") throw new Error("unexpected fetch " + url);
      diskReads.push(init?.cache ?? null);
      return disk === null ? new Response("missing", { status: 404 }) : Response.json({ buildId: disk, version: "0.2.0" });
    };
    const localStore = { cuddy_settings: { host: "127.0.0.1", port: 8558, token: "tok" }, ...${JSON.stringify(h.local ?? {})} };
    const reloads = [];
    globalThis.chrome = {
      runtime: {
        id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
        getURL: (path) => EXT + path,
        // What storage held the moment Chrome was asked to reload.
        reload: () => { reloads.push(JSON.parse(JSON.stringify(localStore))); },
        onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      },
      permissions: { contains: async () => false, request: async () => false, onAdded: noop, onRemoved: noop },
      sidePanel: { setPanelBehavior: async () => {}, setOptions: async () => {}, open: async () => {} },
      action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {}, onClicked: noop },
      contextMenus: { onClicked: noop },
      alarms: { create: () => {}, onAlarm: noop },
      commands: { onCommand: noop },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
      scripting: { executeScript: async () => [{}], getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, updateContentScripts: async () => {} },
      tabs: { query: async () => [], get: async () => undefined, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
      storage: {
        local: { get: async () => JSON.parse(JSON.stringify(localStore)), set: async (items) => { await sleep(5); Object.assign(localStore, items); } },
        session: { get: async () => ({}), set: async () => {} },
      },
    };
    await import(${JSON.stringify(BG_PATH)});
    await sleep(25);
    const ws = sockets.at(-1);
    ws.readyState = 1;
    ws.emit("open");
    const welcome = (buildId) => ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", extensionBuildId: buildId, extensionVersion: buildId ? "0.2.0-beta" : null, sessions: [], threads: [], bindings: [], tasks: [], workspaces: [] });
    const panelMsgs = [];
    const openPanel = () => {
      const port = { name: "cuddy-sidepanel", sender: { url: EXT + "sidepanel.html" }, postMessage: (m) => panelMsgs.push(m), onMessage: { addListener: (fn) => (port.send = fn) }, onDisconnect: { addListener: (fn) => (port.disconnect = fn) } };
      listeners.onConnect[0](port);
      port.send({ type: "STATE_GET" });
      return port;
    };
    const state = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1)?.state ?? null;
    const pick = (s = state()) => s && { serverBuildId: s.serverBuildId, updateAvailable: s.updateAvailable, autoReloadOnUpdate: s.autoReloadOnUpdate, staleReloadFor: s.staleReloadFor };
    const out = {};
    ${h.body}
    console.log(JSON.stringify(out));
    process.exit(0);
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`background harness failed (${code}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

const OLD = "0ld0ld0ld0ld";
const NEW = "4e74e74e74e7";
const NEWER = "4e74e7newer0";
const NEWEST = "4e74e7newest";

describe("background.ts: live builds, the folder watcher, and Reload", () => {
  test("a pushed rebuild shows as an update at once; the folder landing it reloads once, the build it was for stored first; a reload that kept the old build never loops and says so; one that worked is forgotten", async () => {
    // One worker's life on the old build: the hub rebuilds, then the watcher finishes copying.
    const first = await runBackground({
      client: OLD,
      disk: OLD,
      body: `
        welcome(${JSON.stringify(OLD)});
        await sleep(20);
        openPanel();
        await sleep(40);
        out.current = pick();
        out.readsWhileCurrent = diskReads.length;
        ws.serve({ type: "extension.build", extensionBuildId: ${JSON.stringify(NEW)}, extensionVersion: "0.2.0-beta" });
        await sleep(40);
        out.pushed = pick();
        out.reloadsBeforeCopy = reloads.length;
        setDisk(${JSON.stringify(NEW)});
        await sleep(1_700);
        out.reloads = reloads;
        out.cacheModes = [...new Set(diskReads)];
      `,
    });
    expect(first.current).toEqual({ serverBuildId: OLD, updateAvailable: false, autoReloadOnUpdate: true, staleReloadFor: null });
    // An open panel watches the folder even with nothing to update to.
    expect(first.readsWhileCurrent).toBeGreaterThanOrEqual(1);
    expect(first.pushed).toEqual({ serverBuildId: NEW, updateAvailable: true, autoReloadOnUpdate: true, staleReloadFor: null });
    expect(first.reloadsBeforeCopy).toBe(0);
    expect(first.cacheModes).toEqual(["no-store"]);
    expect(first.reloads).toHaveLength(1);
    const atReload = first.reloads[0] as Record<string, unknown>;
    expect(atReload.cuddy_reload_for).toBe(NEW);
    expect(atReload.cuddy_auto_reload_attempt).toEqual({ from: OLD, to: NEW });

    // Chrome came back with the old code though the folder says NEW (a half-copied or hand-edited folder).
    const { cuddy_settings: _, ...afterReload } = atReload;
    const [kept, worked] = await Promise.all([
      runBackground({
        client: OLD,
        local: afterReload,
        disk: NEW,
        body: `
          openPanel();
          await sleep(40);
          out.beforeWelcome = pick();
          welcome(${JSON.stringify(NEW)});
          await sleep(40);
          out.afterWelcome = pick();
          await sleep(3_400);
          out.loop = { reloads: reloads.length, reads: diskReads.length };
          // The hub moves on: the warning goes, the loop guard stays.
          ws.serve({ type: "extension.build", extensionBuildId: ${JSON.stringify(NEWEST)}, extensionVersion: "0.2.0-beta" });
          await sleep(1_700);
          out.movedOn = { state: pick(), stored: localStore.cuddy_reload_for, reloads: reloads.length };
          // A newer build in the folder is a new target, tried once.
          setDisk(${JSON.stringify(NEWER)});
          await sleep(1_700);
          out.newer = reloads.map((s) => ({ reloadFor: s.cuddy_reload_for, attempt: s.cuddy_auto_reload_attempt }));
        `,
      }),
      // The reload worked: the new build starts with the records the old one left.
      runBackground({
        client: NEW,
        local: afterReload,
        disk: NEW,
        body: `
          await sleep(30);
          out.stored = { reloadFor: localStore.cuddy_reload_for, attempt: localStore.cuddy_auto_reload_attempt };
          welcome(${JSON.stringify(NEW)});
          const port = openPanel();
          await sleep(40);
          out.state = pick();
          out.readsWithPanel = diskReads.length;
          // Panel closed, nothing to update to: the folder is no longer read.
          port.disconnect();
          await sleep(20);
          const before = diskReads.length;
          await sleep(3_200);
          out.readsAfterClose = diskReads.length - before;
          out.reloads = reloads.length;
        `,
      }),
    ]);

    expect(kept.beforeWelcome).toEqual({ serverBuildId: null, updateAvailable: false, autoReloadOnUpdate: true, staleReloadFor: NEW });
    // The hub still offers NEW and NEW isn't running: the panel warns (reloadKeptOldBuild).
    expect(kept.afterWelcome).toEqual({ serverBuildId: NEW, updateAvailable: true, autoReloadOnUpdate: true, staleReloadFor: NEW });
    expect(reloadKeptOldBuild(kept.afterWelcome)).toBe(true);
    expect(kept.loop.reloads).toBe(0);
    expect(kept.loop.reads).toBeGreaterThanOrEqual(3);
    expect(kept.movedOn).toEqual({ state: { serverBuildId: NEWEST, updateAvailable: true, autoReloadOnUpdate: true, staleReloadFor: null }, stored: null, reloads: 0 });
    expect(kept.newer).toEqual([{ reloadFor: NEWER, attempt: { from: OLD, to: NEWER } }]);

    expect(worked.stored).toEqual({ reloadFor: null, attempt: null });
    expect(worked.state).toEqual({ serverBuildId: NEW, updateAvailable: false, autoReloadOnUpdate: true, staleReloadFor: null });
    expect(worked.readsWithPanel).toBeGreaterThanOrEqual(1);
    expect(worked.readsAfterClose).toBe(0);
    expect(worked.reloads).toBe(0);
  }, 30_000);

  test("auto-reload off: stored, the folder unread, and his Reload still reloads, noting the build it is for", async () => {
    const [off, dev] = await Promise.all([
      runBackground({
        client: OLD,
        disk: OLD,
        body: `
          welcome(${JSON.stringify(NEW)});
          const port = openPanel();
          await sleep(40);
          port.send({ type: "AUTO_RELOAD_SET", enabled: false });
          await sleep(40);
          out.toggled = { state: pick(), stored: localStore.cuddy_auto_reload_update };
          const before = diskReads.length;
          setDisk(${JSON.stringify(NEW)});
          await sleep(1_700);
          out.whileOff = { reads: diskReads.length - before, reloads: reloads.length };
          port.send({ type: "EXTENSION_RELOAD" });
          await sleep(40);
          out.manual = reloads;
        `,
      }),
      // An unbundled build has no build to update: never reads the folder, never reloads itself.
      runBackground({
        client: null,
        disk: NEW,
        body: `
          welcome(${JSON.stringify(NEW)});
          openPanel();
          await sleep(1_700);
          out.state = pick();
          out.reads = diskReads.length;
          out.reloads = reloads.length;
        `,
      }),
    ]);
    expect(off.toggled).toEqual({ state: { serverBuildId: NEW, updateAvailable: true, autoReloadOnUpdate: false, staleReloadFor: null }, stored: false });
    expect(off.whileOff).toEqual({ reads: 0, reloads: 0 });
    expect(off.manual).toHaveLength(1);
    expect(off.manual[0].cuddy_reload_for).toBe(NEW);
    expect(off.manual[0].cuddy_auto_reload_attempt).toBeUndefined();

    expect(dev).toEqual({ state: { serverBuildId: NEW, updateAvailable: false, autoReloadOnUpdate: true, staleReloadFor: null }, reads: 0, reloads: 0 });
  }, 30_000);

  test("auto-reload aborts cleanly if persisting the loop guard fails, preventing an infinite reload loop", async () => {
    const res = await runBackground({
      client: OLD,
      disk: NEW,
      body: `
        const origSet = chrome.storage.local.set;
        chrome.storage.local.set = async (items) => {
          if ("cuddy_auto_reload_attempt" in items) throw new Error("QUOTA_BYTES exceeded");
          return origSet(items);
        };
        welcome(${JSON.stringify(NEW)});
        openPanel();
        await sleep(120);
        out.reloads = reloads.length;
        out.state = pick();
      `,
    });
    expect(res.reloads).toBe(0);
    expect(res.state.staleReloadFor).toBeNull();
  }, 15_000);
});
