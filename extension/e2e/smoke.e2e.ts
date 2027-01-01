/**
 * End to end in real headless Chromium: the built extension (extension/dist,
 * loaded unpacked under its pinned ID) against a real in-process `cuddy
 * serve` (startServer + webContext, the Chrome bridge, cuddy.db in a scratch
 * home), a fixture app page on a workspace's port, with a drawer, a modal
 * and buttons, and a docs page on a host cuddy takes for a public site.
 *
 * Real: the hub, its guard, origin pin and token, the ledger (tickets,
 * tasks, annotations, the loop), the extension's background worker, Side
 * Panel and content script, Chromium's layout, hit testing and input.
 * Stand-ins: `hc` (tests/standins: one agent terminal in the workspace that
 * records what is typed into it), so nothing reaches a real session.
 *
 * Run with `bun run test:e2e` (never picked up by plain `bun test`: no
 * `.test.` in its name). Skips without Playwright's Chromium, except under
 * CI. `CUDDY_E2E_SCREENSHOTS=<dir>` saves PNGs of the Side Panel there, light
 * and dark; unset, nothing is written outside the scratch directories.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { chromium, type BrowserContext, type CDPSession, type Page, type Worker } from "playwright-core";
import { startServer } from "../../src/commands/ui";
import { hcTerminal } from "../../src/core/agents/terminal-hc";
import { createAnnotations, createTaskForAnnotation, getAnnotation } from "../../src/core/annotations";
import { feedbackRootDir } from "../../src/core/chrome-feedback";
import { ensureChromeToken } from "../../src/core/chrome-token";
import { getDb, setDbPath } from "../../src/core/db";
import { filedByOrchestrator } from "../../src/core/filed-by";
import { appendEvent } from "../../src/core/ledger/events";
import { createRun, endRun, liveRunInTerminal } from "../../src/core/ledger/runs";
import { changeLoop, readLoop } from "../../src/core/loop";
import { resetLogPath, setLogPath } from "../../src/core/logger";
import { stopOrchestrator } from "../../src/core/orchestrator";
import { registerProject, registerWorkspace } from "../../src/core/registry";
import { addTaskMessage, blockTask, createTask, getTask, listTasks, startTask, type Task } from "../../src/core/tasks";
import { recordToolCall, telemetrySettings } from "../../src/core/telemetry";
import { createTicket, getTicketById, getTicketBySlug, type Ticket } from "../../src/core/tickets";
import { loadUserConfig, resetUserConfigPath, saveUserConfig, setUserConfigPath } from "../../src/core/user-config";
import { getWorkspaceByTicketId } from "../../src/core/workspaces";
import { webContext, type WebContext } from "../../src/web/context";
import { regionsNow } from "../../src/web/routes";
import { makeStandins, STANDIN_BIN, type Standins } from "../../tests/standins";

const ROOT = resolve(import.meta.dir, "..", "..");
const DIST = resolve(ROOT, "extension", "dist");
/** Chromium resolves it to loopback; to the extension and the hub it is any public site. */
const PUBLIC_HOST = "docs.example.test";
const SHOTS = process.env.CUDDY_E2E_SCREENSHOTS?.trim() || null;
const HARNESS_SHOTS = process.env.CUDDY_HARNESS_SHOTS?.trim() || null;
const ORCHESTRATION_SHOTS = process.env.CUDDY_ORCHESTRATION_SHOTS?.trim() || null;
const LOOP_DAG_SHOTS = process.env.CUDDY_LOOP_DAG_SHOTS?.trim() || null;
const SIDEPANEL_DAG_SHOTS = process.env.CUDDY_SIDEPANEL_DAG_SHOTS?.trim() || null;
const SETTINGS_SHOTS = process.env.SETTINGS_SHOTS?.trim() || null;
const HARNESS_CONFIG_SHOTS = process.env.HARNESS_CONFIG_SHOTS?.trim() || null;
const PANEL_SHOTS = process.env.PANEL_SHOTS?.trim() || null;
const TASKS_CLEANUP_SHOTS = process.env.TASKS_CLEANUP_SHOTS?.trim() || null;

const executable = chromium.executablePath();
const haveChromium = existsSync(executable);
if (!haveChromium && process.env.CI) throw new Error(`Playwright's Chromium is not installed at ${executable}.`);

/**
 * The workspace's app: a header, a list, a drawer that opens and closes, a
 * modal over the page, a rail that clips only sideways, and a tip that fades.
 */
const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>Weekly planner</title><style>
  body { margin: 0; font: 15px/1.4 system-ui, sans-serif; color: #111; background: #fafafa; }
  header { padding: 18px 24px; border-bottom: 1px solid #ddd; display: flex; gap: 12px; align-items: center; }
  main { padding: 24px; display: grid; grid-template-columns: repeat(3, 160px); gap: 12px; }
  .day { padding: 14px; border: 1px solid #bbb; background: #fff; }
  .extras { padding: 0 24px 24px; display: flex; gap: 24px; align-items: flex-start; }
  #rail { width: 220px; height: 28px; overflow-x: clip; overflow-y: visible; border: 1px dashed #bbb; }
  #below-rail { position: relative; top: 36px; }
  .tip { margin: 0; padding: 10px 14px; background: #fff7d6; border: 1px solid #e2c766; transition: opacity 400ms ease-out; }
  .tip.gone { opacity: 0; }
  #drawer { position: fixed; top: 0; right: 0; width: 300px; height: 100%; background: #eef2f6; border-left: 1px solid #99a; padding: 20px; box-sizing: border-box; }
  #drawer[data-state="closed"] { display: none; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.4); display: grid; place-items: center; }
  .modal-backdrop[hidden] { display: none; }
  .modal { background: #fff; padding: 24px; width: 280px; }
</style></head><body>
  <header><h1>Weekly planner</h1><button id="open-drawer">Settings</button><button id="open-modal">Share</button></header>
  <main><div class="day" data-testid="mon">Monday</div><div class="day" data-testid="tue">Tuesday</div><div class="day" data-testid="wed">Wednesday</div></main>
  <section class="extras">
    <div id="rail"><button id="below-rail">Below the rail</button></div>
    <p class="tip" id="tip">Tip: drag a day to move it.</p>
  </section>
  <aside id="drawer" data-state="open" aria-label="Settings drawer">
    <h2>Settings</h2>
    <button class="save" data-testid="drawer-save">Save settings</button>
    <p><button id="close-drawer">Close</button></p>
  </aside>
  <div class="modal-backdrop" hidden><div class="modal"><p>Share this week</p><button id="close-modal">Done</button></div></div>
  <script>
    const drawer = document.getElementById("drawer");
    document.getElementById("open-drawer").onclick = () => (drawer.dataset.state = "open");
    document.getElementById("close-drawer").onclick = () => (drawer.dataset.state = "closed");
    const backdrop = document.querySelector(".modal-backdrop");
    document.getElementById("open-modal").onclick = () => (backdrop.hidden = false);
    document.getElementById("close-modal").onclick = () => (backdrop.hidden = true);
  </script>
</body></html>`;

/** chrome.windows.create, which the extension never calls (so its own typings, chrome.d.ts, leave out). */
type WindowsApi = { create(opts: { url: string; type: "normal"; width: number; height: number; focused?: boolean }): Promise<unknown> };

/** The TCP port a server listens on (Bun's type allows none, for a unix socket). */
function portOf(server: { port?: number }): number {
  if (server.port === undefined) throw new Error("the server has no TCP port");
  return server.port;
}

/** Polls `check` until it returns something truthy, or fails naming what it waited for. */
async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value as NonNullable<T>;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await Bun.sleep(100);
  }
}

/** Every pin the page's overlay draws, read through its closed shadow root (CDP pierces it). */
async function overlayBadges(cdp: CDPSession): Promise<Record<string, string>[]> {
  type DomNode = { nodeName: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[] };
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: DomNode };
  const found: Record<string, string>[] = [];
  const walk = (n: DomNode) => {
    const attrs: Record<string, string> = {};
    for (let i = 0; i + 1 < (n.attributes?.length ?? 0); i += 2) attrs[n.attributes![i]!] = n.attributes![i + 1]!;
    if (n.nodeName === "BUTTON" && (attrs.class ?? "").split(/\s+/).includes("thread-badge")) found.push(attrs);
    for (const c of [...(n.shadowRoots ?? []), ...(n.children ?? [])]) walk(c);
  };
  walk(root);
  return found;
}

/** The overlay's pin layer's classes (picker-active while annotating). */
async function pinLayerClasses(cdp: CDPSession): Promise<string[]> {
  type DomNode = { nodeName: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[]; shadowRootType?: string };
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: DomNode };
  const layers: string[] = [];
  const walk = (n: DomNode, inShadow: boolean) => {
    const cls = n.attributes?.[(n.attributes?.indexOf("class") ?? -2) + 1] ?? "";
    if (inShadow && n.nodeName === "DIV" && cls.split(/\s+/).includes("layer")) layers.push(cls);
    for (const s of n.shadowRoots ?? []) walk(s, true);
    for (const c of n.children ?? []) walk(c, inShadow);
  };
  walk(root, false);
  return layers;
}

describe.skipIf(!haveChromium)("cuddy extension in headless Chromium", () => {
  let scratch: string;
  let extDir: string;
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let hub: ReturnType<typeof startServer>;
  let app: ReturnType<typeof Bun.serve>;
  let elsewhere: ReturnType<typeof Bun.serve>;
  let token: string;
  let ticket: Ticket;
  let wsRunId = 0;
  let wsRunKey = "";
  let context: BrowserContext;
  let worker: Worker;
  let page: Page;
  let panel: Page;
  let cdp: CDPSession;
  let pageTabId: number;
  const tasks: Record<"note" | "blocked", Task> = {} as never;
  let triageIds: string[] = [];
  let pinTaskId = "";
  let doctorCalls = 0;

  const sends = () => standins.calls("hc").filter((c) => typeof c.sent === "string") as unknown as { sent: string; to: string }[];
  const shot = async (name: string, scheme: "light" | "dark") => {
    if (!SHOTS) return;
    await panel.emulateMedia({ colorScheme: scheme });
    await panel.bringToFront();
    await panel.screenshot({ path: join(SHOTS, `${name}-${scheme}.png`), fullPage: false });
  };
  const harnessShot = async (filename: string, width = 400) => {
    if (!HARNESS_SHOTS) return;
    const prev = panel.viewportSize() ?? { width: 460, height: 960 };
    await panel.emulateMedia({ colorScheme: "light" });
    await panel.setViewportSize({ width, height: 760 });
    await panel.bringToFront();
    await Bun.sleep(80);
    await panel.screenshot({ path: join(HARNESS_SHOTS, filename), fullPage: false });
    await panel.setViewportSize(prev);
  };
  const harnessConfigShot = async (filename: string, width = 400) => {
    if (!HARNESS_CONFIG_SHOTS) return;
    const prev = panel.viewportSize() ?? { width: 460, height: 960 };
    await panel.emulateMedia({ colorScheme: "light" });
    await panel.setViewportSize({ width, height: 760 });
    await panel.bringToFront();
    await Bun.sleep(80);
    await panel.screenshot({ path: join(HARNESS_CONFIG_SHOTS, filename), fullPage: false });
    await panel.setViewportSize(prev);
  };
  const tasksCleanupShot = async (filename: string, width = 400) => {
    if (!TASKS_CLEANUP_SHOTS) return;
    const prev = panel.viewportSize() ?? { width: 460, height: 960 };
    await panel.emulateMedia({ colorScheme: "light" });
    await panel.setViewportSize({ width, height: 760 });
    await panel.bringToFront();
    await Bun.sleep(80);
    await panel.screenshot({ path: join(TASKS_CLEANUP_SHOTS, filename), fullPage: false });
    await panel.setViewportSize(prev);
  };
  const toast = () => panel.textContent("[data-toast]");
  /**
   * A press on the panel that leaves window focus where it is. A real side
   * panel shares its tab's window, and the background annotates the focused
   * window's active tab; this panel is a window of its own, and a pointer
   * click there would focus it (headless Chromium ignores windows.update's
   * focus), so while the app must keep focus the press is dispatched in place.
   */
  const pressInPanel = (selector: string) => panel.$eval(selector, (el) => (el as HTMLElement).click());
  const setPicker = async (on: boolean) => {
    await pressInPanel("[data-picker-btn]");
    await until(`the picker to turn ${on ? "on" : "off"}`, async () => (await panel.getAttribute("[data-picker-btn]", "data-active")) === String(on)).catch(async (err) => {
      throw new Error(`${(err as Error).message} (the panel says: ${await toast()})`);
    });
  };
  /** The app opened in a window of its own, the last focused (as a tab beside its real side panel is), and the panel on it. */
  const openAppWindow = async (url: string) => {
    const opened = context.waitForEvent("page");
    await worker.evaluate((u) => (chrome.windows as unknown as WindowsApi).create({ url: u, type: "normal", width: 1180, height: 760 }), url);
    page = await opened;
    await page.waitForLoadState();
    await page.setViewportSize({ width: 1180, height: 760 });
    cdp = await context.newCDPSession(page);
    pageTabId = await until("the app's new tab", () => worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id ?? null));
    await panel.goto(panel.url().replace(/tabId=\d+/, `tabId=${pageTabId}`));
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await pressInPanel('[data-workspace-tab="threads"]');
  };

  /** Chromium on the scratch profile with the extension loaded, and its worker once started. */
  const launchBrowser = async (): Promise<{ context: BrowserContext; worker: Worker }> => {
    const launched = await chromium.launchPersistentContext(join(scratch, "profile"), {
      channel: "chromium",
      headless: true,
      viewport: { width: 1180, height: 760 },
      // A public-looking host for the docs page: neither loopback, the LAN nor a preview domain to cuddy.
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, `--host-resolver-rules=MAP ${PUBLIC_HOST} 127.0.0.1`],
    });
    return { context: launched, worker: launched.serviceWorkers()[0] ?? (await launched.waitForEvent("serviceworker")) };
  };

  beforeAll(async () => {
    // A fresh build of the sources under test, loaded from a copy whose manifest grants `<all_urls>` up front: it
    // stands in for Settings → Enable screenshots, whose permission prompt headless Chromium never shows (the
    // request would wait forever). Its key, and so its ID and the hub's origin pin, are the build's own.
    const built = Bun.spawnSync([process.execPath, resolve(ROOT, "extension", "build.ts")], { cwd: ROOT });
    if (built.exitCode !== 0) throw new Error(`extension build failed: ${built.stderr.toString()}`);
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    if (HARNESS_SHOTS) mkdirSync(HARNESS_SHOTS, { recursive: true });
    if (ORCHESTRATION_SHOTS) mkdirSync(ORCHESTRATION_SHOTS, { recursive: true });
    if (LOOP_DAG_SHOTS) mkdirSync(LOOP_DAG_SHOTS, { recursive: true });
    if (SIDEPANEL_DAG_SHOTS) mkdirSync(SIDEPANEL_DAG_SHOTS, { recursive: true });
    if (SETTINGS_SHOTS) mkdirSync(SETTINGS_SHOTS, { recursive: true });
    if (HARNESS_CONFIG_SHOTS) mkdirSync(HARNESS_CONFIG_SHOTS, { recursive: true });
    if (TASKS_CLEANUP_SHOTS) mkdirSync(TASKS_CLEANUP_SHOTS, { recursive: true });

    scratch = mkdtempSync(join(tmpdir(), "cuddy-e2e-"));
    extDir = join(scratch, "extension");
    cpSync(DIST, extDir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8")) as { host_permissions: string[]; optional_host_permissions?: string[] };
    manifest.host_permissions = [...manifest.host_permissions, "<all_urls>"];
    manifest.optional_host_permissions = (manifest.optional_host_permissions ?? []).filter((o) => o !== "<all_urls>");
    writeFileSync(join(extDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = join(scratch, "home");
    setDbPath(join(scratch, "home", ".cuddy", "cuddy.db"));
    setUserConfigPath(join(scratch, "home", ".cuddy", "config.yaml"));
    setLogPath(join(scratch, "home", ".cuddy", "logs"));
    token = ensureChromeToken();

    app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(FIXTURE, { headers: { "content-type": "text/html; charset=utf-8" } }) });
    elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<!doctype html><title>Docs</title><h1>API docs</h1>", { headers: { "content-type": "text/html" } }) });

    const repo = join(scratch, "repo");
    const wsDir = join(scratch, "ws");
    mkdirSync(repo, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(repo, "cuddy.yaml"),
      `project:\n  name: app\n  workspaces_dir: ${join(scratch, "workspaces")}\n  base_branch: main\n  max_workspaces: 10\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n    addressable: true\n`,
    );
    registerProject("app", repo);
    ticket = createTicket({ project: "app", title: "Weekly planner polish", status: "in_progress" });
    const ws0 = registerWorkspace("app", repo, { dir: wsDir, branch: "feat-planner", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id, slug: "feat-planner", ports: { web: portOf(app) } });
    const wsRun = createRun({
      ticket_id: ticket.id,
      workspace_uid: ws0.uid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t4",
      launch_id: "launch-ws-e2e-main",
      trust: "auto",
      started_by: "you",
    });
    wsRunId = wsRun.id;
    wsRunKey = `run:${wsRun.id}`;
    changeLoop(ticket.slug, "agent", [{ type: "complete", id: "read" }, { type: "complete", id: "plan" }, { type: "enter", id: "build" }]);
    tasks.note = startTask(createTask({ ticketSlug: ticket.slug, title: "Wire the week view", source: "agent" }).id);
    addTaskMessage(tasks.note.id, { author: "agent", body: "Rendering the 7-day grid with the new tokens" });
    tasks.blocked = createTask({ ticketSlug: ticket.slug, title: "Pick the calendar API", source: "agent" });
    addTaskMessage(tasks.blocked.id, { author: "agent", body: "v1 is deprecated in March; v2 needs a new scope. Which one?" });
    tasks.blocked = blockTask(tasks.blocked.id, "Which calendar API version should the planner call?");
    const pageUrl = `http://127.0.0.1:${app.port}/`;
    triageIds = createAnnotations(
      ["Header wraps on narrow screens", "Monday's border is off by a pixel", "Old copy, ignore"].map((comment) => ({
        ticketSlug: ticket.slug,
        comment,
        pageUrl,
        pageKey: pageUrl,
        selector: "h1",
        sessionId: wsRunKey,
      })),
    ).map((a) => a.id);

    standins = makeStandins({
      hc: {
        run: {
          claude: { status: { state: "working", app: "claude-code", msg: "Working on task" } },
          agy: { status: { state: "idle", app: "antigravity" } },
        },
        terminals: [
          {
            address: "t4",
            argv: ["env", "--", "claude"],
            cwd: wsDir,
            status: { state: "working", app: "claude-code", msg: "Running bun test" },
            status_ms: Date.now() - 95_000,
            turn: 3,
          },
          {
            address: "t5",
            argv: ["env", "--", "agy"],
            cwd: scratch,
            status: { state: "blocked", kind: "question", app: "antigravity", msg: "Should I ship the styles?" },
            status_ms: Date.now() - 12_000,
            turn: 2,
          },
        ],
        screens: { t4: "> working\n", t5: "Updated the styles. Should I ship them?\n❯ \n" },
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    // tmux as the hub reports it: none of Herdr Core's capabilities, so the backend switch's chips can be read honestly.
    const tmux = {
      ...hc,
      id: "tmux" as const,
      label: "tmux",
      can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },
      attach: undefined,
    };
    const runDoctor = async () => {
      doctorCalls++;
      return [
        { name: "git", state: "passed" as const, detail: "git 2.47.0 installed and working" },
        { name: "sqlite", state: "passed" as const, detail: "cuddy.db schema up to date (WAL mode)" },
        {
          name: "herdr-remote",
          state: "unknown" as const,
          detail: "Remote host status could not be checked offline",
          fix: "Check remote machines when online:\ncuddy machine list",
        },
        {
          name: "caddy",
          state: "failed" as const,
          detail: "Caddy reverse proxy is not running\nWorkspace *.dev.localhost routes are unreachable",
          fix: "Start the Caddy daemon so workspace URLs resolve:\ncuddy daemon start",
        },
      ];
    };
    web = webContext({ backends: { hc, tmux }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow, runDoctor });
    hub = startServer(0, "127.0.0.1", () => web);

    ({ context, worker } = await launchBrowser());
    if (process.env.CUDDY_E2E_DEBUG) {
      worker.on("console", (m) => console.error(`[worker] ${m.text()}`));
      context.on("page", (p) => p.on("console", (m) => console.error(`[${p.url().slice(0, 48)}] ${m.text()}`)));
    }
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto(pageUrl);
    cdp = await context.newCDPSession(page);
    pageTabId = await until("the app's tab", () =>
      worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id ?? null, pageUrl),
    );
    // The panel, for the app's tab, in a window of its own beside it (both painting).
    const opened = context.waitForEvent("page");
    await worker.evaluate(
      (tabId) => (chrome.windows as unknown as WindowsApi).create({ url: chrome.runtime.getURL(`sidepanel.html?tabId=${tabId}`), type: "normal", width: 460, height: 960, focused: false }),
      pageTabId,
    );
    panel = await opened;
    await panel.setViewportSize({ width: 460, height: 960 });
    await panel.waitForLoadState();
  }, 120_000);

  afterAll(async () => {
    await context?.close().catch(() => {});
    hub?.stop(true);
    app?.stop(true);
    elsewhere?.stop(true);
    web?.stop();
    resetUserConfigPath();
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  test("the Side Panel connects; the Tasks tab hides the redundant Now strip, shows the loop's stage rail (Skip with a reason, then Restore), Pending triage (Create task, Attach, Dismiss), and keeps the ticket on a tab of no workspace", async () => {
    // Settings opens by itself without a token; his host, port and token connect it.
    await panel.waitForSelector("[data-settings-pane]:not([hidden])");
    // No hub to open yet: no ↗.
    expect(await panel.isHidden("[data-open-full-tab]")).toBe(true);
    await panel.fill("[data-host-input]", "127.0.0.1");
    await panel.fill("[data-port-input]", String(hub.port));
    await panel.fill("[data-token-input]", token);
    await panel.click("[data-settings-save]");
    await until("the panel to connect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    expect(await panel.isVisible("[data-open-full-tab]")).toBe(true);
    await panel.click('[data-workspace-tab="threads"]');

    // Redundant Now strip stays hidden (header dot already shows working state), while ticket banner sits cleanly at top.
    await panel.waitForSelector(".ws-banner-slug");
    expect(await panel.isHidden("[data-now-strip]")).toBe(true);
    expect(await panel.getAttribute("[data-session-dot]", "data-state")).toBe("working");
    expect(await panel.textContent(".ws-banner-slug")).toBe(ticket.slug);

    // The loop: opened into its stage-and-lane rail, a step inspected, skipped with a reason, then restored.
    await panel.click("[data-loop-toggle]");
    await panel.waitForSelector("[data-role=loop-rail]");
    await panel.click('[data-loop-step="build"]');
    await panel.waitForSelector('[data-role=loop-inspect][data-step="build"]');
    // The step after the one under way: pending, so his to skip.
    const inspected = "verify";
    await panel.click(`[data-loop-step="${inspected}"]`);
    await panel.waitForSelector(`[data-role=loop-inspect][data-step="${inspected}"]`);
    await panel.click(`[data-loop-skip="${inspected}"]`);
    await panel.fill("[data-role=skip-reason]", "Covered by the design review");
    await panel.click("[data-loop-confirm]");
    await panel.waitForSelector(`[data-loop-restore="${inspected}"]`);
    await shot("tasks-now-loop-triage", "light");
    await shot("tasks-now-loop-triage", "dark");
    await panel.click(`[data-loop-restore="${inspected}"]`);
    await panel.waitForSelector(`[data-loop-skip="${inspected}"]`);
    await panel.emulateMedia({ colorScheme: "light" });
    await panel.click("[data-loop-toggle]");
    await until("loop rail collapsed", async () => (await panel.$("[data-role=loop-rail]")) === null);

    // Sent to agent: agent owns triage by default; manual override controls sit tucked in a collapsible disclosure.
    const [toTask, toAttach, toDismiss] = triageIds as [string, string, string];
    await panel.waitForSelector(`[data-annotation-id="${toTask}"]`);
    expect(await panel.textContent('[data-task-section="pending"] .tb-head')).toBe("Sent to agent · 3 waiting");
    expect(await panel.textContent('[data-task-section="human"] .tb-head')).toBe("Tasks");
    expect(await panel.textContent(`[data-annotation-id="${toTask}"] .tb-pill`)).toBe("Waiting");
    expect(await panel.$eval(`[data-triage-override="${toTask}"]`, (d) => (d as HTMLDetailsElement).open)).toBe(false);
    await tasksCleanupShot("03-sent-to-agent-waiting-collapsed.png", 400);

    // Expanding Manual override reveals Create task / Attach / Dismiss, survives a real renderKey-changing DOM rebuild,
    // and keeps keyboard focus on <summary data-triage-override-toggle>.
    await panel.click(`[data-triage-override-toggle="${toTask}"]`);
    expect(await panel.$eval(`[data-triage-override="${toTask}"]`, (d) => (d as HTMLDetailsElement).open)).toBe(true);
    await panel.$eval(`[data-triage-override="${toTask}"]`, (d) => {
      (d as HTMLDetailsElement & { __beforeRedraw?: boolean }).__beforeRedraw = true;
    });
    addTaskMessage(tasks.note.id, { author: "agent", body: "Live step note while override open" });
    (web.chrome as unknown as { broadcastThreads: (force?: boolean, withTasks?: boolean) => void }).broadcastThreads(true, false);
    await until("Manual override DOM rebuilt after real renderKey change", async () =>
      await panel.$eval(
        `[data-triage-override="${toTask}"]`,
        (d) => (d as HTMLDetailsElement & { __beforeRedraw?: boolean }).__beforeRedraw === undefined,
      ),
    );
    expect(await panel.$eval(`[data-triage-override="${toTask}"]`, (d) => (d as HTMLDetailsElement).open)).toBe(true);
    expect(
      await panel.evaluate(
        (id) => document.activeElement?.getAttribute("data-triage-override-toggle") === id,
        toTask,
      ),
    ).toBe(true);

    await panel.click(`[data-annotation-id="${toTask}"] [data-triage-action=create_task]`);
    await until("the first annotation to become a task", () => getAnnotation(toTask)?.triageState === "attached");
    await panel.click(`[data-triage-override-toggle="${toAttach}"]`);
    await panel.selectOption(`[data-attach-for="${toAttach}"]`, tasks.note.id);
    await panel.click(`[data-annotation-id="${toAttach}"] button[data-triage-action=attach]`);
    await until("the second to be attached", () => getAnnotation(toAttach)?.taskId === tasks.note.id);
    await panel.click(`[data-triage-override-toggle="${toDismiss}"]`);
    await panel.click(`[data-annotation-id="${toDismiss}"] [data-triage-action=dismiss]`);
    await panel.fill(`[data-task-input="dismiss:${toDismiss}"]`, "Old copy");
    await panel.click(`[data-annotation-id="${toDismiss}"] .tb-dismiss button[type=submit]`);
    await until("the third to be dismissed", () => getAnnotation(toDismiss)?.dismissReason === "Old copy");
    await until("Sent to agent section to empty", async () => (await panel.$("[data-task-section=pending]")) === null);
    // None of that typed into the session.
    expect(sends()).toEqual([]);

    // A tab of no workspace: with its ticket's session picked, the ticket's tab stays in view.
    const docsTab = await context.newPage();
    await docsTab.goto(`http://127.0.0.1:${elsewhere.port}/api`);
    const docsTabId = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id ?? null, `http://127.0.0.1:${elsewhere.port}/api`);
    await panel.goto(panel.url().replace(/tabId=\d+/, `tabId=${docsTabId}`));
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await panel.click('[data-workspace-tab="threads"]');
    await panel.click("[data-session-trigger]");
    await panel.click(`[data-session-key="${wsRunKey}"]`);
    await panel.waitForSelector(".ws-banner-via");
    expect(await panel.textContent(".ws-banner-slug")).toBe(ticket.slug);
    // ws-banner-via pill must never clip into an empty [] sliver.
    const viaBox = await panel.locator(".ws-banner-via").boundingBox();
    expect(viaBox && viaBox.width).toBeGreaterThan(45);
    expect(await panel.isHidden("[data-now-strip]")).toBe(true);
    await panel.waitForSelector("[data-loop-strip]:not([hidden])");
    await panel.waitForSelector(`[data-task-section=agent] [data-task-id="${tasks.blocked.id}"]`);
    // His pin made a task at triage: a thread card among his pins and tasks.
    await panel.waitForSelector(`[data-task-section=human] [data-thread-id="${getAnnotation(toTask)!.taskId}"]`);
    await docsTab.close();
    await panel.goto(panel.url().replace(/tabId=\d+/, `tabId=${pageTabId}`));
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await panel.click('[data-workspace-tab="threads"]');
    await panel.waitForSelector(".ws-banner-slug");
  }, 120_000);

  test("real page pins: dropped, pending (dashed), triaged to one solid task pin; a closed drawer hides it (Not on this view, no ghost) and reopening brings it back; picker mode dims pins and lets clicks reach the element under them", async () => {
    await openAppWindow(`http://127.0.0.1:${app.port}/`);
    const save = await page.locator('[data-testid="drawer-save"]').boundingBox();
    if (!save) throw new Error("the drawer's Save button has no box");
    // Annotate: the panel turns the picker on; a click on the drawer's Save picks it; Enter sends the comment.
    await setPicker(true);
    await page.mouse.move(save.x + save.width / 2, save.y + save.height / 2);
    await page.mouse.click(save.x + save.width / 2, save.y + save.height / 2);
    await Bun.sleep(300);
    await page.keyboard.type("Save is clipped in the drawer");
    await page.keyboard.press("Enter");
    const pending = await until("the pin to be filed as a pending annotation", () =>
      web.chrome.listAnnotationSummaries().find((a) => a.comment === "Save is clipped in the drawer"),
    );
    await setPicker(false);
    const dashed = await until("its pending pin on the page", async () => (await overlayBadges(cdp)).find((b) => b["data-thread-id"] === pending.id));
    expect(dashed["data-triage"]).toBe("pending");

    // Triaged to a task via Manual override: one solid pin, the task's, where the pending one was.
    await panel.waitForSelector(`[data-annotation-id="${pending.id}"]`);
    await pressInPanel(`[data-triage-override-toggle="${pending.id}"]`);
    await pressInPanel(`[data-annotation-id="${pending.id}"] [data-triage-action=create_task]`);
    pinTaskId = (await until("its task", () => getAnnotation(pending.id)?.taskId)) as string;
    // (The h1 carries the pin of the task test 1's triage made, which is no business of this one.)
    await until("the task's pin alone where the pending one was", async () => {
      const mine = (await overlayBadges(cdp)).filter((b) => b["data-thread-id"] === pinTaskId || b["data-thread-id"] === pending.id);
      return mine.length === 1 && mine[0]!["data-thread-id"] === pinTaskId && !mine[0]!["data-triage"];
    });
    await panel.waitForSelector(`[data-thread-id="${pinTaskId}"] [data-pin-locate]`);

    // The drawer closes: its pin goes from the page, and the panel says why, offering the captured view instead of a ghost Locate.
    await page.bringToFront();
    await page.click("#close-drawer");
    await until("the pin to leave the page", async () => !(await overlayBadges(cdp)).some((b) => b["data-thread-id"] === pinTaskId));
    await panel.waitForSelector(`[data-thread-id="${pinTaskId}"] [data-pin-missing]`);
    expect(await panel.textContent(`[data-thread-id="${pinTaskId}"] .thread-missing-badge`)).toBe("Not on this view");
    expect(await panel.$(`[data-thread-id="${pinTaskId}"] [data-pin-locate]`)).toBeNull();
    expect(await panel.$(`[data-thread-id="${pinTaskId}"] [data-pin-open-captured]`)).not.toBeNull();

    // A modal over the page covers its element too.
    await page.click("#open-drawer");
    await until("the pin to come back", async () => (await overlayBadges(cdp)).some((b) => b["data-thread-id"] === pinTaskId));
    await panel.waitForSelector(`[data-thread-id="${pinTaskId}"] [data-pin-locate]`);
    await page.click("#open-modal");
    await until("the modal to hide the pin", async () => !(await overlayBadges(cdp)).some((b) => b["data-thread-id"] === pinTaskId));
    await page.click("#close-modal");
    const back = await until("the pin back once the modal closes", async () => (await overlayBadges(cdp)).find((b) => b["data-thread-id"] === pinTaskId));

    // Picker mode: the pins dim and let clicks through to the element under them.
    const at = { x: Number.parseFloat(back.style?.match(/left:\s*([\d.]+)px/)?.[1] ?? "0") + 10, y: Number.parseFloat(back.style?.match(/top:\s*([\d.]+)px/)?.[1] ?? "0") - 10 };
    const hit = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id ?? document.elementFromPoint(x, y)?.tagName ?? null, at);
    expect(await hit()).toBe("__cuddy-canvas-root");
    await setPicker(true);
    await until("the pins to dim", async () => (await pinLayerClasses(cdp)).some((c) => c.includes("picker-active")));
    await until("a click there to reach the page", async () => (await hit()) !== "__cuddy-canvas-root");
    await setPicker(false);
    await until("the pins to take clicks again", async () => (await hit()) === "__cuddy-canvas-root");
  }, 120_000);

  test("Reply & Unblock on a blocked step, with a screenshot: saved, unblocked and sent to its agent once; a thread reply's screenshot shows as a thumbnail that opens in the lightbox", async () => {
    await panel.bringToFront();
    await panel.click('[data-workspace-tab="threads"]');
    const row = `[data-task-id="${tasks.blocked.id}"]`;
    await panel.waitForSelector(`${row} .tb-blocked`);
    expect(await panel.textContent(`${row} .tb-blocked`)).toBe("Which calendar API version should the planner call?");
    await panel.click(`${row} [data-task-action=unblock-reply]`);
    await panel.fill(`[data-task-input="unblock:${tasks.blocked.id}"]`, "Use v2 and request the calendar.events scope");
    // A real screenshot of the app, as he would attach one.
    const appShot = await page.screenshot({ type: "png" });
    await panel.setInputFiles(`[data-reply-shot-input="unblock:${tasks.blocked.id}"]`, { name: "scopes.png", mimeType: "image/png", buffer: appShot });
    await panel.waitForSelector(`[data-reply-shot-chip="unblock:${tasks.blocked.id}"] img`);
    const before = sends().length;
    await panel.click(`[data-unblock-send="${tasks.blocked.id}"]`);
    await until("Reply & Unblock to answer", async () => (await toast())?.startsWith("Replied and unblocked"));
    const saved = getTask(tasks.blocked.id)!;
    expect(saved.blockedReason).toBeNull();
    expect(saved.messages.at(-1)).toMatchObject({ author: "user", body: "Use v2 and request the calendar.events scope", attachments: [{ kind: "screenshot" }] });
    expect(sends().slice(before)).toEqual([expect.objectContaining({ to: "t4", sent: expect.stringContaining(`Your blocked task ${tasks.blocked.id}`) })]);
    await until("the step to show unblocked", async () => (await panel.getAttribute(row, "data-status")) !== "blocked");
    await shot("tasks-board-unblocked", "light");

    // A reply on the pin's thread, with a screenshot: its thumbnail loads from the hub and opens full size.
    const card = `[data-thread-id="${pinTaskId}"]`;
    await panel.click(`${card} .thread-summary`);
    await panel.fill(`[data-thread-reply-id="${pinTaskId}"]`, "Here is how it should look");
    await panel.setInputFiles(`[data-reply-shot-input="thread:${pinTaskId}"]`, { name: "expected.png", mimeType: "image/png", buffer: appShot });
    await panel.waitForSelector(`[data-reply-shot-chip="thread:${pinTaskId}"]`);
    await panel.click(`[data-thread-reply-send="${pinTaskId}"]`);
    await until("the reply to be sent", async () => (await toast()) === "Reply sent to Herdr session.");
    await until("the thread to carry the screenshot", () => getTask(pinTaskId)?.messages.at(-1)?.attachments?.some((a) => a.kind === "screenshot"));
    const thumb = await panel.waitForSelector(`${card} .thread-msg:last-child .thread-shot:not([data-loading]) img`);
    expect(await thumb.getAttribute("src")).toMatch(/^blob:/);
    // The page's fresh crop and viewport come first, then his screenshot.
    const kinds = await panel.$$eval(`${card} .thread-msg:last-child .thread-shot-k`, (els) => els.map((e) => e.textContent));
    expect(kinds.at(-1)).toBe("Screenshot");
    await panel.click(`${card} .thread-msg:last-child .thread-shot:last-child`);
    await panel.waitForSelector(".shot-lightbox:not([hidden]) img.shot-lightbox-img");
    expect(await panel.textContent(".shot-lightbox-title")).toBe("Screenshot · reply-shot.png");
    await shot("thread-reply-screenshot", "light");
    await panel.keyboard.press("Escape");
  }, 120_000);

  test("pins follow the page's CSS: an overflow-x: clip rail hides nothing below it; a tip's pin goes once its fade ends; a blocked pin's card offers Reply & Unblock", async () => {
    await page.bringToFront();
    const pageUrl = `http://127.0.0.1:${app.port}/`;
    // Pinned where each element is, as the picker would have pinned them.
    const pinOn = async (selector: string, tag: string, comment: string) => {
      const b = await page.locator(selector).boundingBox();
      if (!b) throw new Error(`${selector} has no box`);
      const rect = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      const anchor = { selector, tag, textSnippet: null, docX: rect.x, docY: rect.y, rect, viewport: { width: 1180, height: 760, dpr: 1 } };
      return { comment, selector, anchor, ticketSlug: ticket.slug, pageUrl, pageKey: pageUrl, sessionId: wsRunKey };
    };
    const [belowRail, tip] = createAnnotations([await pinOn("#below-rail", "button", "The rail's button"), await pinOn("#tip", "p", "The tip")]).map((a) => a.id) as [string, string];
    const pinned = async (id: string) => (await overlayBadges(cdp)).some((b) => b["data-thread-id"] === id);
    await until("the pin below the rail that clips only sideways", () => pinned(belowRail));
    await until("the tip's pin", () => pinned(tip));
    // Its class changes at once and the page changes nothing after: the fade's end alone must take the pin away.
    await page.evaluate(() => document.getElementById("tip")!.classList.add("gone"));
    await until("the faded tip's pin to leave the page", async () => !(await pinned(tip)), 5_000);
    expect(await pinned(belowRail)).toBe(true);

    // The agent blocks on the drawer pin's task: its card says why and takes Reply & Unblock, sent once to its session.
    blockTask(pinTaskId, "Should Save stay in the drawer, or move to the header?");
    await panel.bringToFront();
    await panel.click('[data-workspace-tab="threads"]');
    const card = `[data-thread-id="${pinTaskId}"]`;
    await panel.waitForSelector(`${card} [data-thread-blocked] .tb-blocked`, { timeout: 15_000 });
    expect(await panel.textContent(`${card} [data-thread-blocked] .tb-blocked`)).toBe("Should Save stay in the drawer, or move to the header?");
    await panel.click(`${card} [data-thread-blocked] [data-task-action=unblock-reply]`);
    await panel.fill(`[data-task-input="unblock:${pinTaskId}"]`, "Keep it in the drawer");
    const before = sends().length;
    await panel.click(`[data-unblock-send="${pinTaskId}"]`);
    await until("Reply & Unblock on the pin to answer", async () => (await toast())?.startsWith("Replied and unblocked"));
    expect(getTask(pinTaskId)).toMatchObject({ blockedReason: null });
    expect(getTask(pinTaskId)!.messages.at(-1)).toMatchObject({ author: "user", body: "Keep it in the drawer" });
    expect(sends().slice(before)).toEqual([expect.objectContaining({ to: "t4", sent: expect.stringContaining(`Your blocked task ${pinTaskId}`) })]);
    await until("the card to lose its block", async () => (await panel.$(`${card} [data-thread-blocked]`)) === null);
  }, 120_000);

  test("any web page: a public site's pin and the Side Panel's own wait as pending annotations for the agent he picked (no task on drop), the page's as a dashed pin with its screenshots, the panel's with what it is on and Locate in panel; agents still can't use the tab", async () => {
    const docsUrl = `http://${PUBLIC_HOST}:${portOf(elsewhere)}/api`;
    await openAppWindow(docsUrl);
    expect(await panel.getAttribute("[data-picker-btn]", "disabled")).toBeNull();
    // His pick from test 1 follows him here: a public tab is bound to nothing, and the picker never empties.
    await until("his pick on the public tab", async () => (await panel.getAttribute("[data-session-name]", "data-empty")) === "false");
    expect(await panel.getAttribute("[data-session-trigger]", "title")).toContain(ticket.slug);
    expect(await panel.$("[data-binding-meta], [data-unbind-btn], [data-session-ticket], [data-session-id]")).toBeNull();
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector(`[data-session-key="${wsRunKey}"]`);
    await pressInPanel(`[data-session-key="${wsRunKey}"]`);

    await setPicker(true);
    const heading = await page.locator("h1").boundingBox();
    if (!heading) throw new Error("the docs heading has no box");
    // On its words, left of the Annotate bar centered over the full-width heading.
    const at = { x: heading.x + 30, y: heading.y + heading.height / 2 };
    await page.mouse.move(at.x, at.y);
    await page.mouse.click(at.x, at.y);
    await Bun.sleep(300);
    const before = sends().length;
    await page.keyboard.type("This endpoint is renamed in v2");
    await page.keyboard.press("Enter");
    const pending = await until("the public page's pin to be filed as a pending annotation", () =>
      web.chrome.listAnnotationSummaries().find((a) => a.pageUrl === docsUrl),
    ).catch(async (err) => {
      throw new Error(`${(err as Error).message} (the panel says: ${await toast()})`);
    });
    await setPicker(false);
    // No task on drop: a pending annotation for the agent he picked, with its screenshots, for it to triage.
    expect(getAnnotation(pending.id)).toMatchObject({ triageState: "pending", taskId: null, sessionId: wsRunKey });
    expect(pending.attachments.map((a) => a.kind)).toContain("viewport");
    expect(web.chrome.listThreads({ includeResolved: true }).some((t) => t.pageUrl === docsUrl)).toBe(false);
    // One prompt to the agent he picked, naming it, and never pointing it at a tab it may not read.
    await until("its one prompt", () => sends().length === before + 1);
    expect(sends().at(-1)).toMatchObject({ to: "t4", sent: expect.stringContaining(pending.id) });
    expect(sends().at(-1)!.sent).toContain("for you to triage");
    expect(readFileSync(getAnnotation(pending.id)!.briefPath!, "utf8")).not.toContain("browser_snapshot");
    // His Pending triage lists it.
    await panel.waitForSelector(`[data-task-section=pending] [data-annotation-id="${pending.id}"]`);

    // Its dashed pending pin on the page, as on a workspace's page, and again after a reload.
    const dashed = await until("the pending pin on the public page", async () => (await overlayBadges(cdp)).find((b) => b["data-thread-id"] === pending.id));
    expect(dashed["data-triage"]).toBe("pending");
    await page.reload();
    await page.waitForLoadState();
    await until("the pending pin back after the reload", async () => (await overlayBadges(cdp)).some((b) => b["data-thread-id"] === pending.id && b["data-triage"] === "pending"));

    // Never bound or synced on the hub, and closed to every agent tool.
    expect(web.chrome.listTabs().some((t) => t.url.includes(PUBLIC_HOST))).toBe(false);
    expect(web.chrome.listBindings().some((b) => b.url.includes(PUBLIC_HOST))).toBe(false);
    await expect(web.chrome.mcpSnapshot(pageTabId, { sessionKey: wsRunKey })).rejects.toMatchObject({ code: "TAB_NOT_FOUND" });

    // The Side Panel annotating itself (Settings → Developer): its Terminal tab, annotated on the Terminal view.
    await panel.bringToFront();
    await panel.click("[data-settings-toggle]");
    await panel.$eval("[data-panel-annotate-toggle]", (el) => (el as HTMLInputElement).click());
    await panel.waitForSelector("[data-panel-inspect]:not([hidden])");
    await panel.click('[data-workspace-tab="terminal"]');
    await panel.click("[data-panel-inspect]");
    await panel.click('[data-workspace-tab="terminal"]');
    await panel.fill(".__cuddy-pa-pop-text", "The Terminal tab label needs more breathing room");
    const beforePanel = sends().length;
    await panel.click(".__cuddy-pa-pop-send");
    const panelNote = await until("the panel annotation to wait for triage", () =>
      web.chrome.listAnnotationSummaries().find((a) => a.pageUrl?.endsWith("/cuddy-sidepanel/terminal")),
    ).catch(async (err) => {
      throw new Error(`${(err as Error).message} (the panel says: ${await toast()})`);
    });
    expect(getAnnotation(panelNote.id)).toMatchObject({ triageState: "pending", taskId: null, sessionId: wsRunKey });
    expect(web.chrome.listThreads({ includeResolved: true }).some((t) => t.pageUrl === panelNote.pageUrl)).toBe(false);
    await until("its one prompt", () => sends().length === beforePanel + 1);
    expect(sends().at(-1)).toMatchObject({ to: "t4", sent: expect.stringContaining(panelNote.id) });

    // Its row says what it is on AND shows real Side Panel screenshots, and Locate in panel goes back to the Terminal view and outlines it.
    expect(panelNote.attachments.map((a) => a.kind)).toEqual(["crop", "viewport"]);
    await panel.click('[data-workspace-tab="threads"]');
    const row = `[data-annotation-id="${panelNote.id}"]`;
    await panel.waitForSelector(`${row} [data-panel-target="terminal"]`);
    await panel.waitForSelector(`${row} .thread-shot:not([data-loading]) img`);
    expect(await panel.textContent(`${row} .panel-target-badge`)).toBe("Side Panel · terminal");
    expect(await panel.textContent(`${row} code.panel-target-sel`)).toBe(panelNote.selector);
    await shot("tasks-panel-annotation-target", "light");
    await panel.click(`${row} [data-panel-pin-locate]`);
    await until("the Terminal view", async () => (await panel.getAttribute('[data-workspace-tab="terminal"]', "aria-selected")) === "true");
    await until("its element outlined", () => panel.$eval(panelNote.selector!, (el) => el.classList.contains("panel-locate-flash")));

    // Settings now holds the site agent switch for this tab, with nothing of it under the header.
    await panel.click("[data-settings-toggle]");
    await panel.waitForSelector('[data-settings-section="site-access"] [data-agent-access]:not([hidden]) .agent-switch[aria-checked="false"]');
    expect(await panel.textContent('[data-settings-section="site-access"] .agent-access-text strong')).toBe(`${PUBLIC_HOST}:${portOf(elsewhere)}`);
    await shot("settings-site-access", "light");
    await panel.$eval("[data-panel-annotate-toggle]", (el) => (el as HTMLInputElement).click());
  }, 120_000);

  test("a Settings switch far down a short panel toggles without scrolling any layout shell (no blank void under Settings)", async () => {
    await panel.bringToFront();
    await panel.setViewportSize({ width: 460, height: 480 });
    try {
      if (await panel.isHidden("[data-settings-pane]")) await panel.click("[data-settings-toggle]");
      const assertNoBlankVoid = async () => {
        const metrics = await panel.evaluate(() => {
          const ws = document.querySelector(".workspace")!;
          const pane = document.querySelector("[data-settings-pane]")!;
          const wsRect = ws.getBoundingClientRect();
          const paneRect = pane.getBoundingClientRect();
          return {
            htmlScrollTop: document.documentElement.scrollTop,
            bodyScrollTop: document.body.scrollTop,
            shellScrollTop: document.querySelector(".shell")!.scrollTop,
            wsScrollTop: ws.scrollTop,
            paneScrollTop: pane.scrollTop,
            topDelta: Math.abs(paneRect.top - wsRect.top),
            heightDelta: Math.abs(paneRect.height - wsRect.height),
            paneHeight: paneRect.height,
          };
        });
        expect(metrics.htmlScrollTop).toBe(0);
        expect(metrics.bodyScrollTop).toBe(0);
        expect(metrics.shellScrollTop).toBe(0);
        expect(metrics.wsScrollTop).toBe(0);
        expect(metrics.paneScrollTop).toBe(0);
        expect(metrics.topDelta).toBeLessThanOrEqual(1);
        expect(metrics.heightDelta).toBeLessThanOrEqual(1);
        expect(metrics.paneHeight).toBeGreaterThan(350);
      };
      // Real clicks on both lower Settings switches (Auto-reload and Annotate panel) must never scroll any ancestor shell.
      for (const selector of ["[data-auto-reload-toggle]", "[data-panel-annotate-toggle]"]) {
        const toggle = panel.locator(selector);
        const label = panel.locator("label.setting-switch", { has: toggle });
        const initial = await toggle.isChecked();
        for (const checked of [!initial, initial]) {
          await label.click();
          await until(`${selector} to turn ${checked ? "on" : "off"}`, async () => (await toggle.isChecked()) === checked);
          expect(await panel.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector)).toBe(true);
          await assertNoBlankVoid();
        }
        const [box, within] = await Promise.all([toggle.boundingBox(), label.boundingBox()]);
        expect(box && within && box.y >= within.y && box.y + box.height <= within.y + within.height).toBe(true);
      }
    } finally {
      await panel.setViewportSize({ width: 460, height: 960 });
    }
  }, 60_000);

  test("Ticket tab: Sea tab is absent; Ticket tab appears for ticket workspaces, reads ticket.get & tickets.list, drills down with Back, intercepts hub links, and never rebinds", async () => {
    // Tickets the snapshot never carried: read on demand. One shipped today, one last week (not Done today).
    const blocked = createTicket({
      project: "app",
      title: "Confirm cross-project reply routing",
      status: "blocked",
      description: "Replies go to the task's **own** session.",
      requirements: "- Never the attached tab's agent.\n- Say whom it reaches.",
    });
    const shipped = createTicket({ project: "app", title: "Shipped this morning", status: "done" });
    const oldShip = createTicket({ project: "app", title: "Shipped last week", status: "done" });
    getDb().prepare("UPDATE tickets SET updated_at = ? WHERE id = ?").run(Date.now() - 7 * 24 * 60 * 60 * 1000, oldShip.id);
    registerProject("notes", join(scratch, "notes"));

    const pagesBefore = context.pages().length;
    const picked = await panel.textContent("[data-session-name]");
    expect(await panel.$('[data-workspace-tab="sea"]')).toBeNull();
    const ticketTab = '[data-workspace-tab="ticket"]';
    await panel.waitForSelector(`${ticketTab}:not([hidden])`);
    await pressInPanel(ticketTab);
    await until("the workspace ticket root", () => panel.$(`.sv-ticket[data-slug="${ticket.slug}"]`));
    expect(await panel.$(".sv-back")).toBeNull();
    expect(await panel.$(".sv-ticket a[href*='/t/']")).toBeNull();

    // Clicking the ticket's project drills into its ticket list (tickets.list), most urgent first.
    await pressInPanel('.td-project[data-sv-project="app"]');
    await until("app's tickets", () => panel.$(`.pd-row[data-sv-ticket="${blocked.slug}"]`));
    expect(await panel.textContent(".sv-back")).toContain(`Back to ${ticket.slug}`);
    const open = await panel.$$eval(".pd-row", (rows) => rows.map((r) => [r.getAttribute("data-sv-ticket"), r.getAttribute("data-status")]));
    expect(open[0]).toEqual([blocked.slug, "blocked"]);
    expect(open).toContainEqual([ticket.slug, "in_progress"]);
    // Done today: today's shipped ticket only, by the hub's own predicate.
    await pressInPanel('.pd-pill[data-sv-filter="done-today"]');
    await until("Done today's list", async () => (await panel.$$eval(".pd-row", (rows) => rows.map((r) => r.getAttribute("data-sv-ticket")))).join() === shipped.slug);
    expect(await panel.$(`.pd-row[data-sv-ticket="${oldShip.slug}"]`)).toBeNull();
    await pressInPanel('.pd-pill[data-sv-filter="blocked"]');
    await until("the blocked list", () => panel.$(`.pd-row[data-sv-ticket="${blocked.slug}"]`));
    await shot("ticket-project-480", "light");

    // A row opens the ticket: its description drawn from Markdown, no outward link.
    await pressInPanel(`.pd-row[data-sv-ticket="${blocked.slug}"]`);
    await until("the ticket's description", () => panel.$('[data-sv-md="description"] strong'));
    expect(await panel.textContent(".td-title")).toBe("Confirm cross-project reply routing");
    expect(await panel.textContent(".sv-back")).toContain("Back to app");
    expect(await panel.$(".sv-ticket a[href*='/t/']")).toBeNull();
    await shot("ticket-detail-480", "light");

    // Back: the project view, on the filter he left; Back again: the workspace's own ticket with no Back bar.
    await pressInPanel(".sv-back");
    await until("the project view again", () => panel.$('.pd-pill[data-sv-filter="blocked"][aria-pressed="true"]'));
    await pressInPanel(".sv-back");
    await until("the workspace ticket again", () => panel.$(`.sv-ticket[data-slug="${ticket.slug}"]`));
    expect(await panel.$(".sv-back")).toBeNull();

    // A hub link anywhere in the panel opens in the Ticket pane, never in a browser tab; Back returns to the tab it came from.
    await pressInPanel('[data-workspace-tab="threads"]');
    await panel.evaluate(([href]) => {
      const a = document.createElement("a");
      a.href = href!;
      a.target = "_blank";
      a.id = "e2e-hub-link";
      a.textContent = "the ticket";
      document.querySelector("[data-threads-list]")!.prepend(a);
    }, [`http://127.0.0.1:${hub.port}/t/${blocked.slug}`]);
    await pressInPanel("#e2e-hub-link");
    await until("the ticket in the Ticket pane", async () => (await panel.getAttribute(ticketTab, "aria-selected")) === "true" && (await panel.$(`.sv-ticket[data-slug="${blocked.slug}"]`)));
    expect(await panel.textContent(".sv-back")).toContain("Back to Tasks");
    await pressInPanel(".sv-back");
    await until("Tasks again", async () => (await panel.getAttribute('[data-workspace-tab="threads"]', "aria-selected")) === "true");

    // Browsing opened no browser tab and left this tab's session as he picked it.
    expect(context.pages().length).toBe(pagesBefore);
    expect(await panel.textContent("[data-session-name]")).toBe(picked);
  }, 120_000);

  test("the Side Panel's Ticket tab draws the interactive Dev Loop DAG: its clock stops on another tab and starts again on return, and at 360 and 400px the graph pans inside its canvas while the page, the inspector and + Add step fit", async () => {
    const ticketTab = '[data-workspace-tab="ticket"]';
    // Anything sent or typed into a terminal (hc's and tmux's stand-ins record keys as `typed`, a send as `sent`).
    const terminalInput = () =>
      [...standins.calls("hc"), ...standins.calls("tmux")].filter((c) => typeof c.sent === "string" || typeof c.typed === "string");
    const inputBefore = terminalInput().length;
    const prevSize = panel.viewportSize() ?? { width: 460, height: 960 };
    // Every interval the panel starts from here on, and whether it was stopped: the DAG's clock is the one at LOOP_CLOCK_MS (30s).
    await panel.evaluate(() => {
      const w = window as unknown as { __intervals: { id: number; ms: number; cleared: boolean }[]; __untrack: () => void };
      w.__intervals = [];
      const [ownSet, ownClear] = [window.setInterval, window.clearInterval];
      w.__untrack = () => Object.assign(window, { setInterval: ownSet, clearInterval: ownClear });
      const set = ownSet.bind(window);
      const clear = ownClear.bind(window);
      window.setInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
        const id = set(fn, ms, ...args);
        w.__intervals.push({ id, ms: ms ?? 0, cleared: false });
        return id;
      }) as typeof window.setInterval;
      window.clearInterval = ((id?: number) => {
        for (const i of w.__intervals) if (i.id === id) i.cleared = true;
        clear(id);
      }) as typeof window.clearInterval;
    });
    const clocks = () => panel.evaluate(() => (window as unknown as { __intervals: { id: number; ms: number; cleared: boolean }[] }).__intervals.filter((i) => i.ms === 30_000));
    try {
      await pressInPanel(ticketTab);
      await until("the workspace ticket's DAG in the Ticket tab", () => panel.$(`.sv-ticket[data-slug="${ticket.slug}"] .sv-loop-dag:not([hidden]) [data-loop-dag]`));
      expect(await panel.$(".sv-ticket .loop-strip")).toBeNull();
      expect(await panel.$(".sv-ticket [data-td-timeline]")).toBeNull();
      expect(await panel.textContent("[data-dag-summary]")).toContain("under way");
      // The graph is wider than the panel: the step under way is brought into its canvas's view.
      const activeInView = await panel.evaluate(() => {
        const view = document.querySelector("[data-dag-canvas-wrap]")!.getBoundingClientRect();
        const step = document.querySelector('[data-dag-step][data-state="active"]')!.getBoundingClientRect();
        return { view: [view.left, view.right], step: [step.left, step.right] };
      });
      expect(activeInView.step[0]!, JSON.stringify(activeInView)).toBeGreaterThanOrEqual(activeInView.view[0]! - 0.5);
      expect(activeInView.step[1]!, JSON.stringify(activeInView)).toBeLessThanOrEqual(activeInView.view[1]! + 0.5);

      // The clock: started as the tab is shown, stopped the moment another tab is (not on its next tick), started again on return.
      const shown = await until("the DAG's clock running", async () => (await clocks()).find((c) => !c.cleared));
      await pressInPanel('[data-workspace-tab="terminal"]');
      await until("the Ticket pane hidden", () => panel.isHidden("[data-ticket-pane]"));
      expect((await clocks()).find((c) => c.id === shown.id)?.cleared).toBe(true);
      expect((await clocks()).filter((c) => !c.cleared)).toEqual([]);
      await pressInPanel(ticketTab);
      await until("the DAG's clock running again", async () => (await clocks()).some((c) => !c.cleared && c.id !== shown.id));

      // His pan survives an action's reply landing while another tab is shown: he skips Verify, switches to
      // Terminal before the hub answers, and comes back to the graph where he left it (not revealed over it).
      const canvasAt = () => panel.$eval("[data-dag-canvas-wrap]", (w) => Math.round(w.scrollLeft));
      await panel.$eval("[data-dag-canvas-wrap]", (w) => (w.scrollLeft = 300));
      await until("his pan", async () => (await canvasAt()) === 300);
      await Bun.sleep(150);
      await pressInPanel('[data-dag-step="verify"]');
      await panel.waitForSelector('[data-dag-inspector][data-step="verify"]');
      await pressInPanel('[data-dag-action="skip"]');
      await panel.waitForSelector('[data-dag-form="skip"]');
      await panel.fill('[data-dag-field="skipReason"]', "Covered by the build's own tests");
      await panel.evaluate(() => {
        document.querySelector<HTMLElement>('[data-dag-form="skip"] [data-dag-confirm]')!.click();
        document.querySelector<HTMLElement>('[data-workspace-tab="terminal"]')!.click();
      });
      await until("the skip saved", () => readLoop(ticket.slug).nodes.find((n) => n.id === "verify")?.state === "skipped");
      await until("its reply drawn under the hidden pane", async () => (await panel.isHidden("[data-ticket-pane]")) && (await panel.$('[data-dag-step="verify"][data-state="skipped"]')));
      await pressInPanel(ticketTab);
      await until("the graph where he left it", async () => (await canvasAt()) === 300).catch(async (err) => {
        throw new Error(`${(err as Error).message}: at ${await canvasAt()}`);
      });
      // The skip form left with its reply under the hidden pane, so no DAG field holds focus to keep pushes waiting.
      expect(await panel.evaluate(() => document.activeElement?.hasAttribute("data-dag-field") ?? false)).toBe(false);
      await pressInPanel('[data-dag-action="restore"]');
      // Wait on what the panel draws, not the ledger: the reply redraws the inspector, and a × read before
      // that redraw is a detached copy whose click reaches nothing.
      await until("Verify drawn restored, the inspector idle", async () =>
        (await panel.$('[data-dag-step="verify"][data-state="pending"]')) && (await panel.$('[data-dag-inspector][data-step="verify"] [data-dag-action="skip"]:not([disabled])')),
      );
      expect(readLoop(ticket.slug).nodes.find((n) => n.id === "verify")?.state).toBe("pending");
      await pressInPanel("[data-dag-close-inspector]");
      await until("no step inspected", async () => (await panel.$("[data-dag-inspector]")) === null);

      for (const width of [360, 400]) {
        await panel.setViewportSize({ width, height: 760 });
        await Bun.sleep(80);
        const fit = (label: string) =>
          panel.evaluate((label) => {
            const doc = document.documentElement;
            const scroll = document.querySelector<HTMLElement>("[data-sea-root]")!;
            const wrap = document.querySelector<HTMLElement>("[data-dag-canvas-wrap]")!;
            // Every DAG control outside the graph (the graph's nodes pan inside its canvas): in the viewport, its text inside it.
            const buttons = [...document.querySelectorAll<HTMLElement>("[data-loop-dag] button, [data-loop-dag] select, [data-loop-dag] input")]
              .filter((b) => !b.closest("[data-dag-canvas-wrap]") && b.getClientRects().length > 0)
              .map((b) => {
                const r = b.getBoundingClientRect();
                return { what: `${b.tagName} ${b.textContent?.trim() || b.getAttribute("data-dag-field") || b.getAttribute("aria-label") || ""}`, left: r.left, right: r.right, overflow: b.tagName === "BUTTON" && b.scrollWidth > b.clientWidth + 1 };
              });
            return {
              label,
              innerWidth: window.innerWidth,
              page: { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth },
              pane: { scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth },
              canvas: { scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth, right: wrap.getBoundingClientRect().right },
              outside: buttons.filter((b) => b.left < -0.5 || b.right > window.innerWidth + 0.5 || b.overflow),
              count: buttons.length,
            };
          }, label);
        const expectFits = async (label: string, minControls: number) => {
          const m = await fit(`${label} @ ${width}px`);
          const why = JSON.stringify(m);
          expect(m.page.scrollWidth, why).toBeLessThanOrEqual(m.page.clientWidth);
          expect(m.pane.scrollWidth, why).toBeLessThanOrEqual(m.pane.clientWidth);
          // The five-step graph is wider than the panel: it pans inside its own canvas, which ends inside the viewport.
          expect(m.canvas.scrollWidth, why).toBeGreaterThan(m.canvas.clientWidth);
          expect(m.canvas.right, why).toBeLessThanOrEqual(m.innerWidth + 0.5);
          expect(m.outside, why).toEqual([]);
          expect(m.count, why).toBeGreaterThanOrEqual(minControls);
        };

        // The Step Inspector: Skip, Rename, Dependencies, Remove and its close.
        await pressInPanel('[data-dag-step="build"]');
        await panel.waitForSelector('[data-dag-inspector][data-step="build"]');
        await expectFits("inspector", 6);
        // Its widest form: Dependencies, a checkbox per step.
        await pressInPanel('[data-dag-action="deps"]');
        await panel.waitForSelector('[data-dag-form="deps"]');
        await expectFits("dependencies form", 9);
        await pressInPanel('[data-dag-form="deps"] [data-dag-cancel]');
        await until("the dependencies form closed", async () => (await panel.$('[data-dag-form="deps"]')) === null);
        if (SIDEPANEL_DAG_SHOTS) {
          await panel.emulateMedia({ colorScheme: "light" });
          await panel.bringToFront();
          // An earlier test's toast would cover the inspector's last row.
          await until("no toast over the panel", () => panel.isHidden("[data-toast]"), 8_000);
          await panel.$eval("[data-loop-dag]", (el) => el.scrollIntoView({ block: "start" }));
          await Bun.sleep(80);
          await panel.screenshot({ path: join(SIDEPANEL_DAG_SHOTS, `sidepanel-dag-inspector-${width}.png`), fullPage: false });
        }

        // + Add step: its fields, its After and Before checklists, Cancel and Add step.
        await pressInPanel("[data-dag-add-toggle]");
        await panel.waitForSelector("[data-dag-add-form]");
        await expectFits("+ Add step", 12);
        if (SIDEPANEL_DAG_SHOTS) {
          await panel.$eval("[data-dag-add-form]", (el) => el.scrollIntoView({ block: "start" }));
          await Bun.sleep(80);
          await panel.screenshot({ path: join(SIDEPANEL_DAG_SHOTS, `sidepanel-dag-add-step-${width}.png`), fullPage: false });
        }
        await pressInPanel("[data-dag-add-form] [data-dag-cancel]");
        await until("the composer closed", async () => (await panel.$("[data-dag-add-form]")) === null);
        // Pressing the inspected step again would close it: leave none inspected for the next width.
        if (await panel.$("[data-dag-close-inspector]")) await pressInPanel("[data-dag-close-inspector]");
        await until("no step inspected", async () => (await panel.$("[data-dag-inspector]")) === null);
      }

      // Its loop changes went through LOOP_ACTION: nothing was sent or typed into any terminal.
      expect(terminalInput().slice(inputBefore)).toEqual([]);
    } finally {
      await panel.evaluate(() => (window as unknown as { __untrack: () => void }).__untrack());
      await panel.setViewportSize(prevSize);
      await pressInPanel('[data-workspace-tab="threads"]');
    }
  }, 120_000);

  test("Blocked prompt banner is hidden on Terminal and Settings, compact 1-line strip on Tasks, expands on Answer, and omits fake Enter/Esc on non-modal prompts", async () => {
    const prevPanelUrl = panel.url();
    const wsTabId = await worker.evaluate(async (port) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(`http://127.0.0.1:${port}/`))?.id ?? null, app.port);
    expect(wsTabId).not.toBeNull();
    // On a workspace-URL tab, Tasks stays visible even when selecting an untracked (Harness: Off) terminal.
    await panel.goto(prevPanelUrl.replace(/tabId=\d+/, `tabId=${wsTabId}`));
    await until("the panel to reconnect on workspace tab", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    try {
      await panel.bringToFront();
      await panel.click("[data-session-trigger]");
      await panel.click('[data-session-key="hc:t5"]');
      // Terminal tab: never shows the blocked banner (live terminal is right below).
      await panel.click('[data-workspace-tab="terminal"]');
      await until("blocked banner hidden on Terminal", () => panel.isHidden("[data-blocked-banner]"));
      // Settings tab: never shows the blocked banner.
      await panel.click("[data-settings-toggle]");
      await panel.waitForSelector("[data-settings-pane]:not([hidden])");
      expect(await panel.isHidden("[data-blocked-banner]")).toBe(true);
      // Tasks tab: compact 1-line strip collapsed by default; clicking Answer expands and shows text input (no fake Approve/Deny buttons for a conversational question).
      await panel.click('[data-workspace-tab="threads"]');
      await panel.waitForSelector("[data-blocked-banner]:not([hidden])");
      expect(await panel.isHidden("[data-blocked-body]")).toBe(true);
      const collapsedBox = await panel.locator("[data-blocked-banner]").boundingBox();
      expect(collapsedBox && collapsedBox.height).toBeLessThan(44);
      await panel.click("[data-blocked-toggle]");
      await panel.waitForSelector("[data-blocked-body]:not([hidden])");
      await until("prompt excerpt to load", async () => (await panel.textContent("[data-blocked-excerpt]"))?.includes("Should I ship them?") ?? false);
      expect(await panel.$$("[data-blocked-options] button")).toHaveLength(0);
      expect(await panel.isVisible("[data-blocked-text]")).toBe(true);
      expect(await panel.textContent("[data-blocked-note]")).toContain("No quick-answer menu on screen");
      await panel.click("[data-blocked-toggle]");
      expect(await panel.isHidden("[data-blocked-body]")).toBe(true);
    } finally {
      await panel.goto(prevPanelUrl);
      await until("the panel to reconnect on docs tab", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    }
  }, 60_000);

  test("Session Picker groups sessions by what they are (Ticket Workspaces · app, Chats) with keyboard picking; ↗ opens the full-tab workspace (app.html) on what the panel is on, in one reused tab; a reloaded panel reopens on the tab he left", async () => {
    await panel.bringToFront();
    const selected = (tab: string) => panel.getAttribute(`[data-workspace-tab="${tab}"]`, "aria-selected");

    // The picker: the ticket's agent under its project's Ticket Workspaces, the other agent under Chats.
    await panel.click("[data-session-trigger]");
    await panel.waitForSelector(".session-group-label");
    const rows = await panel.$$eval("[data-session-list] > *", (els) => els.map((e) => e.getAttribute("data-session-key") ?? `${e.getAttribute("data-group")}: ${e.textContent}`));
    expect(rows).toEqual(["tickets: Ticket Workspaces · app", wsRunKey, "chats: Chats", "hc:t5"]);
    await shot("session-picker-groups", "light");
    // Keyboard: down to the chat, back up to the ticket's agent, Enter picks it.
    await panel.focus("[data-session-search]");
    await panel.keyboard.press("ArrowDown");
    await until("the chat highlighted", async () => (await panel.getAttribute('[data-session-key="hc:t5"]', "data-active")) === "true");
    await panel.keyboard.press("ArrowUp");
    await until("the ticket's agent highlighted", async () => (await panel.getAttribute(`[data-session-key="${wsRunKey}"]`, "data-active")) === "true");
    await panel.keyboard.press("Enter");
    await until("the menu to close", () => panel.isHidden("[data-session-menu]"));
    await until("the ticket's agent picked", async () => (await panel.getAttribute("[data-session-trigger]", "title"))?.includes(ticket.slug));
    // A search narrows to its group; Escape closes it.
    await panel.click("[data-session-trigger]");
    await panel.fill("[data-session-search]", "chats");
    await until("Chats alone", async () => (await panel.$$eval(".session-group-label", (els) => els.map((e) => e.textContent))).join() === "Chats");
    await panel.keyboard.press("Escape");
    await until("the menu to close", () => panel.isHidden("[data-session-menu]"));

    // ↗ opens the full-tab workspace (chrome-extension://<id>/app.html) on what the panel is on, never the hub's site;
    // the one app tab is reused, moved to the new place, on every later click.
    // Not new URL().origin: a chrome-extension:// URL's origin reads as "null".
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const appUrl = (hash: string) => `${extOrigin}/app.html${hash}`;
    const appPages = () => context.pages().filter((p) => p.url().startsWith(`${extOrigin}/app.html`));
    let full: Page | null = null;
    const openFullTab = async (hash: string): Promise<Page> => {
      await panel.bringToFront();
      const opened = full ? null : context.waitForEvent("page");
      await panel.click("[data-open-full-tab]");
      if (opened) {
        full = await opened;
        await full.waitForLoadState("domcontentloaded");
      }
      await until(`the full tab at ${hash}`, () => full!.url() === appUrl(hash));
      expect(appPages()).toHaveLength(1);
      return full!;
    };
    expect(await panel.isVisible("[data-open-full-tab]")).toBe(true);
    expect(await panel.getAttribute("[data-open-full-tab]", "aria-label")).toBe("Open full-screen workspace in tab");
    // On the ticket's agent (any tab): its ticket, read live through the background worker.
    await panel.click('[data-workspace-tab="threads"]');
    const app = await openFullTab(`#/ticket/${ticket.slug}`);
    await until("the full tab to connect", async () => (await app.getAttribute("[data-app-conn]", "data-state")) === "connected");
    await until("the ticket in the full tab", () => app.$(`.sv-ticket[data-slug="${ticket.slug}"] .td-title`));
    expect(await app.textContent(".td-title")).toBe("Weekly planner polish");
    expect(await app.textContent(".sv-back")).toContain("Back to Sea");
    await until("its title", async () => (await app.title()) === `${ticket.slug} · cuddy`);
    // ↗ again on the same place: the same page brought forward, not loaded again.
    await app.evaluate(() => ((window as unknown as { e2eMark?: number }).e2eMark = 1));
    await openFullTab(`#/ticket/${ticket.slug}`);
    expect(await app.evaluate(() => (window as unknown as { e2eMark?: number }).e2eMark)).toBe(1);
    // The Ticket pane on its project: the same tab, moved to the project.
    await panel.bringToFront();
    await panel.click('[data-workspace-tab="ticket"]');
    await until("the workspace ticket root", () => panel.$(`.sv-ticket[data-slug="${ticket.slug}"]`));
    await panel.click('.td-project[data-sv-project="app"]');
    await until("app's tickets", () => panel.$(".pd-row"));
    await openFullTab("#/project/app");
    await until("the project in the full tab", () => app.$('.sv-project[data-project="app"] .pd-row'));
    expect(await selected("ticket")).toBe("true");
    await panel.bringToFront();
    await panel.click(".sv-back");

    // Reloaded, the panel reopens on the tab he left: Ticket (this tab's session is on one), then Tasks.
    await panel.reload();
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await until("Ticket restored", async () => (await selected("ticket")) === "true");
    await until("its ticket shown", () => panel.$(`.sv-ticket[data-slug="${ticket.slug}"]`));
    await panel.click('[data-workspace-tab="threads"]');
    await panel.reload();
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await until("Tasks restored", async () => (await selected("threads")) === "true");
    await panel.waitForSelector("[data-threads-pane]:not([hidden])");

    // On the chat, no ticket: the Sea; and a saved Ticket tab falls back to Terminal for it.
    await panel.click('[data-workspace-tab="ticket"]');
    await panel.click("[data-session-trigger]");
    await panel.click('[data-session-key="hc:t5"]');
    await until("Terminal, the chat having no ticket", async () => (await selected("terminal")) === "true");
    await openFullTab("#/sea");
    await until("the Sea in the full tab", () => app.$(".sv-summary"));
    await panel.reload();
    await until("the panel to reconnect", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    await until("Terminal for a saved Ticket with no ticket here", async () => (await selected("terminal")) === "true");
    expect(await panel.isHidden('[data-workspace-tab="ticket"]')).toBe(true);
    await shot("header-full-tab", "light");
  }, 120_000);

  test("the full tab (app.html): the Sea at full width with its projects two abreast, drilling down and back with the browser's Back and Forward, Insights, Settings, a malformed hash, and Attach", async () => {
    // Not new URL().origin: a chrome-extension:// URL's origin reads as "null".
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const app = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    expect(app).toBeTruthy();
    const hash = () => app.evaluate(() => location.hash);
    // A second project with tickets on the route, so the portfolio has cards to set two abreast.
    registerProject("payroll-api", join(scratch, "payroll-api"));
    const claims = createTicket({ project: "payroll-api", title: "Claims inbox triage", status: "blocked" });
    createTicket({ project: "payroll-api", title: "Export claims to CSV", status: "inbox" });
    await app.bringToFront();
    await app.setViewportSize({ width: 1280, height: 820 });
    await until("two project cards", async () => (await app.$$(".proj-card")).length >= 2);
    expect(await hash()).toBe("#/sea");
    expect(await app.getAttribute('[data-app-tab="sea"]', "aria-current")).toBe("page");
    expect(await app.textContent("[data-app-hub-badge]")).toBe(`127.0.0.1:${hub.port}`);
    // Full width, not a stretched sidebar: two cards side by side in a column no wider than 1120px.
    const cards = await app.$$eval(".proj-card", (els) => els.slice(0, 2).map((e) => e.getBoundingClientRect().toJSON() as DOMRect));
    expect(Math.abs(cards[0]!.top - cards[1]!.top)).toBeLessThan(2);
    expect(cards[1]!.left).toBeGreaterThan(cards[0]!.right);
    const column = await app.$eval(".sv-body", (e) => e.getBoundingClientRect().width);
    expect(column).toBeGreaterThan(900);
    expect(column).toBeLessThanOrEqual(1120 + 2 * 40);
    expect(await app.textContent(".sv-tier-live")).toContain("Live now");
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-sea.png") });

    // A project, then a ticket: each pushes its hash; the browser's Back and Forward walk them, the Sea following.
    await app.click('.proj-name [data-sv-project="payroll-api"]');
    await until("payroll-api's tickets", () => app.$(`.pd-row[data-sv-ticket="${claims.slug}"]`));
    expect(await hash()).toBe("#/project/payroll-api");
    await app.click(`.pd-row[data-sv-ticket="${claims.slug}"]`);
    await until("the ticket", () => app.$(`.sv-ticket[data-slug="${claims.slug}"]`));
    expect(await hash()).toBe(`#/ticket/${claims.slug}`);
    expect(await app.textContent(".sv-back")).toContain("Back to payroll-api");
    await app.goBack();
    await until("Back to the project", () => app.$('.sv-project[data-project="payroll-api"]'));
    expect(await hash()).toBe("#/project/payroll-api");
    await app.goBack();
    await until("Back to the Sea", () => app.$(".sv-summary"));
    expect(await hash()).toBe("#/sea");
    expect(await app.isHidden(".sv-backbar")).toBe(true);
    await app.goForward();
    await until("Forward to the project", () => app.$('.sv-project[data-project="payroll-api"]'));
    await app.goForward();
    await until("Forward to the ticket", () => app.$(`.sv-ticket[data-slug="${claims.slug}"]`));
    // The Back bar is a move of its own: it pushes the place it goes to.
    await app.click(".sv-back");
    await until("the bar's Back", () => app.$('.sv-project[data-project="payroll-api"]'));
    expect(await hash()).toBe("#/project/payroll-api");

    // The workspace's own ticket, whole, for the screenshot.
    await app.evaluate((slug) => (location.hash = `#/ticket/${slug}`), ticket.slug);
    await until("the workspace's ticket", () => app.$(`.sv-ticket[data-slug="${ticket.slug}"] .td-mine`));
    await until("its description read", () => app.$(".td-desc-body"));
    expect(await app.textContent(".sv-back")).toContain("Back to payroll-api");
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-ticket.png") });

    // Insights, read from the hub. Settings: the hub, read-only. Back returns between them.
    await app.click('[data-app-tab="insights"]');
    await until("Insights", () => app.$('[data-app-view="insights"] .ins-kpis'));
    expect(await hash()).toBe("#/insights");
    expect(await app.isHidden("[data-app-sea]")).toBe(true);
    expect(await app.textContent('[data-app-view="insights"] h1')).toBe("How the work went");
    await app.click('[data-app-tab="settings"]');
    await until("Settings", () => app.$('[data-app-view="settings"]'));
    expect(await app.textContent("[data-app-hub]")).toBe(`http://127.0.0.1:${hub.port}`);
    expect(await app.textContent('[data-app-view="settings"] .app-status')).toContain("Connected");
    expect(await app.getAttribute('[data-app-tab="settings"]', "aria-current")).toBe("page");
    expect(await app.title()).toBe("Settings · cuddy");
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-settings.png") });
    await app.goBack();
    await until("Insights again", () => app.$('[data-app-view="insights"]'));
    await app.goBack();
    await until("the ticket again", async () => (await app.isVisible("[data-app-sea]")) && app.$(`.sv-ticket[data-slug="${ticket.slug}"]`));

    // A hash that names nothing, or script, reads as the Sea, and the address bar says so.
    for (const bad of ["#/ticket/%E0%A4%A", "#javascript:alert(1)", "#/project/..%2F..%2Fetc", "#/nowhere"]) {
      await app.evaluate((h) => (location.hash = h), bad);
      await until(`${bad} to read as the Sea`, async () => (await hash()) === "#/sea" && app.$(".sv-summary"));
    }

    // Attach on the Sea picks the session for the Side Panel (SESSION_SELECT) and says so.
    const chat = `.sv-live[data-sv-key="${wsRunKey}"] [data-sv-attach="${wsRunKey}"]`;
    await until("workspace run's Attach", () => app.$(chat));
    await app.click(chat);
    await until("the attach confirmed", async () => /^Attached /.test((await app.textContent("[data-toast]")) ?? ""));
    await until("workspace run marked Attached", () => app.$(`.sv-live[data-sv-key="${wsRunKey}"] .sv-attached`));
    expect(await worker.evaluate(async () => (await chrome.storage.local.get(["cuddy_selected_session"])).cuddy_selected_session)).toBe(wsRunKey);
  }, 120_000);

  test("the full tab's Insights, live from the hub: 7, 30 and 90 days, tool-call recording turned on and off, a project excluded, the two-step Delete; and a ticket's Timeline unfolded", async () => {
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const app = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    const dialogs: string[] = [];
    app.on("dialog", (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    const MIN = 60_000;
    const DAY = 24 * 60 * MIN;
    const now = Date.now();
    // The workspace's ticket: temporarily end the live workspace run so we can seed three historical ended runs
    // (today with two stops, 10d back, 40d back), then resume the live workspace run for later tests.
    const ws0 = getWorkspaceByTicketId(ticket.id)!;
    endRun(wsRunId, "exited", now - 4 * 60 * MIN);
    const runAt = (at: number, minutes: number) => endRun(createRun({ ticket_id: ticket.id, project: "app", folder: scratch, harness: "claude", terminal_backend: "hc", launch_id: null, trust: "auto", started_by: "agent", started_at: at }).id, "exited", at + minutes * MIN);
    const today = runAt(now - 3 * 60 * MIN, 120);
    for (const [from, to, blockedKind] of [[20, 38, "permission"], [60, 71, "question"]] as const) {
      appendEvent({ kind: "run.blocked", actor: "daemon", project: "app", ticket_id: ticket.id, run_id: today.id, at: today.started_at + from * MIN, data: { blockedKind } });
      appendEvent({ kind: "run.unblocked", actor: "daemon", project: "app", ticket_id: ticket.id, run_id: today.id, at: today.started_at + to * MIN, data: {} });
    }
    runAt(now - 10 * DAY, 30);
    runAt(now - 40 * DAY, 30);
    const resumedRun = createRun({
      ticket_id: ticket.id,
      workspace_uid: ws0.uid,
      project: "app",
      folder: ws0.dir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t4",
      launch_id: "launch-ws-e2e-resumed",
      trust: "auto",
      started_by: "you",
    });
    wsRunId = resumedRun.id;
    wsRunKey = `run:${resumedRun.id}`;

    const settled = () => until("the read to land", () => app.$('[data-app-view="insights"]:not([aria-busy]) .ins-kpis'));
    const runs = async () => Number(await app.textContent('[data-kpi="runs"] .ins-kpi-n'));
    const toastSays = (text: string) => until(`the toast "${text}"`, async () => (await app.textContent("[data-toast]")) === text && !(await app.isHidden("[data-toast]")));

    await app.bringToFront();
    await app.evaluate(() => (location.hash = "#/insights"));
    await settled();
    expect(await app.getAttribute('[data-ins-range="30"]', "aria-pressed")).toBe("true");
    // Read live: today's two stops and their kinds, counted.
    expect(await app.textContent('[data-kpi="blocked"] .ins-kpi-u')).toBe("2 stops for you");
    expect(await app.$$eval(".ins-attention tbody th", (ths) => ths.map((t) => t.textContent))).toEqual(expect.arrayContaining(["permission", "question", "app"]));
    const in30 = await runs();

    // The range: each button reads its own window — ten days back is out of 7, forty is in 90 only.
    await app.click('[data-ins-range="7"]');
    await settled();
    expect(await app.getAttribute('[data-ins-range="7"]', "aria-pressed")).toBe("true");
    expect(await app.textContent(".ins-scope")).toContain("Last 7 days");
    expect(await runs()).toBe(in30 - 1);
    await app.click('[data-ins-range="90"]');
    await settled();
    expect(await runs()).toBe(in30 + 1);
    await app.click('[data-ins-range="30"]');
    await settled();
    expect(await runs()).toBe(in30);

    // Recording: off by default, and nothing is recorded while it is.
    expect(await app.isChecked("[data-ins-enabled]")).toBe(false);
    expect(await app.textContent('[data-cov="tools"]')).toBe("Tool calls: Off");
    expect(recordToolCall({ surface: "mcp", tool: "task_update", ok: true, code: null, field: null, durationMs: 12 })).toBe(false);
    // Keyboard toggle preserves focus across the disabled saving redraw and follow-up refresh.
    await app.focus("[data-ins-enabled]");
    await app.keyboard.press("Space");
    await toastSays("Tool-call recording is on.");
    await until("the badge On", () => app.$('[data-cov="tools"].is-on'));
    await settled();
    expect(await app.evaluate(() => document.activeElement?.hasAttribute("data-ins-enabled"))).toBe(true);
    expect(telemetrySettings().enabled).toBe(true);
    expect(await app.isChecked("[data-ins-enabled]")).toBe(true);

    // Recorded now; holding pointer down on 7d while a Refresh lands never swallows the click.
    for (const ok of [false, false, true]) expect(recordToolCall({ surface: "mcp", tool: "task_update", ok, code: ok ? null : "TASK_NOT_FOUND", field: ok ? null : "taskId", durationMs: 40, project: "app" })).toBe(true);
    const box7 = (await app.locator('[data-ins-range="7"]').boundingBox())!;
    await app.click("[data-ins-refresh]");
    await app.mouse.move(box7.x + box7.width / 2, box7.y + box7.height / 2);
    await app.mouse.down();
    await new Promise((r) => setTimeout(r, 150));
    await app.mouse.up();
    await until("7d selected after pointer release", async () => (await app.getAttribute('[data-ins-range="7"]', "aria-pressed")) === "true");
    await settled();
    await app.click('[data-ins-range="30"]');
    await until("three calls stored", async () => (await app.textContent("[data-ins-clear]"))?.trim() === "Delete collected metrics (3)");
    await settled();
    expect(await app.textContent(".ins-tools-table tbody tr")).toContain("TASK_NOT_FOUND on taskId");
    expect(await app.textContent('[data-kpi="tools"] .ins-kpi-u')).toBe("Refused 67%");

    // A project excluded via keyboard Space: saved to config.yaml, keeps focus across saving, and its own view says its calls aren't recorded.
    await app.focus('[data-ins-exclude="payroll-api"]');
    await app.keyboard.press("Space");
    await toastSays("payroll-api is never recorded.");
    await until("payroll-api excluded", async () => (await app.isChecked('[data-ins-exclude="payroll-api"]')) && !(await app.isDisabled('[data-ins-exclude="payroll-api"]')));
    await settled();
    expect(await app.evaluate(() => document.activeElement?.getAttribute("data-ins-exclude"))).toBe("payroll-api");
    expect(telemetrySettings().excludedProjects).toEqual(["payroll-api"]);
    await app.selectOption("[data-ins-project]", "payroll-api");
    await settled();
    expect(await app.textContent('[data-cov="tools"]')).toBe("Tool calls: Excluded for payroll-api");
    expect(await app.getAttribute(".ins-tools [data-ins-tools-empty]", "data-ins-tools-empty")).toBe("excluded");
    await app.click('[data-ins-exclude="payroll-api"]');
    await toastSays("payroll-api is no longer excluded.");
    await until("payroll-api recorded again", async () => (await app.textContent('[data-cov="tools"]')) === "Tool calls: On");
    expect(telemetrySettings().excludedProjects).toEqual([]);
    await app.selectOption("[data-ins-project]", "");
    await settled();

    // Delete collected metrics: a second, inline step; Cancel leaves them; confirming deletes every one.
    await app.click("[data-ins-clear]");
    await until("the confirm", () => app.$("[data-ins-clear-confirm]"));
    expect(await app.textContent(".ins-confirm")).toContain("Delete all 3 tool calls recorded on this machine?");
    expect(await app.evaluate(() => document.activeElement?.hasAttribute("data-ins-clear-cancel"))).toBe(true);
    await app.click("[data-ins-clear-cancel]");
    await until("the confirm gone", async () => !(await app.$("[data-ins-clear-confirm]")));
    expect((getDb().query("SELECT COUNT(*) AS n FROM tool_calls").get() as { n: number }).n).toBe(3);
    await app.click("[data-ins-clear]");
    await app.click("[data-ins-clear-confirm]");
    await toastSays("Deleted 3 tool calls.");
    await until("nothing stored", async () => (await app.textContent("[data-ins-clear]"))?.trim() === "Delete collected metrics (0)" && (await app.isDisabled("[data-ins-clear]")));
    expect((getDb().query("SELECT COUNT(*) AS n FROM tool_calls").get() as { n: number }).n).toBe(0);
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-insights.png") });

    // Off again: saved, and recording stops.
    await app.click("[data-ins-enabled]");
    await toastSays("Tool-call recording is off.");
    await until("the badge Off", async () => (await app.textContent('[data-cov="tools"]')) === "Tool calls: Off");
    expect(telemetrySettings().enabled).toBe(false);
    expect(recordToolCall({ surface: "cli", tool: "ticket", ok: true, code: null, field: null, durationMs: 5 })).toBe(false);
    // Never the browser's own confirm, which an extension page can't rely on.
    expect(dialogs).toEqual([]);

    // The ticket's Timeline: folded and unread until unfolded, then its runs, stops, loop, tasks and triage on one axis.
    await app.evaluate((slug) => (location.hash = `#/ticket/${slug}`), ticket.slug);
    await until("the ticket", () => app.$(`.sv-ticket[data-slug="${ticket.slug}"] [data-td-timeline]`));
    expect(await app.$eval("[data-td-timeline]", (d) => (d as HTMLDetailsElement).open)).toBe(false);
    expect(await app.$$(".tl-item")).toHaveLength(0);
    // Keyboard Enter expands Timeline and keeps focus on <summary> across loading and loaded redraws so Enter collapses it again.
    await app.focus(".td-timeline > summary");
    await app.keyboard.press("Enter");
    await until("the timeline read", () => app.$('.tl-item[data-kind="blocked"]'));
    expect(await app.evaluate(() => document.activeElement?.matches("[data-td-timeline] > summary"))).toBe(true);
    const kinds = await app.$$eval(".tl-item", (lis) => [...new Set(lis.map((li) => li.getAttribute("data-kind")))]);
    expect(kinds).toEqual(expect.arrayContaining(["run", "blocked", "loop", "task", "annotation"]));
    expect(await app.$$eval('.tl-item[data-kind="blocked"] .tl-span', (s) => s.map((x) => x.textContent))).toEqual(["18 min", "11 min"]);
    expect(await app.$$eval('.tl-item[data-kind="blocked"] .tl-label', (s) => s.map((x) => x.textContent))).toEqual(["Stopped for you (permission)", "Stopped for you (question)"]);
    expect(await app.textContent('[data-td-timeline] summary .sv-tier-meta')).toMatch(/^\d+ events$/);
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-ticket-timeline.png") });
    await app.keyboard.press("Enter");
    await until("timeline collapsed again by keyboard", async () => !(await app.$eval("[data-td-timeline]", (d) => (d as HTMLDetailsElement).open)));
  }, 120_000);

  test("untracked hc:t5 adopts via Harness Configuration popover (with Notify-on-Attach opt-out/blocked/idle, ZERO Tasks CLI banner, ZERO toolbar Turn-into-ticket), reattaches detached draft, promotes via popover into app, then gets a workspace", async () => {
    const sentBefore = sends().length;
    // The Tasks tab's bar: the hidden Ticket pane keeps its own copy of a ticket's bar, redrawn only while it shows.
    const inBar = (selector: string) => `[data-ticket-bar] ${selector}`;
    // A tab of no workspace, so the Tasks tab is gated by the picked chat's harness status.
    await openAppWindow(`http://${PUBLIC_HOST}:${portOf(elsewhere)}/api`);
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector('[data-session-key="hc:t5"]');
    await pressInPanel('[data-session-key="hc:t5"]');

    // Untracked agent terminal: compact icon-only Harness: Off button in subbar, Tasks & Ticket tabs hidden, view on Terminal.
    await until("Harness: Off icon button shown", async () => (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off");
    expect(await panel.getAttribute("[data-harness-toggle]", "aria-label")).toBe("Harness: Off");
    expect(await panel.getAttribute("[data-harness-toggle]", "title")).toBe("Harness: Off — click to configure");
    expect((await panel.textContent("[data-harness-toggle]"))?.trim()).toBe("");
    const offBox = await panel.locator("[data-harness-toggle]").boundingBox();
    expect(offBox && offBox.width).toBeLessThanOrEqual(30);
    expect(await panel.isHidden('[data-workspace-tab="threads"]')).toBe(true);
    expect(await panel.isHidden('[data-workspace-tab="ticket"]')).toBe(true);
    expect(await panel.getAttribute('[data-workspace-tab="terminal"]', "aria-selected")).toBe("true");
    await harnessShot("01-harness-off-icon-subbar.png");

    // Clicking Harness: Off opens the anchored Harness Configuration popover with plain-English CLI readiness, 4 feature switches, non-invasive guarantee, optional first task, and Notify-on-Attach checkbox checked by default.
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="off"]');
    expect(await panel.textContent(".hm-title")).toBe("Harness configuration");
    expect(await panel.textContent("[data-harness-status-pill]")).toBe("Off");
    expect(await panel.textContent("[data-readiness='cli'] .hm-readiness-badge")).toBe("CLI mode");
    expect(await panel.textContent("[data-readiness='cli'] .hm-readiness-inline")).toBe("No restart needed — agent uses cuddy commands");
    expect(await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")).toBe("true");
    expect(await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")).toBe("false");
    expect(await panel.getAttribute('[data-harness-feature="telemetry"]', "aria-checked")).toBe("true");
    expect(await panel.getAttribute("[data-harness-browser-access]", "aria-checked")).toBe("false");
    expect(await panel.textContent(".hm-guarantee")).toContain("Never edits your global Claude, Codex, Antigravity, or Pi config files. Never kills or restarts this terminal.");
    expect(await panel.getAttribute("[data-harness-first-task]", "placeholder")).toBe("Optional first task…");
    expect(await panel.isVisible("[data-harness-brief-on-attach]")).toBe(true);
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(true);
    expect(await panel.textContent(".hm-brief-opt")).toContain("Tell agent about enabled tools on attach");
    await harnessShot("02-enable-modal-clean.png");
    await harnessConfigShot("01-popover-off-400.png", 400);
    await tasksCleanupShot("01-popover-off-notify-on-attach.png", 400);

    // Click-outside dismisses the anchored popover cleanly; clicking toggle reopens it.
    await panel.mouse.click(24, 50);
    await until("popover closed on click-outside", async () => (await panel.$("[data-harness-dialog]")) === null);
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="off"]');

    // Periodic sessions.updated redraws must NOT clobber the open popover, wipe typed text in first-task input, or re-check Notify-on-Attach.
    await panel.fill("[data-harness-first-task]", "Ship the styles");
    await panel.uncheck("[data-harness-brief-on-attach]");
    standins.setHcStatus("t4", { state: "working", app: "claude-code", msg: "Running check while modal open" });
    await Bun.sleep(450);
    expect(await panel.isVisible('[data-harness-dialog][data-status="off"]')).toBe(true);
    expect(await panel.inputValue("[data-harness-first-task]")).toBe("Ship the styles");
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(false);

    // Structural popover redraw (toggling Dev Loop ON then OFF) must preserve the unchecked Notify-on-Attach box.
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop toggled ON in off popover", async () => (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "true");
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(false);
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop toggled OFF in off popover", async () => (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "false");
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(false);

    // Tab / Shift+Tab stays strictly trapped inside the open popover (never leaking to xterm behind it).
    await panel.focus("[data-harness-first-task]");
    for (let i = 0; i < 9; i++) {
      await panel.keyboard.press("Tab");
      const inDialog = await panel.evaluate(() => Boolean(document.activeElement?.closest("[data-harness-dialog]")));
      expect(inDialog).toBe(true);
    }
    for (let i = 0; i < 8; i++) {
      await panel.keyboard.press("Shift+Tab");
      const inDialog = await panel.evaluate(() => Boolean(document.activeElement?.closest("[data-harness-dialog]")));
      expect(inDialog).toBe(true);
    }

    // Confirm Attach harness with Notify-on-Attach UNCHECKED -> adopts with first task and ZERO terminal sends!
    await pressInPanel("[data-harness-confirm-enable]");
    const run = await until("adopted run for hc:t5", async () =>
      (await panel.$("[data-harness-dialog]")) === null ? liveRunInTerminal("hc", { machine: null, id: "t5" }) : null,
    ).catch(async (err) => {
      throw new Error(`${(err as Error).message} (the panel says: ${await toast()})`);
    });
    const made = getTicketById(run.ticket_id)!;
    const slug = made.slug;
    expect(made).toMatchObject({ draft: true, project: "chat" });
    expect(run.ticket_id).toBe(made.id);
    expect(listTasks({ ticketSlug: slug }).map((t) => [t.title, t.source])).toEqual([["Ship the styles", "human"]]);
    expect(sends().slice(sentBefore)).toEqual([]);

    // The panel followed the chat from hc:t5 to its run: clean Tasks tab with ZERO CLI banner, ZERO toolbar Turn-into-ticket, and ZERO backing draft leakage!
    await until("the pick to follow the run", async () => (await worker.evaluate(async () => (await chrome.storage.local.get(["cuddy_selected_session"])).cuddy_selected_session)) === `run:${run.id}`);
    await until("Harness: On icon button", async () => (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on");
    expect(await panel.getAttribute("[data-harness-toggle]", "aria-label")).toBe("Harness: On");
    expect(await panel.isVisible('[data-workspace-tab="threads"]')).toBe(true);
    expect(await panel.getAttribute('[data-workspace-tab="threads"]', "aria-selected")).toBe("true");
    // Backing draft ticket is COMPLETELY hidden, with ZERO CLI banner and ZERO toolbar Turn-into-ticket button!
    expect(await panel.isHidden('[data-workspace-tab="ticket"]')).toBe(true);
    expect(await panel.isHidden("[data-ws-banner]")).toBe(true);
    expect(await panel.isHidden("[data-ticket-bar]")).toBe(true);
    expect(await panel.isHidden("[data-now-strip]")).toBe(true);
    expect(await panel.isHidden("[data-loop-strip]")).toBe(true);
    expect(await panel.$("[data-cli-brief]")).toBeNull();
    expect(await panel.$("[data-cli-brief-strip]")).toBeNull();
    expect(await panel.$("[data-turn-into-ticket]")).toBeNull();
    expect(await panel.getAttribute("[data-session-trigger]", "title")).not.toContain(slug);
    expect((await toast()) ?? "").toBe("Harness attached, with your first task.");
    expect((await toast()) ?? "").not.toContain(slug);

    await panel.waitForSelector(`[data-task-section=human] >> text=Ship the styles`);
    expect(await panel.textContent('[data-task-section="human"] .tb-head')).toBe("Tasks");
    // Tasks tab counter reflects the active open tasks (1).
    await until("Tasks tab badge updates to 1", async () => (await panel.textContent("[data-thread-count]"))?.trim() === "1");
    // His keys go on adding tasks on the new board.
    await until("focus on + Add task", () => panel.evaluate(() => document.activeElement?.getAttribute("data-task-input") === "add"));
    await harnessShot("03-tasks-clean-adopted-chat.png");
    await tasksCleanupShot("02-tasks-clean-no-banner-no-toolbar-btn.png", 400);
    if (SHOTS) await panel.screenshot({ path: join(SHOTS, "sidepanel-draft-bar.png") });

    // Adopted backing draft stays under "Chats" (NOT "Ticket Workspaces · chat") with no ticket badge in Session Picker.
    const draftRunKey = `run:${liveRunInTerminal("hc", { machine: null, id: "t5" })!.id}`;
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector("[data-session-menu]:not([hidden])");
    const draftPickerRows = await panel.$$eval("[data-session-list] > *", (els) =>
      els.map((e) => e.getAttribute("data-session-key") ?? `${e.getAttribute("data-group")}: ${e.textContent}`),
    );
    expect(draftPickerRows).not.toContain("tickets: Ticket Workspaces · chat");
    const chatsIdx = draftPickerRows.indexOf("chats: Chats");
    expect(chatsIdx).toBeGreaterThanOrEqual(0);
    expect(draftPickerRows.indexOf(draftRunKey)).toBeGreaterThan(chatsIdx);
    expect(await panel.$(`[data-session-key="${draftRunKey}"] .ticket-badge`)).toBeNull();
    await panel.keyboard.press("Escape");
    await until("session menu closed", () => panel.isHidden("[data-session-menu]"));

    // Adopted Harness Configuration popover: zero backing draft chip, 4 live switches, Tell agent / Copy, clear Turn into ticket… row, and quiet Detach harness.
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    expect(await panel.$(".hm-ticket-chip")).toBeNull();
    expect(await panel.textContent("[data-harness-status-pill]")).toBe("Attached");
    expect(await panel.textContent(".hm-footer-note")).toBe("Terminal keeps running untouched; tasks stay saved.");
    expect(await panel.textContent("[data-harness-brief-send]")).toBe("Tell agent");
    expect(await panel.textContent("[data-harness-brief-copy]")).toBe("Copy");
    expect(await panel.textContent(".hm-escalate-copy")).toBe("Move this chat into a project backlog & unlock workspaces.");
    expect(await panel.isVisible("[data-harness-turn-into-ticket]")).toBe(true);
    await harnessShot("05-disable-modal-clean.png");
    await harnessConfigShot("02-popover-adopted-switches-400.png", 400);
    await harnessConfigShot("03-popover-adopted-360.png", 360);
    await tasksCleanupShot("04-popover-adopted-turn-into-ticket.png", 400);

    // Live Dev Loop toggle on adopted backing draft: popover stays open AND Dev Loop strip immediately appears behind it!
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop switched ON live while popover stays open", async () =>
      (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "true" &&
      (await panel.isVisible("[data-loop-strip]")),
    );
    await panel.keyboard.press("Escape");
    await until("popover closed to view adopted Dev Loop strip", async () => (await panel.$("[data-harness-dialog]")) === null);
    await harnessConfigShot("04-adopted-dev-loop-on-400.png", 400);

    // Reopen popover: test { tasks: false, loop: true } on adopted backing draft -> disables Annotate, hides Active/Resolved toolbar & badge, keeps Dev Loop strip visible!
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    expect(await panel.isDisabled("[data-picker-btn]")).toBe(false);
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("{ tasks: false, loop: true } disables Annotate, hides .threads-toolbar & badge, and keeps Dev Loop strip visible", async () =>
      (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "false" &&
      (await panel.isDisabled("[data-picker-btn]")) &&
      (await panel.isVisible('[data-workspace-tab="threads"]')) &&
      (await panel.isHidden("[data-thread-count]")) &&
      (await panel.isHidden("[data-threads-answered-dot]")) &&
      (await panel.isHidden(".threads-toolbar")) &&
      (await panel.isHidden('.threads-toolbar .seg-group[aria-label="Thread status"]')) &&
      (await panel.isVisible("[data-loop-strip]")) &&
      (await panel.isVisible("[data-tasks-feature-off]")),
    );
    expect(await panel.getAttribute("[data-picker-btn]", "title")).toBe(
      "Tasks & Pins are off for this session — enable them in Harness configuration to annotate.",
    );
    expect(await panel.getAttribute('[data-workspace-tab="threads"]', "title")).not.toContain("open task");

    // Re-enable Tasks & Pins -> Annotate re-enables, .threads-toolbar & badge restore cleanly!
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("Tasks & Pins ON restores Annotate, .threads-toolbar, status group, and badge", async () =>
      (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "true" &&
      !(await panel.isDisabled("[data-picker-btn]")) &&
      (await panel.isVisible("[data-thread-count]")) &&
      (await panel.isVisible(".threads-toolbar")) &&
      (await panel.isVisible('.threads-toolbar .seg-group[aria-label="Thread status"]')),
    );

    // Turn Dev Loop OFF -> strip hides immediately!
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop switched OFF live and strip hidden", async () =>
      (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "false" &&
      (await panel.isHidden("[data-loop-strip]")),
    );

    // Live Tasks & Pins OFF (with Dev Loop OFF) -> Tasks tab hides immediately, Annotate disables & falls back to Terminal; turning back ON restores Tasks & Annotate!
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("Tasks & Pins OFF hides Tasks tab, disables Annotate, and falls back to Terminal", async () =>
      (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "false" &&
      (await panel.isDisabled("[data-picker-btn]")) &&
      (await panel.isHidden('[data-workspace-tab="threads"]')) &&
      (await panel.getAttribute('[data-workspace-tab="terminal"]', "aria-selected")) === "true",
    );
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("Tasks & Pins ON restores Tasks tab and Annotate", async () =>
      (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "true" &&
      !(await panel.isDisabled("[data-picker-btn]")) &&
      (await panel.isVisible('[data-workspace-tab="threads"]')),
    );

    // Live Telemetry OFF -> caption updates to Paused and persists in SQLite runs.features_json!
    await pressInPanel('[data-harness-feature="telemetry"]');
    await until("Telemetry paused in UI and persisted in SQLite", async () => {
      const checked = await panel.getAttribute('[data-harness-feature="telemetry"]', "aria-checked");
      const text = await panel.textContent("[data-harness-dialog]");
      const live = liveRunInTerminal("hc", { machine: null, id: "t5" });
      return (
        checked === "false" &&
        Boolean(text?.includes("Paused for this session — excluded from Insights")) &&
        live?.features_json === JSON.stringify({ telemetry: false })
      );
    });

    // Turn into ticket… opens inline project picker inside popover; Escape closes picker only and returns focus.
    await pressInPanel("[data-harness-turn-into-ticket]");
    await panel.waitForSelector("[data-harness-promote-picker]");
    expect(await panel.evaluate(() => document.activeElement?.hasAttribute("data-harness-promote-project"))).toBe(true);
    await panel.keyboard.press("Escape");
    await until("popover promote picker closed while popover stays open", async () =>
      (await panel.$("[data-harness-promote-picker]")) === null && (await panel.$('[data-harness-dialog][data-status="adopted"]')) !== null,
    );
    expect(await panel.evaluate(() => document.activeElement?.hasAttribute("data-harness-turn-into-ticket"))).toBe(true);

    // Detach -> Re-attach with Notify-on-Attach CHECKED while t5 is blocked on a prompt:
    // reattaches exact same backing draft + persisted telemetry: false, and refuses without typing!
    await pressInPanel("[data-harness-confirm-disable]");
    await until("detached to Harness: Off", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off");
    expect((await toast()) ?? "").toBe("Harness detached — terminal keeps running untouched.");
    standins.setHcStatus("t5", { state: "blocked", kind: "permission", app: "antigravity", msg: "Allow running bash command?" });
    await until("t5 blocked state synced before attach", async () => (await panel.getAttribute("[data-session-dot]", "data-state")) === "blocked");
    const sendsBeforeBlockedAttach = sends().length;
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="off"]');
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(true);
    await pressInPanel("[data-harness-confirm-enable]");
    await until("reattached to Harness: On (blocked refusal)", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on");
    expect((await toast()) ?? "").toBe("Harness attached — agent is waiting on a prompt, so nothing was typed.");
    expect(sends().length).toBe(sendsBeforeBlockedAttach);
    const reattachedRun = liveRunInTerminal("hc", { machine: null, id: "t5" });
    expect(reattachedRun?.ticket_id).toBe(made.id);
    expect(reattachedRun?.features_json).toBe(JSON.stringify({ telemetry: false }));

    // Detach -> Re-attach with Notify-on-Attach CHECKED while t5 is idle:
    // attaches AND sends the CLI command guide in that single click!
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    await pressInPanel("[data-harness-confirm-disable]");
    await until("detached before idle notify-on-attach", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off");
    standins.setHcStatus("t5", { state: "idle", app: "antigravity" });
    await until("t5 idle before attach", async () => (await panel.getAttribute("[data-session-dot]", "data-state")) === "idle");
    const sendsBeforeIdleAttach = sends().length;
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="off"]');
    expect(await panel.isChecked("[data-harness-brief-on-attach]")).toBe(true);
    await pressInPanel("[data-harness-confirm-enable]");
    await until("reattached to Harness: On with brief sent", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on");
    expect((await toast()) ?? "").toBe("Harness attached and agent told.");
    expect(sends().length).toBe(sendsBeforeIdleAttach + 1);
    expect(sends().at(-1)?.to).toBe("t5");
    expect(sends().at(-1)?.sent).toContain(`cuddy task add "<title>" --ticket ${slug}`);

    // Detach a draft that had loop: true, reopen off popover, toggle Tasks & Pins OFF
    // (hiding [data-harness-brief-on-attach]), click Attach harness -> ZERO terminal sends even though reattached
    // draft inherits loop: true from its prior run!
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop ON before detach", async () => (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "true");
    await pressInPanel("[data-harness-confirm-disable]");
    await until("detached draft with loop: true", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off");
    const sendsBeforeHiddenBriefAttach = sends().length;
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="off"]');
    expect(await panel.isVisible("[data-harness-brief-on-attach]")).toBe(true);
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("Tasks & Pins OFF hides Notify-on-Attach checkbox", async () =>
      (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "false" &&
      (await panel.$("[data-harness-brief-on-attach]")) === null,
    );
    await pressInPanel("[data-harness-confirm-enable]");
    await until("reattached with hidden checkbox and zero terminal send", async () =>
      (await panel.$("[data-harness-dialog]")) === null &&
      (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on",
    );
    expect(sends().length).toBe(sendsBeforeHiddenBriefAttach);
    expect((await toast()) ?? "").toBe("Harness attached.");
    const reattachedWithLoopRun = liveRunInTerminal("hc", { machine: null, id: "t5" });
    expect(reattachedWithLoopRun?.features_json).toBe(JSON.stringify({ tasks: false, loop: true, telemetry: false }));

    // Restore Tasks ON, Dev Loop OFF, and Telemetry ON via popover, then promote backing draft into `app` SOLELY via Harness Configuration popover!
    await pressInPanel("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    await pressInPanel('[data-harness-feature="tasks"]');
    await until("Tasks restored ON", async () => (await panel.getAttribute('[data-harness-feature="tasks"]', "aria-checked")) === "true");
    await pressInPanel('[data-harness-feature="loop"]');
    await until("Dev Loop restored OFF", async () => (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "false");
    expect(await panel.getAttribute('[data-harness-feature="telemetry"]', "aria-checked")).toBe("false");
    await pressInPanel('[data-harness-feature="telemetry"]');
    await until("Telemetry restored ON", async () => (await panel.getAttribute('[data-harness-feature="telemetry"]', "aria-checked")) === "true");

    const sendsBeforePromote = sends().length;
    await pressInPanel("[data-harness-turn-into-ticket]");
    await panel.waitForSelector("[data-harness-promote-picker]");
    expect(await panel.$$eval("[data-harness-promote-project] option", (os) => os.map((o) => (o as HTMLOptionElement).value))).toEqual(["app", "notes", "payroll-api"]);
    await panel.selectOption("[data-harness-promote-project]", "app");
    await pressInPanel("[data-harness-promote-confirm]");
    await until("promoted into app", () => getTicketBySlug(slug)?.draft === false && getTicketBySlug(slug)?.project === "app");
    await until("its toast", async () => (await toast()) === `Promoted ${slug} to app.`);
    await pressInPanel('[data-workspace-tab="threads"]');
    await panel.waitForSelector(`[data-task-section=human] >> text=Ship the styles`);
    // Promoted into a real ticket: Ticket tab, ws-banner, Dev Loop strip, and Give it a workspace unlock automatically!
    await until("Ticket tab unlocked", () => panel.isVisible('[data-workspace-tab="ticket"]'));
    expect(await panel.isVisible("[data-ws-banner]")).toBe(true);
    expect(await panel.textContent(".ws-banner-slug")).toBe(slug);
    expect(await panel.$("[data-turn-into-ticket]")).toBeNull();
    expect(await panel.isVisible("[data-loop-strip]")).toBe(true);
    await panel.waitForSelector(inBar("[data-ticket-workspace-create]"));
    expect(await panel.textContent(inBar(".draft-where"))).toBe("No workspace yet · app");

    // Once promoted, Session Picker moves the session into "Ticket Workspaces · app" with its ticket badge!
    const promotedRunKey = `run:${liveRunInTerminal("hc", { machine: null, id: "t5" })!.id}`;
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector("[data-session-menu]:not([hidden])");
    const promotedPickerRows = await panel.$$eval("[data-session-list] > *", (els) =>
      els.map((e) => e.getAttribute("data-session-key") ?? `${e.getAttribute("data-group")}: ${e.textContent}`),
    );
    const appGroupIdx = promotedPickerRows.indexOf("tickets: Ticket Workspaces · app");
    expect(appGroupIdx).toBeGreaterThanOrEqual(0);
    expect(promotedPickerRows.indexOf(promotedRunKey)).toBeGreaterThan(appGroupIdx);
    expect(await panel.textContent(`[data-session-key="${promotedRunKey}"] .ticket-badge`)).toBe(slug);
    await panel.keyboard.press("Escape");
    await until("session menu closed", () => panel.isHidden("[data-session-menu]"));

    // Clicking the newly unlocked Ticket tab opens the promoted ticket (not stale previous ticket root).
    await pressInPanel('[data-workspace-tab="ticket"]');
    await until("Ticket pane rooted on promoted ticket", () => panel.$(`.sv-ticket[data-slug="${slug}"]`));
    await pressInPanel('[data-workspace-tab="threads"]');
    await panel.waitForSelector(inBar("[data-ticket-workspace-create]"));

    // Give it a workspace: app's repo made a real one (a git repo with an origin), then the hub's workspace.create.
    const repo = join(scratch, "repo");
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "app");
    git("init", "-q", "--bare", "-b", "main", join(scratch, "app-remote.git"));
    git("remote", "add", "origin", join(scratch, "app-remote.git"));
    git("push", "-q", "-u", "origin", "main");
    await pressInPanel(inBar("[data-ticket-workspace-create]"));
    const ws = await until("its workspace", () => getWorkspaceByTicketId(made.id), 60_000).catch(async (err) => {
      throw new Error(`${(err as Error).message} (the panel says: ${await toast()})`);
    });
    expect(ws.project).toBe("app");
    await until("its toast", async () => (await toast()) === `Created workspace ${ws.branch}.`);
    await until("no workspace offered once it has one", async () => (await panel.$(inBar("[data-ticket-workspace-create]"))) === null);
    // Promoting and making its workspace typed nothing into the chat.
    expect(sends().slice(sendsBeforePromote)).toEqual([]);
  }, 120_000);

  test("the full tab's Settings switches new runs hc → tmux → hc from the keyboard: focus kept through the save, config.yaml written, the capability chips and the tmux note honest, the Side Panel's switch following", async () => {
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const app = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    await app.bringToFront();
    await app.evaluate(() => (location.hash = "#/settings"));
    await until("the backend switch", () => app.$('[data-backend-select="hc"][aria-pressed="true"]'));
    expect(await app.$('[data-app-view="settings"] [data-backend-note]')).toBeNull();
    expect(await app.textContent(".app-note")).toContain("can be switched right here too");
    const toastSays = (text: string) => until(`the toast "${text}"`, async () => (await app.textContent("[data-toast]")) === text && !(await app.isHidden("[data-toast]")));
    const focusedOn = () => app.evaluate(() => document.activeElement?.getAttribute("data-backend-select") ?? null);

    await app.focus('[data-backend-select="tmux"]');
    await app.keyboard.press("Enter");
    await toastSays("New runs start in tmux.");
    await until("tmux pressed", () => app.$('[data-backend-select="tmux"][aria-pressed="true"]:not([disabled])'));
    expect(await focusedOn()).toBe("tmux");
    expect(loadUserConfig().terminal_backend).toBe("tmux");
    expect(await app.getAttribute('[data-app-view="settings"] [data-cap="attach"]', "data-supported")).toBe("false");
    expect(await app.textContent('[data-app-view="settings"] [data-backend-note]')).toBe("New runs start in tmux; live terminal attach in the browser and remote machines need Herdr Core.");
    if (SHOTS) await app.screenshot({ path: join(SHOTS, "app-settings-backend.png") });
    // Every client was told: the Side Panel's Settings shows tmux chosen, with its note.
    // Also verify Side Panel Settings keyboard switching preserves focus on the exact button activated (hc), not the first button.
    await panel.bringToFront();
    if (await panel.isHidden("[data-settings-pane]")) await panel.click("[data-settings-toggle]");
    await until("the Side Panel's switch on tmux", () => panel.$('[data-backend-switch-host] [data-backend-select="tmux"][aria-pressed="true"]'));
    expect(await panel.isVisible("[data-backend-note]")).toBe(true);
    await panel.focus('[data-backend-switch-host] [data-backend-select="hc"]');
    await panel.keyboard.press("Enter");
    await until("Side Panel switched back to hc", () => panel.$('[data-backend-switch-host] [data-backend-select="hc"][aria-pressed="true"]:not([disabled])'));
    expect(await panel.evaluate(() => document.activeElement?.getAttribute("data-backend-select"))).toBe("hc");
    // Switch to tmux from Side Panel keyboard and confirm focus stays on tmux (not hc!).
    await panel.focus('[data-backend-switch-host] [data-backend-select="tmux"]');
    await panel.keyboard.press("Enter");
    await until("Side Panel switched to tmux", () => panel.$('[data-backend-switch-host] [data-backend-select="tmux"][aria-pressed="true"]:not([disabled])'));
    expect(await panel.evaluate(() => document.activeElement?.getAttribute("data-backend-select"))).toBe("tmux");
    await panel.click("[data-settings-toggle]");

    // And back, by the same keys: Herdr Core, its chips, no note.
    await app.bringToFront();
    await app.focus('[data-backend-select="hc"]');
    await app.keyboard.press("Enter");
    await toastSays("New runs start in Herdr Core.");
    await until("hc pressed", () => app.$('[data-backend-select="hc"][aria-pressed="true"]:not([disabled])'));
    expect(await focusedOn()).toBe("hc");
    expect(loadUserConfig().terminal_backend).toBe("hc");
    expect(await app.getAttribute('[data-app-view="settings"] [data-cap="attach"]', "data-supported")).toBe("true");
    expect(await app.$('[data-app-view="settings"] [data-backend-note]')).toBeNull();
  }, 120_000);

  test("CLI Tell agent inside popover (blocked refusal + idle send), Detach harness, Workspace popover + 360px subbar check, and + New terminal Enable cuddy harness checkbox", async () => {
    await panel.bringToFront();
    if (!(await panel.isHidden("[data-settings-pane]"))) await panel.click("[data-settings-toggle]");
    await until("Tasks tab visible on adopted t5", () => panel.isVisible('[data-workspace-tab="threads"]'));
    await panel.click('[data-workspace-tab="threads"]');
    await panel.waitForSelector(".ws-banner-slug");
    expect(await panel.$("[data-cli-brief]")).toBeNull();
    expect(await panel.$("[data-cli-brief-strip]")).toBeNull();
    expect(await panel.$("[data-turn-into-ticket]")).toBeNull();
    const adoptedSlug = (await panel.textContent(".ws-banner-slug"))!.trim();
    expect(adoptedSlug).toBeTruthy();

    const assertSubbarNoOverlap = async (label: string, widths: readonly number[] = [360, 400, 420, 460], shotByWidth?: Record<number, string>) => {
      const prevSize = panel.viewportSize() ?? { width: 460, height: 960 };
      try {
        for (const width of widths) {
          await panel.setViewportSize({ width, height: 760 });
          await Bun.sleep(60);
          const m = await panel.$eval(".subbar", (el) => {
            const subRect = el.getBoundingClientRect();
            const tabs = Array.from(el.querySelectorAll(".ws-tabs button")).filter(
              (b) => !(b as HTMLElement).hidden && b.getBoundingClientRect().width > 0,
            );
            const rightEl = el.querySelector(".subbar-right")!;
            const rightRect = rightEl.getBoundingClientRect();
            const rightBtns = Array.from(rightEl.querySelectorAll("button")).filter(
              (b) => !(b as HTMLElement).hidden && b.getBoundingClientRect().width > 0,
            );
            const allBtns = [...tabs, ...rightBtns];
            const lastVisibleTabRight = tabs.length > 0 ? Math.max(...tabs.map((b) => b.getBoundingClientRect().right)) : 0;
            const maxRight = Math.max(...allBtns.map((b) => b.getBoundingClientRect().right));
            const maxHeight = Math.max(...allBtns.map((b) => b.getBoundingClientRect().height));
            const anyClipped = allBtns.some((b) => {
              const r = b.getBoundingClientRect();
              return r.width < 12 || r.height < 16 || r.left < subRect.left - 1 || r.right > subRect.right + 1;
            });
            const pairOverlap = (list: Element[]) =>
              list.slice(1).some((b, i) => list[i]!.getBoundingClientRect().right > b.getBoundingClientRect().left + 0.5);
            return {
              width: window.innerWidth,
              clientWidth: el.clientWidth,
              scrollWidth: el.scrollWidth,
              subLeft: subRect.left,
              subRight: subRect.right,
              lastVisibleTabRight,
              subbarRightLeft: rightRect.left,
              maxRight,
              maxHeight,
              anyClipped,
              tabsOverlap: pairOverlap(tabs),
              rightOverlap: pairOverlap(rightBtns),
              tabCount: tabs.length,
              rightCount: rightBtns.length,
            };
          });
          expect(m.lastVisibleTabRight, `${label} @ ${width}px: tab overlaps subbar-right (${JSON.stringify(m)})`).toBeLessThanOrEqual(m.subbarRightLeft + 0.5);
          expect(m.scrollWidth, `${label} @ ${width}px: scrollWidth (${JSON.stringify(m)})`).toBeLessThanOrEqual(m.clientWidth + 1);
          expect(m.maxRight, `${label} @ ${width}px: maxRight (${JSON.stringify(m)})`).toBeLessThanOrEqual(m.subRight + 1);
          expect(m.maxHeight, `${label} @ ${width}px: maxHeight`).toBeLessThanOrEqual(34);
          expect(m.anyClipped, `${label} @ ${width}px: clipped (${JSON.stringify(m)})`).toBe(false);
          expect(m.tabsOverlap, `${label} @ ${width}px: tabs overlap`).toBe(false);
          expect(m.rightOverlap, `${label} @ ${width}px: right controls overlap`).toBe(false);
          const shotName = shotByWidth?.[width];
          if (shotName) await harnessShot(shotName, width);
        }
      } finally {
        await panel.setViewportSize(prevSize);
      }
    };

    const setPanelInspectVisible = async (want: boolean) => {
      const currently = !(await panel.isHidden("[data-panel-inspect]"));
      if (currently === want) return;
      await panel.click("[data-settings-toggle]");
      await panel.waitForSelector("[data-settings-pane]:not([hidden])");
      await panel.$eval("[data-panel-annotate-toggle]", (el) => (el as HTMLInputElement).click());
      if (want) await panel.waitForSelector("[data-panel-inspect]:not([hidden])");
      else await until("panel inspect hidden", () => panel.isHidden("[data-panel-inspect]"));
      await panel.click("[data-settings-toggle]");
    };

    // 0. Strict subbar non-overlap check for Harness: On + 3 tabs (Terminal + Tasks + Ticket) + Zoom + Annotate (with & without Inspect) at 360px, 400px, 420px, 460px.
    await panel.click('[data-workspace-tab="terminal"]');
    await until("3 tabs + Harness: On + Zoom visible", async () =>
      (await panel.isVisible('[data-workspace-tab="threads"]')) &&
      (await panel.isVisible('[data-workspace-tab="ticket"]')) &&
      (await panel.isVisible("[data-zoom-group]")) &&
      (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on",
    );
    await assertSubbarNoOverlap("Harness: On + 3 tabs + Zoom", [360, 400, 420, 460], {
      360: "06-subbar-360px-icon.png",
    });
    await setPanelInspectVisible(true);
    await panel.click('[data-workspace-tab="terminal"]');
    await assertSubbarNoOverlap("Harness: On + 3 tabs + Zoom + Inspect", [360, 400, 420, 460]);
    await panel.click('[data-workspace-tab="threads"]');
    await assertSubbarNoOverlap("Harness: On + 3 tabs + Inspect", [360, 400, 420, 460]);

    // 1. Open Harness Configuration popover on adopted promoted t5: Tell agent while blocked refuses without typing, shows inline blocked note, keeps Copy available.
    await panel.click("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
    expect(await panel.textContent(".hm-footer-note")).toContain("Terminal keeps running untouched; ticket and tasks stay saved.");
    expect(await panel.textContent("[data-harness-brief-send]")).toBe("Tell agent");
    expect(await panel.textContent("[data-harness-brief-copy]")).toBe("Copy");

    standins.setHcStatus("t5", { state: "blocked", kind: "permission", app: "antigravity", msg: "Allow running bash command?" });
    await until("t5 permission prompt synced", async () => (await panel.textContent("[data-blocked-title]"))?.includes("Allow running bash command?") ?? false);
    const sendsBeforeBlocked = sends().length;
    await panel.click("[data-harness-brief-send]");
    await panel.waitForSelector('[data-harness-brief-note][data-tone="blocked"]');
    expect(await panel.textContent("[data-harness-brief-note]")).toContain("Agent is waiting on a prompt — nothing was typed. Use Copy or answer the prompt first.");
    expect(await panel.isDisabled("[data-harness-brief-copy]")).toBe(false);
    expect(sends().length).toBe(sendsBeforeBlocked);

    // 2. Once t5 is idle, Tell agent sends the CLI command guide via session.brief and shows inline confirmation.
    standins.setHcStatus("t5", { state: "idle", app: "antigravity" });
    await until("t5 idle", async () => (await panel.getAttribute("[data-session-dot]", "data-state")) === "idle");
    const sendsBeforeIdle = sends().length;
    await panel.click("[data-harness-brief-send]");
    await until("brief sent to t5", async () => sends().length === sendsBeforeIdle + 1 && (await panel.$('[data-harness-brief-note][data-tone="sent"]')) !== null);
    const briefSent = sends().at(-1)!;
    expect(briefSent.to).toBe("t5");
    expect(briefSent.sent).toContain(`cuddy task add "<title>" --ticket ${adoptedSlug}`);
    expect(briefSent.sent).toContain(`cuddy loop view --ticket ${adoptedSlug}`);

    // 3. Detach harness detaches back to Harness: Off + Terminal with terminal & ticket intact.
    await panel.click("[data-harness-confirm-disable]");
    await until("popover closed & Harness: Off restored", async () => (await panel.$("[data-harness-dialog]")) === null && (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off");
    expect(await panel.isHidden('[data-workspace-tab="threads"]')).toBe(true);
    expect(await panel.getAttribute('[data-workspace-tab="terminal"]', "aria-selected")).toBe("true");
    await until("selection moved back to hc:t5", async () => (await worker.evaluate(async () => (await chrome.storage.local.get(["cuddy_selected_session"])).cuddy_selected_session)) === "hc:t5");
    expect(liveRunInTerminal("hc", { machine: null, id: "t5" })).toBeNull();
    expect(standins.hc().terminals.find((t) => t.address === "t5")?.state).toBe("live");
    expect(getTicketBySlug(adoptedSlug)).not.toBeNull();
    expect(listTasks({ ticketSlug: adoptedSlug }).length).toBeGreaterThanOrEqual(1);

    // 3b. Strict subbar non-overlap check for Harness: Off + Terminal + Zoom + Inspect + Annotate at 360px, 400px, 420px, 460px.
    await assertSubbarNoOverlap("Harness: Off + Terminal + Zoom + Inspect + Annotate", [360, 400, 420, 460]);
    await setPanelInspectVisible(false);

    // 4. Workspace-managed run shows icon-only Workspace button, fits cleanly at 360px-460px narrow subbar, exposes all 4 live switches (NO Detach), and owns capture-phase Escape over File Drawer.
    standins.setHcStatus("t4", { state: "working", app: "claude-code", msg: "Workspace run active" });
    await panel.click("[data-session-trigger]");
    await panel.waitForSelector(`[data-session-key="${wsRunKey}"]`, { timeout: 15_000 });
    await panel.click(`[data-session-key="${wsRunKey}"]`);
    await until("Workspace icon button shown", async () => (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "workspace");
    expect(await panel.getAttribute("[data-harness-toggle]", "aria-label")).toBe("Harness: Workspace");
    expect(await panel.isVisible('[data-workspace-tab="threads"]')).toBe(true);
    expect(await panel.isVisible('[data-workspace-tab="ticket"]')).toBe(true);

    // Verify 360px-460px narrow subbar has ZERO tab/right-group overlap when Terminal + Tasks + Ticket + Workspace + zoom + Annotate are all visible.
    await assertSubbarNoOverlap("Workspace + 3 tabs + Zoom + Annotate", [360, 400, 420, 460]);

    // Open File Drawer from a real file reference chip, then open the Workspace Harness Configuration popover over it:
    // Escape must close ONLY the popover (leaving File Drawer open), and a second Escape closes the File Drawer.
    await panel.click('[data-workspace-tab="threads"]');
    const pinCard = `[data-thread-id="${pinTaskId}"]`;
    await panel.waitForSelector(pinCard);
    if ((await panel.$(`[data-thread-reply-id="${pinTaskId}"]`)) === null) {
      await panel.click(`${pinCard} .thread-summary`);
      await panel.waitForSelector(`[data-thread-reply-id="${pinTaskId}"]`);
    }
    await panel.fill(`[data-thread-reply-id="${pinTaskId}"]`, "See `README.md` for details");
    await panel.click(`[data-thread-reply-send="${pinTaskId}"]`);
    await panel.waitForSelector(`${pinCard} .file-ref-chip`);
    await panel.click(`${pinCard} .file-ref-chip`);
    await panel.waitForSelector(".file-drawer[data-open]");

    await panel.click("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="workspace"]');
    expect(await panel.textContent(".hm-title")).toBe("Harness configuration");
    expect(await panel.textContent("[data-harness-status-pill]")).toBe("Workspace");
    expect(await panel.textContent(".hm-footer-note")).toContain("Managed by workspace — stays connected automatically.");
    expect(await panel.$("[data-harness-confirm-disable]")).toBeNull();
    // First Escape closes popover while keeping File Drawer open behind it.
    await panel.keyboard.press("Escape");
    await until("workspace popover closed by Escape", async () => (await panel.$("[data-harness-dialog]")) === null);
    expect(await panel.$(".file-drawer[data-open]")).not.toBeNull();
    // Second Escape closes the File Drawer itself.
    await panel.keyboard.press("Escape");
    await until("file drawer closed by second Escape", async () => (await panel.$(".file-drawer[data-open]")) === null);

    // Live Workspace feature toggles: Dev Loop OFF immediately hides the workspace Dev Loop strip; ON brings it back!
    await until("workspace loop strip visible", () => panel.isVisible("[data-loop-strip]"));
    await panel.click("[data-harness-toggle]");
    await panel.waitForSelector('[data-harness-dialog][data-status="workspace"]');
    await harnessConfigShot("05-popover-workspace-live-400.png", 400);
    await panel.click('[data-harness-feature="loop"]');
    await until("workspace Dev Loop OFF hides strip", async () =>
      (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "false" &&
      (await panel.isHidden("[data-loop-strip]")),
    );
    await panel.click('[data-harness-feature="loop"]');
    await until("workspace Dev Loop ON restores strip", async () =>
      (await panel.getAttribute('[data-harness-feature="loop"]', "aria-checked")) === "true" &&
      (await panel.isVisible("[data-loop-strip]")),
    );
    await panel.keyboard.press("Escape");
    await until("workspace popover closed", async () => (await panel.$("[data-harness-dialog]")) === null);

    // Ending the workspace run turns t4 into an untracked hand-started agent inside wsDir (ticketSlug set, harnessStatus: "off"):
    // it follows cleanly to hc:t4, shows Harness: Off, and hides Tasks & Ticket on this non-workspace tab.
    endRun(wsRunId, "exited");
    standins.setHcStatus("t4", { state: "working", app: "claude-code", msg: "Running bun test" });
    await until("untracked workspace-dir agent flips to Harness: Off and hides Tasks/Ticket", async () =>
      (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "off" &&
      (await panel.isHidden('[data-workspace-tab="threads"]')) &&
      (await panel.isHidden('[data-workspace-tab="ticket"]')),
    );

    // 5. + New terminal: Shell hides Enable cuddy harness checkbox, agent modes show it unchecked by default, checked state persists, and Launch sends enableHarness: true.
    await panel.click("[data-session-trigger]");
    await panel.waitForSelector("[data-menu-term-toggle]:not([hidden])");
    await panel.click("[data-menu-term-toggle]");
    await panel.waitForSelector("[data-menu-term-form]:not([hidden])");
    expect(await panel.inputValue("[data-menu-term-mode]")).toBe("shell");
    expect(await panel.isHidden("[data-menu-term-harness-wrap]")).toBe(true);

    await panel.selectOption("[data-menu-term-mode]", "claude");
    expect(await panel.isVisible("[data-menu-term-harness-wrap]")).toBe(true);
    expect(await panel.isChecked("[data-menu-term-harness]")).toBe(false);

    await panel.selectOption("[data-menu-term-mode]", "shell");
    expect(await panel.isHidden("[data-menu-term-harness-wrap]")).toBe(true);

    await panel.selectOption("[data-menu-term-mode]", "claude");
    await panel.check("[data-menu-term-harness]");
    await until("cuddyLaunchEnableHarness persisted", async () => (await worker.evaluate(async () => (await chrome.storage.local.get(["cuddyLaunchEnableHarness"])).cuddyLaunchEnableHarness)) === true);
    await harnessShot("05-new-terminal-checkbox.png");

    // Reopening preserves the checked preference, and Launch adopts the new agent terminal onto a live run.
    await panel.click("[data-menu-term-cancel]");
    await panel.click("[data-menu-term-toggle]");
    expect(await panel.isChecked("[data-menu-term-harness]")).toBe(true);
    await panel.click("[data-menu-term-go]");
    await until("launched terminal adopted with Harness: On", async () => {
      const st = await panel.getAttribute("[data-harness-toggle]", "data-harness-state");
      const sel = await worker.evaluate(async () => (await chrome.storage.local.get(["cuddy_selected_session"])).cuddy_selected_session);
      return st === "on" && typeof sel === "string" && sel.startsWith("run:") && sel !== wsRunKey;
    }, 20_000);
    expect(await panel.getAttribute("[data-harness-toggle]", "aria-label")).toBe("Harness: On");

    // 6. On a workspace URL tab (where Tasks is scoped to app-1), Turn into ticket… inside the Disable modal
    //    for an adopted backing-draft chat opens the inline project picker immediately and promotes with zero dead clicks!
    const launchedKey = (await worker.evaluate(async () => (await chrome.storage.local.get(["cuddy_selected_session"])).cuddy_selected_session)) as string;
    const prevPanelUrl = panel.url();
    const wsTabId = await worker.evaluate(async (port) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(`http://127.0.0.1:${port}/`))?.id ?? null, app.port);
    expect(wsTabId).not.toBeNull();
    await panel.goto(prevPanelUrl.replace(/tabId=\d+/, `tabId=${wsTabId}`));
    await until("panel reconnected on workspace URL tab", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    try {
      await panel.bringToFront();
      await panel.click("[data-session-trigger]");
      await panel.waitForSelector(`[data-session-key="${launchedKey}"]`, { timeout: 15_000 });
      await panel.click(`[data-session-key="${launchedKey}"]`);
      await until("launched draft selected on workspace tab", async () => (await panel.getAttribute("[data-harness-toggle]", "data-harness-state")) === "on");
      await panel.click("[data-harness-toggle]");
      await panel.waitForSelector('[data-harness-dialog][data-status="adopted"]');
      // Live Browser Control toggle on the localhost workspace tab (local -> stopped -> local) right inside the popover!
      await until("Browser Control shows Allowed on local workspace tab", async () =>
        (await panel.getAttribute("[data-harness-browser-access]", "aria-checked")) === "true" &&
        Boolean((await panel.textContent("[data-harness-dialog]"))?.includes("Allowed on this site")),
      );
      await panel.click("[data-harness-browser-access]");
      await until("Browser Control paused on local workspace tab (local -> stopped)", async () =>
        (await panel.getAttribute("[data-harness-browser-access]", "aria-checked")) === "false" &&
        Boolean((await panel.textContent("[data-harness-dialog]"))?.includes("Paused on this site")),
      );
      await panel.click("[data-harness-browser-access]");
      await until("Browser Control re-allowed on local workspace tab (stopped -> local)", async () =>
        (await panel.getAttribute("[data-harness-browser-access]", "aria-checked")) === "true" &&
        Boolean((await panel.textContent("[data-harness-dialog]"))?.includes("Allowed on this site")),
      );
      await panel.click("[data-harness-turn-into-ticket]");
      await panel.waitForSelector("[data-harness-promote-picker]");
      await panel.selectOption("[data-harness-promote-project]", "notes");
      await panel.click("[data-harness-promote-confirm]");
      await until("popover closed & promoted to notes from workspace URL tab", async () =>
        (await panel.$("[data-harness-dialog]")) === null && /^Promoted .+ to notes\.$/.test((await panel.textContent("[data-toast]")) ?? ""),
      );
    } finally {
      await panel.goto(prevPanelUrl);
      await until("panel restored to docs tab", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    }
  }, 120_000);

  test("proposal-mode orchestration UI — N proposed badge, Project one-click Start, lineage chips across Sea & Side Panel picker, orchestrator gone flip, and Restart orchestrator", async () => {
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const fullApp = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    expect(fullApp).toBeTruthy();

    const savedProcHome = process.env.HOME;
    const savedProcShell = process.env.SHELL;
    const scratchUser = join(scratch, "scratch-user");
    mkdirSync(join(scratchUser, ".claude"), { recursive: true });
    writeFileSync(join(scratchUser, ".claude", ".credentials.json"), "{}");
    const loginBin = join(scratch, "login-bin");
    mkdirSync(loginBin, { recursive: true });
    symlinkSync(join(STANDIN_BIN, "claude"), join(loginBin, "claude"));
    const loginShell = join(scratch, "login-shell");
    writeFileSync(loginShell, `#!/bin/sh\nPATH=${loginBin}:/usr/bin:/bin; export PATH\n[ "$1" = -lc ] && shift\nexec /bin/sh -c "$1"\n`);
    chmodSync(loginShell, 0o755);
    process.env.HOME = scratchUser;
    process.env.SHELL = loginShell;
    saveUserConfig({ min_free_memory_mb: 0 });

    try {
      const refreshHub = async () => {
        await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
        (web.chrome as unknown as { broadcastThreads: (force?: boolean, withTasks?: boolean) => void }).broadcastThreads(true, true);
      };

      const shot = async (targetPage: Page, filename: string, size: { width: number; height: number }) => {
        if (!ORCHESTRATION_SHOTS) return;
        const prev = targetPage.viewportSize();
        await targetPage.emulateMedia({ colorScheme: "light" });
        await targetPage.setViewportSize(size);
        await targetPage.bringToFront();
        await Bun.sleep(100);
        await targetPage.screenshot({ path: join(ORCHESTRATION_SHOTS, filename), fullPage: false });
        if (prev) await targetPage.setViewportSize(prev);
      };

      // 1. Start the `app` orchestrator and file an orchestrator proposal in Inbox.
      const orchStart = await web.chrome.startProjectOrchestrator({ project: "app" });
      expect(orchStart.session.role).toBe("orchestrator");

      const prop1 = createTicket({
        project: "app",
        title: "Add keyboard shortcut legend",
        description: "Show a compact shortcut overlay in the planner.",
        requirements: "- Press `?` to toggle\n- Escape dismisses",
        status: "inbox",
        filed_by: filedByOrchestrator("app"),
        filed_reason: "Requested during sprint planning — isolated branch recommended",
      });
      await refreshHub();

      // 2. Full-Tab Sea (`app.html#/sea`) shows `1 proposed` on the `app` project card.
      await fullApp.bringToFront();
      await fullApp.setViewportSize({ width: 1280, height: 800 });
      await fullApp.evaluate(() => (location.hash = "#/sea"));
      await until("app card shows 1 proposed", async () =>
        (await fullApp.textContent('[data-route-key="project:app"] [data-project-proposed]'))?.trim() === "1 proposed",
      );

      // 3. Project Ticket List shows `↳ app Orchestrator`, inbox reason snippet, and one-click `Start` (and Ticket Detail shows the same).
      await fullApp.click('[data-route-key="project:app"] .proj-name button');
      await until("project view rendered with prop1 Start button", async () =>
        (await fullApp.$(`[data-ticket-start="${prop1.slug}"]`)) !== null,
      );
      const prop1RowItem = `li.pd-item:has([data-sv-ticket="${prop1.slug}"])`;
      expect((await fullApp.textContent(`${prop1RowItem} [data-lineage-kind="orchestrator"]`))?.trim()).toBe("↳ app Orchestrator");
      expect(await fullApp.$(`${prop1RowItem} [data-orchestrator-gone]`)).toBeNull();
      expect((await fullApp.textContent(`${prop1RowItem} [data-ticket-reason]`))?.trim()).toBe(
        "Requested during sprint planning — isolated branch recommended",
      );
      // Verify CSS specificity for .btn.sm.pd-start-btn and block/inline-block ellipsis on .lineage-chip.
      const pdStyles = await fullApp.evaluate((sel) => {
        const btn = document.querySelector(`${sel} .pd-start-btn`);
        const chip = document.querySelector(`${sel} .lineage-chip`);
        if (!btn || !chip) return null;
        const bs = getComputedStyle(btn);
        const cs = getComputedStyle(chip);
        return { btnFont: bs.fontSize, btnPadL: bs.paddingLeft, chipDisplay: cs.display, chipOverflow: cs.textOverflow };
      }, prop1RowItem);
      expect(pdStyles).toMatchObject({ btnFont: "11px", btnPadL: "11px", chipOverflow: "ellipsis" });
      // Inside flex row `.pd-row-top`, CSS blockifies `inline-block` -> `block` (unlike `inline-flex` -> `flex`, which broke ellipsis).
      expect(["block", "inline-block"]).toContain(pdStyles!.chipDisplay);

      // Quick check of Ticket Detail before starting: lineage, Proposed reason, and one-click Start.
      await fullApp.click(`[data-sv-ticket="${prop1.slug}"]`);
      await until("Ticket Detail loaded for prop1", async () =>
        (await fullApp.$(`[data-sv-view="ticket"][data-slug="${prop1.slug}"] [data-filed-reason]`)) !== null,
      );
      expect((await fullApp.textContent('.sv-ticket [data-lineage-kind="orchestrator"]'))?.trim()).toBe("↳ app Orchestrator");
      expect((await fullApp.textContent(".sv-ticket [data-filed-reason]"))?.trim()).toContain(
        "Proposed: Requested during sprint planning — isolated branch recommended",
      );
      expect(await fullApp.$(`.sv-ticket [data-ticket-start="${prop1.slug}"]`)).not.toBeNull();
      const tdStyles = await fullApp.evaluate(() => {
        const btn = document.querySelector(".sv-ticket .td-start-btn");
        if (!btn) return null;
        const bs = getComputedStyle(btn);
        return { btnFont: bs.fontSize, btnPadL: bs.paddingLeft };
      });
      expect(tdStyles).toEqual({ btnFont: "11.5px", btnPadL: "14px" });
      await fullApp.click("[data-sv-back]");
      await until("back on project ticket list", async () => (await fullApp.$(`[data-ticket-start="${prop1.slug}"]`)) !== null);
      await shot(fullApp, "02-project-inbox-start.png", { width: 1280, height: 800 });

      // 4. Click one-click `Start` from Project Ticket List: must NOT open ticket row, provisions real worktree + live run.
      await fullApp.click(`[data-ticket-start="${prop1.slug}"]`);
      const prop1Ws = await until("prop1 workspace created via ticket.start", () => getWorkspaceByTicketId(prop1.id), 60_000).catch(async (err) => {
        throw new Error(`${(err as Error).message} (app toast: ${await fullApp.textContent("[data-toast]")})`);
      });
      expect(prop1Ws.project).toBe("app");
      expect(await fullApp.evaluate(() => location.hash)).toBe("#/project/app");
      await until("Started toast displayed", async () => (await fullApp.textContent("[data-toast]")) === `Started ${prop1.slug}.`);
      await until("Start button removed once live run is active", async () => (await fullApp.$(`[data-ticket-start="${prop1.slug}"]`)) === null);

      // Locate the newly started hc terminal and mark it sailing so it appears in `Live now`.
      const prop1Term = standins.hc().terminals.find((t) => t.cwd === prop1Ws.dir && t.state === "live");
      expect(prop1Term).toBeTruthy();
      standins.setHcStatus(prop1Term!.address, { state: "working", app: "claude-code", msg: "Building shortcut overlay" });

      // File a second orchestrator proposal so Sea simultaneously displays `1 proposed` on `app` AND `prop1` sailing with `↳ app Orchestrator`!
      const prop2 = createTicket({
        project: "app",
        title: "Add CSV export for weekly plan",
        description: "Export the 7-day planner grid as a clean CSV download.",
        requirements: "- RFC 4180 escaping\n- UTF-8 BOM for spreadsheet apps",
        status: "inbox",
        filed_by: filedByOrchestrator("app"),
        filed_reason: "Spotted missing export path while auditing planner endpoints",
      });
      await refreshHub();

      // 5. Verify `↳ app Orchestrator` on `Live now` AND `1 proposed` on `app` card in `app.html#/sea`.
      await fullApp.evaluate(() => (location.hash = "#/sea"));
      await until("prop1 sailing in Live now with orchestrator lineage", async () => {
        const liveChip = await fullApp.textContent(`.sv-live:has([data-sv-ticket="${prop1.slug}"]) [data-lineage-kind="orchestrator"]`);
        const proposed = await fullApp.textContent('[data-route-key="project:app"] [data-project-proposed]');
        return liveChip?.trim() === "↳ app Orchestrator" && proposed?.trim() === "1 proposed";
      });
      expect(await fullApp.$(`.sv-live:has([data-sv-ticket="${prop1.slug}"]) [data-orchestrator-gone]`)).toBeNull();
      await shot(fullApp, "01-sea-proposals-and-lineage.png", { width: 1280, height: 800 });

      // 5b. Narrow 360px check: project card with proposed + threads + shipped keeps .proj-name >= 120px wide and zero badge overflow!
      await fullApp.setViewportSize({ width: 360, height: 760 });
      await Bun.sleep(100);
      const narrowCard = await fullApp.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-route-key="project:app"]');
        const name = card?.querySelector<HTMLElement>(".proj-name");
        const badges = card?.querySelector<HTMLElement>(".proj-badges");
        if (!card || !name || !badges) return null;
        const cardRect = card.getBoundingClientRect();
        const nameRect = name.getBoundingClientRect();
        const badgesRect = badges.getBoundingClientRect();
        const badgeChildren = [...badges.children].map((el) => {
          const r = el.getBoundingClientRect();
          return { cls: el.className, left: r.left, right: r.right, width: r.width };
        });
        return {
          hasProposed: card.querySelector("[data-project-proposed]") !== null,
          hasThreads: card.querySelector(".badge-threads") !== null,
          hasShipped: card.querySelector(".proj-shipped") !== null,
          cardLeft: cardRect.left,
          cardRight: cardRect.right,
          cardOverflow: card.scrollWidth - card.clientWidth,
          nameWidth: nameRect.width,
          nameBottom: nameRect.bottom,
          badgesTop: badgesRect.top,
          badgeChildren,
        };
      });
      expect(narrowCard).not.toBeNull();
      expect(narrowCard!.hasProposed).toBe(true);
      expect(narrowCard!.hasThreads).toBe(true);
      expect(narrowCard!.hasShipped).toBe(true);
      expect(narrowCard!.nameWidth).toBeGreaterThanOrEqual(120);
      expect(narrowCard!.nameBottom).toBeLessThanOrEqual(narrowCard!.badgesTop + 1);
      expect(narrowCard!.cardOverflow).toBeLessThanOrEqual(1);
      for (const child of narrowCard!.badgeChildren) {
        expect(child.left).toBeGreaterThanOrEqual(narrowCard!.cardLeft - 1);
        expect(child.right).toBeLessThanOrEqual(narrowCard!.cardRight + 1);
      }
      await shot(fullApp, "05-sea-360px-narrow.png", { width: 360, height: 760 });
      await fullApp.setViewportSize({ width: 1280, height: 800 });

      // 6. Side Panel Session Picker shows `↳ app Orchestrator` on prop1's session (and search matches lineage).
      await panel.bringToFront();
      if (!(await panel.isHidden("[data-settings-pane]"))) await panel.click("[data-settings-toggle]");
      if (await panel.isHidden("[data-session-menu]")) await panel.click("[data-session-trigger]");
      await panel.waitForSelector("[data-session-menu]:not([hidden])");
      const pickerOpt = `.session-opt:has(.ticket-badge:text-is("${prop1.slug}"))`;
      await until("Side Panel picker shows prop1 with lineage chip", async () =>
        (await panel.textContent(`${pickerOpt} [data-lineage-kind="orchestrator"]`))?.trim() === "↳ app Orchestrator",
      );
      expect(await panel.$(`${pickerOpt} [data-orchestrator-gone]`)).toBeNull();

      await panel.fill("[data-session-search]", "app orchestrator");
      await until("search filters to app orchestrator lineage", async () => (await panel.$(pickerOpt)) !== null);
      await panel.fill("[data-session-search]", "");

      // 7. Stop the `app` orchestrator -> `orchestratorGone: true` flips live in Side Panel picker AND Sea / Ticket Detail!
      await stopOrchestrator({ project: "app", backends: web.verbs.backends });
      await refreshHub();

      await until("Side Panel picker shows orchestrator gone on prop1", async () =>
        (await panel.textContent(`${pickerOpt} [data-orchestrator-gone]`))?.trim() === "orchestrator gone",
      );
      await panel.fill("[data-session-search]", "gone");
      await until("search 'gone' finds orchestrator-gone session", async () => (await panel.$(pickerOpt)) !== null);
      await panel.fill("[data-session-search]", "");
      await shot(panel, "04-sidepanel-picker-lineage.png", { width: 400, height: 760 });
      await panel.keyboard.press("Escape");
      await until("session menu closed", () => panel.isHidden("[data-session-menu]"));

      // 8. Full-Tab Sea shows `orchestrator gone` on `Live now`, and Ticket Detail for prop2 shows `orchestrator gone` + `Restart orchestrator` + `Start`.
      await fullApp.bringToFront();
      await until("Live now shows orchestrator gone on prop1", async () =>
        (await fullApp.textContent(`.sv-live:has([data-sv-ticket="${prop1.slug}"]) [data-orchestrator-gone]`))?.trim() === "orchestrator gone",
      );
      await fullApp.evaluate((slug) => (location.hash = `#/ticket/${slug}`), prop2.slug);
      await until("Ticket Detail shows orchestrator gone and Restart orchestrator", async () =>
        (await fullApp.$(".sv-ticket [data-orchestrator-gone]")) !== null &&
        (await fullApp.$('.sv-ticket [data-orch-restart="app"]')) !== null,
      );
      expect((await fullApp.textContent('.sv-ticket [data-lineage-kind="orchestrator"]'))?.trim()).toBe("↳ app Orchestrator");
      expect((await fullApp.textContent(".sv-ticket [data-filed-reason]"))?.trim()).toContain(
        "Proposed: Spotted missing export path while auditing planner endpoints",
      );
      expect(await fullApp.$(`.sv-ticket [data-ticket-start="${prop2.slug}"]`)).not.toBeNull();
      await shot(fullApp, "03-ticket-detail-lineage.png", { width: 1280, height: 800 });

      // 9. Clicking `Restart orchestrator` in Ticket Detail fires `orchestrator.start` and clears `orchestrator gone` across Ticket Detail, Sea, and Side Panel!
      const hcCallsBeforeRestart = standins.calls("hc").length;
      await fullApp.click('.sv-ticket [data-orch-restart="app"]');
      await until("orchestrator restarted toast", async () => (await fullApp.textContent("[data-toast]")) === "Restarted app orchestrator.");
      expect(standins.calls("hc").length).toBeGreaterThan(hcCallsBeforeRestart);
      await until("orchestrator gone cleared in Ticket Detail", async () =>
        (await fullApp.$(".sv-ticket [data-orchestrator-gone]")) === null &&
        (await fullApp.$('.sv-ticket [data-orch-restart="app"]')) === null,
      );

      // Verify `orchestrator gone` also cleared in Side Panel Session Picker.
      await panel.bringToFront();
      await panel.click("[data-session-trigger]");
      await panel.waitForSelector("[data-session-menu]:not([hidden])");
      await until("Side Panel picker cleared orchestrator gone", async () => (await panel.$(`${pickerOpt} [data-orchestrator-gone]`)) === null);
      await panel.keyboard.press("Escape");
    } finally {
      if (savedProcHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedProcHome;
      if (savedProcShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = savedProcShell;
    }
  }, 120_000);

  test("Full-Tab Interactive Dev Loop DAG — horizontal SVG layout, add parallel diamond step, inspect, rename, skip, restore, rewire, remove, and zero terminal sends", async () => {
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const fullApp = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    expect(fullApp).toBeTruthy();

    const dagShot = async (filename: string) => {
      if (!LOOP_DAG_SHOTS) return;
      await fullApp.emulateMedia({ colorScheme: "light" });
      await fullApp.setViewportSize({ width: 1280, height: 800 });
      await fullApp.bringToFront();
      await fullApp.evaluate(() => {
        const dag = document.querySelector("[data-loop-dag]");
        dag?.scrollIntoView({ block: "center" });
      });
      await Bun.sleep(100);
      await fullApp.screenshot({ path: join(LOOP_DAG_SHOTS, filename), fullPage: false });
    };

    const sendsBefore = sends().length;
    const rev0 = readLoop(ticket.slug).revision;

    // 1. Open Full-Tab Ticket Control Room (`app.html#/ticket/<slug>`): horizontal SVG + HTML DAG open by default.
    await fullApp.bringToFront();
    await fullApp.setViewportSize({ width: 1280, height: 800 });
    await fullApp.evaluate((slug) => (location.hash = `#/ticket/${slug}`), ticket.slug);
    await until("Interactive Dev Loop DAG rendered with 5 stages and 4 SVG edges", async () => {
      const nodes = await fullApp.$$("[data-loop-dag] [data-dag-step]");
      const edges = await fullApp.$$("[data-loop-dag] [data-dag-edge]");
      return nodes.length === 5 && edges.length === 4;
    });
    expect(await fullApp.$("[data-loop-dag] [data-loop-toggle]")).toBeNull();
    expect(await fullApp.textContent("[data-dag-summary]")).toContain("Build · under way");
    expect(await fullApp.textContent("[data-dag-progress]")).toBe("2/5");
    expect(await fullApp.textContent("[data-dag-revision]")).toBe(`rev ${rev0}`);

    // Verify horizontal left-to-right ordering with zero overlap and crisp SVG paths.
    const defaultGeom = await fullApp.evaluate(() => {
      const ids = ["read", "plan", "build", "verify", "ship"];
      const boxes = ids.map((id) => {
        const el = document.querySelector<HTMLElement>(`[data-dag-step="${id}"]`)!;
        const r = el.getBoundingClientRect();
        return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      const edges = [...document.querySelectorAll<SVGPathElement>("[data-dag-edge]")].map((p) => ({
        edge: p.dataset.dagEdge,
        state: p.dataset.edgeState,
        d: p.getAttribute("d") ?? "",
      }));
      return { boxes, edges };
    });
    for (let i = 1; i < defaultGeom.boxes.length; i++) {
      expect(defaultGeom.boxes[i]!.left).toBeGreaterThan(defaultGeom.boxes[i - 1]!.right);
      expect(Math.abs(defaultGeom.boxes[i]!.top - defaultGeom.boxes[0]!.top)).toBeLessThanOrEqual(1);
    }
    expect(defaultGeom.edges.map((e) => e.edge).sort()).toEqual(["build:verify", "plan:build", "read:plan", "verify:ship"]);
    for (const edge of defaultGeom.edges) expect(edge.d).toMatch(/^M \d+,\d+ C /);
    await dagShot("01-dag-default.png");

    // 2. Open `+ Add step` composer and fill a parallel diamond step (`QA Sweep` after `build`, before `ship`).
    await fullApp.click("[data-dag-add-toggle]");
    await fullApp.waitForSelector("[data-dag-add-form]");
    await fullApp.fill('[data-dag-field="addLabel"]', "QA Sweep");
    expect(await fullApp.textContent("[data-dag-add-id-preview]")).toBe("qa_sweep");
    await fullApp.uncheck('[data-dag-add-after="verify"]');
    await fullApp.check('[data-dag-add-after="build"]');
    await fullApp.check('[data-dag-add-before="ship"]');
    await fullApp.selectOption('[data-dag-field="addEvidence"]', "review");
    await fullApp.fill('[data-dag-field="addReason"]', "Parallel QA pass before shipping");
    await dagShot("03-dag-add-step-form.png");

    await fullApp.click("[data-dag-add-submit]");
    await until("QA Sweep step persisted and drawn into parallel diamond column", async () => {
      const step = await fullApp.$('[data-dag-step="qa_sweep"]');
      const edges = await fullApp.$$("[data-dag-edge]");
      return step !== null && edges.length === 6;
    });
    const afterAdd = readLoop(ticket.slug);
    expect(afterAdd.revision).toBe(rev0 + 1);
    expect(afterAdd.nodes.find((n) => n.id === "qa_sweep")).toMatchObject({
      label: "QA Sweep",
      kind: "work",
      after: ["build"],
      evidenceKind: "review",
      source: "human",
    });
    expect(afterAdd.nodes.find((n) => n.id === "ship")!.after.sort()).toEqual(["qa_sweep", "verify"]);

    // Verify parallel diamond geometry in real Chromium: `verify` and `qa_sweep` share X, non-overlapping Y, and `build`/`ship` center between them.
    const diamondGeom = await fullApp.evaluate(() => {
      const boxOf = (id: string) => {
        const r = document.querySelector<HTMLElement>(`[data-dag-step="${id}"]`)!.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, midY: (r.top + r.bottom) / 2 };
      };
      return { build: boxOf("build"), verify: boxOf("verify"), qa: boxOf("qa_sweep"), ship: boxOf("ship") };
    });
    expect(Math.abs(diamondGeom.verify.left - diamondGeom.qa.left)).toBeLessThanOrEqual(1);
    expect(diamondGeom.qa.top).toBeGreaterThan(diamondGeom.verify.bottom);
    expect(Math.abs(diamondGeom.build.midY - (diamondGeom.verify.midY + diamondGeom.qa.midY) / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(diamondGeom.ship.midY - diamondGeom.build.midY)).toBeLessThanOrEqual(2);

    // 3. Click `qa_sweep` to open Step Inspector + verify connected SVG edges switch to `selected`.
    await fullApp.click('[data-dag-step="qa_sweep"]');
    await fullApp.waitForSelector('[data-dag-inspector][data-step="qa_sweep"]');
    expect(await fullApp.textContent("[data-dag-inspector]")).toContain("Added by you");
    expect(await fullApp.getAttribute('[data-dag-edge="build:qa_sweep"]', "data-edge-state")).toBe("selected");
    expect(await fullApp.getAttribute('[data-dag-edge="qa_sweep:ship"]', "data-edge-state")).toBe("selected");
    await dagShot("02-dag-parallel-diamond-inspector.png");

    // 4. Rename (`rename_step`) -> SQLite revision bumps & label updates in DAG and inspector.
    await fullApp.click('[data-dag-action="rename"]');
    await fullApp.waitForSelector('[data-dag-form="rename"]');
    await fullApp.fill('[data-dag-field="renameLabel"]', "Release QA");
    await fullApp.fill('[data-dag-field="renameReason"]', "Scope to release checklist");
    await fullApp.click('[data-dag-form="rename"] [data-dag-confirm]');
    await until("step renamed to Release QA", async () => (await fullApp.textContent('[data-dag-step="qa_sweep"] .dag-node-label'))?.trim() === "Release QA");
    expect(readLoop(ticket.slug).revision).toBe(rev0 + 2);
    expect(readLoop(ticket.slug).nodes.find((n) => n.id === "qa_sweep")?.label).toBe("Release QA");

    // 5. Skip with reason (`skip`) -> persisted as human skip & Restore button appears.
    await fullApp.click('[data-dag-action="skip"]');
    await fullApp.waitForSelector('[data-dag-form="skip"]');
    await fullApp.fill('[data-dag-field="skipReason"]', "Covered by automated E2E");
    await fullApp.click('[data-dag-form="skip"] [data-dag-confirm]');
    await fullApp.waitForSelector('[data-dag-action="restore"]');
    expect(readLoop(ticket.slug).nodes.find((n) => n.id === "qa_sweep")).toMatchObject({
      state: "skipped",
      skipReason: "Covered by automated E2E",
      skippedBy: "human",
    });

    // 6. Restore (`require`) -> back to pending & Skip button returns.
    await fullApp.click('[data-dag-action="restore"]');
    await fullApp.waitForSelector('[data-dag-action="skip"]');
    expect(readLoop(ticket.slug).nodes.find((n) => n.id === "qa_sweep")?.state).toBe("pending");

    // 7. Rewire (`set_deps`): descendant `ship` is disabled to prevent cycles; adding `plan` persists cleanly.
    await fullApp.click('[data-dag-action="deps"]');
    await fullApp.waitForSelector('[data-dag-form="deps"]');
    expect(await fullApp.isDisabled('[data-dag-dep="ship"]')).toBe(true);
    await fullApp.check('[data-dag-dep="plan"]');
    await fullApp.fill('[data-dag-field="depsReason"]', "Tie QA pass to plan");
    await fullApp.click('[data-dag-form="deps"] [data-dag-confirm]');
    await until("set_deps persisted", () => readLoop(ticket.slug).revision === rev0 + 3);
    expect(readLoop(ticket.slug).nodes.find((n) => n.id === "qa_sweep")?.after.sort()).toEqual(["build", "plan"]);
    await until("plan:qa_sweep skip edge drawn", async () => (await fullApp.$('[data-dag-edge="plan:qa_sweep"]')) !== null);

    // 8. Remove (`remove_step`) -> persisted, DAG returns to 5 stages, inspector closes.
    await fullApp.click('[data-dag-action="remove"]');
    await fullApp.waitForSelector('[data-dag-form="remove"]');
    await fullApp.fill('[data-dag-field="removeReason"]', "Cleanup after E2E verification");
    await fullApp.click('[data-dag-form="remove"] [data-dag-confirm]');
    await until("qa_sweep removed and inspector closed", async () => {
      const step = await fullApp.$('[data-dag-step="qa_sweep"]');
      const inspector = await fullApp.$("[data-dag-inspector]");
      return step === null && inspector === null;
    });
    const afterRemove = readLoop(ticket.slug);
    expect(afterRemove.revision).toBe(rev0 + 4);
    expect(afterRemove.nodes.some((n) => n.id === "qa_sweep")).toBe(false);
    expect(afterRemove.nodes.length).toBe(5);

    // 9. Multi-column skip edge (`plan -> verify` over `build`): bows cleanly above `build` inside viewBox!
    await fullApp.click('[data-dag-step="verify"]');
    await fullApp.waitForSelector('[data-dag-inspector][data-step="verify"]');
    await fullApp.click('[data-dag-action="deps"]');
    await fullApp.waitForSelector('[data-dag-form="deps"]');
    await fullApp.check('[data-dag-dep="plan"]');
    await fullApp.fill('[data-dag-field="depsReason"]', "Verify against plan acceptance criteria");
    await fullApp.click('[data-dag-form="deps"] [data-dag-confirm]');
    await until("plan:verify skip edge rendered", async () => (await fullApp.$('[data-dag-edge="plan:verify"]')) !== null);
    const skipArcGeom = await fullApp.evaluate(() => {
      const svg = document.querySelector<SVGSVGElement>("[data-dag-edges]")!;
      const svgRect = svg.getBoundingClientRect();
      const buildRect = document.querySelector<HTMLElement>('[data-dag-step="build"]')!.getBoundingClientRect();
      const path = document.querySelector<SVGPathElement>('[data-dag-edge="plan:verify"]')!;
      const len = path.getTotalLength();
      const mid = path.getPointAtLength(len / 2);
      return {
        svgW: Number(svg.getAttribute("width")),
        svgH: Number(svg.getAttribute("height")),
        d: path.getAttribute("d") ?? "",
        midSvgX: mid.x,
        midSvgY: mid.y,
        buildTopInSvg: buildRect.top - svgRect.top,
      };
    });
    expect(skipArcGeom.midSvgY).toBeGreaterThan(0);
    expect(skipArcGeom.midSvgY).toBeLessThan(skipArcGeom.buildTopInSvg - 8);
    expect(skipArcGeom.midSvgX).toBeGreaterThan(0);
    expect(skipArcGeom.midSvgX).toBeLessThan(skipArcGeom.svgW);
    await dagShot("04-dag-skip-edge-arc.png");

    // Cleanly restore `verify` dependencies to `["build"]`.
    await fullApp.click('[data-dag-action="deps"]');
    await fullApp.waitForSelector('[data-dag-form="deps"]');
    await fullApp.uncheck('[data-dag-dep="plan"]');
    await fullApp.fill('[data-dag-field="depsReason"]', "Restore default linear edge");
    await fullApp.click('[data-dag-form="deps"] [data-dag-confirm]');
    await until("plan:verify skip edge removed", async () => (await fullApp.$('[data-dag-edge="plan:verify"]')) === null);

    // None of the loop mutations typed into any terminal.
    expect(sends().length).toBe(sendsBefore);
  }, 120_000);

  test("Full-Tab Settings — Platform Config + File-Only Security, Projects + cuddy.yaml editor & conflict recovery, and strictly on-demand Live Doctor", async () => {
    const extOrigin = /^chrome-extension:\/\/[^/]+/.exec(panel.url())![0];
    const fullApp = context.pages().find((p) => p.url().startsWith(`${extOrigin}/app.html`))!;
    expect(fullApp).toBeTruthy();

    const settingsShot = async (filename: string) => {
      if (!SETTINGS_SHOTS) return;
      await fullApp.emulateMedia({ colorScheme: "light" });
      await fullApp.setViewportSize({ width: 1280, height: 800 });
      await fullApp.bringToFront();
      await Bun.sleep(100);
      await fullApp.screenshot({ path: join(SETTINGS_SHOTS, filename), fullPage: false });
    };

    const sendsBefore = sends().length;
    // Doctor has NEVER been invoked on welcome, #/sea, #/insights, #/ticket, or prior #/settings visits.
    expect(doctorCalls).toBe(0);

    // 1. Open app.html#/settings -> Config sub-tab loads live config + read-only File-Only Security card.
    await fullApp.bringToFront();
    await fullApp.setViewportSize({ width: 1280, height: 800 });
    await fullApp.evaluate(() => (location.hash = "#/settings"));
    await fullApp.waitForSelector("[data-set-config-form]");
    await fullApp.waitForSelector("[data-set-security-card]");
    expect(await fullApp.$("[data-set-security-card] [data-set-lock-badge]")).not.toBeNull();
    expect(await fullApp.$$("[data-set-security-card] input, [data-set-security-card] select, [data-set-security-card] textarea")).toEqual([]);
    expect(await fullApp.textContent("[data-set-config-path]")).toContain("config.yaml");
    expect(doctorCalls).toBe(0);

    // 2. Invalid org shows inline field error on Save.
    await fullApp.fill('[data-set-config-field="org"]', "BAD ORG!");
    await fullApp.click("[data-set-config-save]");
    await fullApp.waitForSelector('[data-set-field-error="org"]');
    expect((await fullApp.textContent('[data-set-field-error="org"]'))?.trim().length).toBeGreaterThan(0);

    // 3. Background STATE_SNAPSHOT while typing preserves dirty input & focus!
    await fullApp.focus('[data-set-config-field="org"]');
    await fullApp.fill('[data-set-config-field="org"]', "acme-wip");
    await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
    (web.chrome as unknown as { broadcastThreads: (force?: boolean, withTasks?: boolean) => void }).broadcastThreads(true, true);
    await Bun.sleep(200);
    const liveTyping = await fullApp.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('[data-set-config-field="org"]');
      return {
        value: input?.value ?? null,
        focused: document.activeElement?.getAttribute("data-set-config-field") ?? null,
      };
    });
    expect(liveTyping).toEqual({ value: "acme-wip", focused: "org" });

    // 4. Valid org + quiet_nudges saves to config.yaml and persists across page reload.
    await fullApp.fill('[data-set-config-field="org"]', "acme");
    await fullApp.check('[data-set-config-field="quiet_nudges"]');
    await fullApp.click("[data-set-config-save]");
    await until("config saved notice", async () => (await fullApp.textContent("[data-set-config-notice]"))?.includes("Saved"));
    expect(loadUserConfig()).toMatchObject({ org: "acme", quiet_nudges: true });
    await settingsShot("01-settings-config.png");

    await fullApp.reload();
    await fullApp.waitForSelector("[data-set-config-form]");
    expect(await fullApp.inputValue('[data-set-config-field="org"]')).toBe("acme");
    expect(await fullApp.isChecked('[data-set-config-field="quiet_nudges"]')).toBe(true);
    expect(doctorCalls).toBe(0);

    // 5. Switch to Projects sub-tab: verify `app` project, service pills, and workspace repos.
    await fullApp.click('[data-set-tab="projects"]');
    await fullApp.waitForSelector('[data-set-project="app"]');
    expect(await fullApp.textContent('[data-set-project="app"] [data-set-service="web"]')).toContain(":3000");
    expect(await fullApp.textContent('[data-set-project="app"] [data-set-service="web"]')).toContain("web");
    await fullApp.click('[data-set-ws-fold="app"] > summary');
    expect(await fullApp.getAttribute('[data-set-ws-fold="app"]', "open")).not.toBeNull();
    expect(await fullApp.textContent('[data-set-ws-fold="app"]')).toContain("feat-planner");
    // Open workspace fold survives a live background STATE_SNAPSHOT push.
    await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
    (web.chrome as unknown as { broadcastThreads: (force?: boolean, withTasks?: boolean) => void }).broadcastThreads(true, true);
    await Bun.sleep(200);
    expect(await fullApp.getAttribute('[data-set-ws-fold="app"]', "open")).not.toBeNull();
    // Collapse workspace fold so the full 340px cuddy.yaml editor and Save/Revert footer fit cleanly in view.
    await fullApp.click('[data-set-ws-fold="app"] > summary');

    // 6. Open cuddy.yaml editor on `app`, verify top-scroll, live Unsaved pill + DOM node preservation across STATE_SNAPSHOT, save, Reload from disk, and Overwrite!
    await fullApp.click('[data-set-proj-yaml="app"]');
    await fullApp.waitForSelector('[data-set-yaml-editor="app"] [data-set-yaml-text]');
    const initialYamlUi = await fullApp.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>("[data-set-yaml-text]")!;
      const dirty = document.querySelector<HTMLElement>("[data-set-yaml-dirty]")!;
      (window as unknown as { __cuddyYamlTa?: HTMLTextAreaElement }).__cuddyYamlTa = ta;
      return { dirtyHidden: dirty.hidden, selectionStart: ta.selectionStart, scrollTop: ta.scrollTop };
    });
    expect(initialYamlUi).toEqual({ dirtyHidden: true, selectionStart: 0, scrollTop: 0 });
    await fullApp.evaluate(() => document.querySelector('[data-set-project="app"]')?.scrollIntoView({ block: "start" }));
    await settingsShot("02-settings-projects-yaml.png");

    const repoYamlPath = join(scratch, "repo", "cuddy.yaml");
    const origYaml = await fullApp.inputValue("[data-set-yaml-text]");
    const editedYaml = `# edited by the test\n${origYaml.replace("port: 3000", "port: 3005")}`;
    await fullApp.fill("[data-set-yaml-text]", editedYaml);
    expect(await fullApp.$eval("[data-set-yaml-dirty]", (el) => (el as HTMLElement).hidden)).toBe(false);
    // Background STATE_SNAPSHOT must NOT tear down the live textarea DOM node (preserving native Undo/Redo & height).
    await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
    (web.chrome as unknown as { broadcastThreads: (force?: boolean, withTasks?: boolean) => void }).broadcastThreads(true, true);
    await Bun.sleep(200);
    const sameTextareaNode = await fullApp.evaluate(
      () => document.querySelector("[data-set-yaml-text]") === (window as unknown as { __cuddyYamlTa?: Element }).__cuddyYamlTa,
    );
    expect(sameTextareaNode).toBe(true);
    // Reverting draft text back to original clears Unsaved immediately without a redraw.
    await fullApp.fill("[data-set-yaml-text]", origYaml);
    expect(await fullApp.$eval("[data-set-yaml-dirty]", (el) => (el as HTMLElement).hidden)).toBe(true);
    await fullApp.fill("[data-set-yaml-text]", editedYaml);
    expect(await fullApp.$eval("[data-set-yaml-dirty]", (el) => (el as HTMLElement).hidden)).toBe(false);
    await fullApp.click("[data-set-yaml-save]");
    await until("cuddy.yaml saved on disk", () => readFileSync(repoYamlPath, "utf8").includes("port: 3005"));
    expect(readFileSync(repoYamlPath, "utf8")).toContain("# edited by the test");

    // Trigger FILE_CHANGED conflict and test Reload from disk (refreshes textarea, parsed summary, AND project card service pills!).
    await fullApp.fill("[data-set-yaml-text]", `${editedYaml}# stale browser edit\n`);
    writeFileSync(repoYamlPath, `# external reload edit\n${origYaml.replace("port: 3000", "port: 3098")}`);
    await fullApp.click("[data-set-yaml-save]");
    await fullApp.waitForSelector("[data-set-yaml-conflict]");
    expect(await fullApp.textContent("[data-set-yaml-disk-preview]")).toContain("# external reload edit");
    await fullApp.click("[data-set-yaml-reload]");
    await until("conflict resolved via reload from disk", async () => (await fullApp.$("[data-set-yaml-conflict]")) === null);
    expect(await fullApp.inputValue("[data-set-yaml-text]")).toContain("# external reload edit");
    await until("parsed summary reflects reloaded port 3098", async () => (await fullApp.textContent("[data-set-yaml-summary]"))?.includes(":3098"));
    await until("project card service pill reflects reloaded port 3098", async () =>
      (await fullApp.textContent('[data-set-project="app"] [data-set-service="web"]'))?.includes(":3098"),
    );

    // Trigger a second FILE_CHANGED conflict and test Overwrite with my text.
    const browserDraft = `${editedYaml}# browser edit wins\n`;
    await fullApp.fill("[data-set-yaml-text]", browserDraft);
    writeFileSync(repoYamlPath, `# external disk edit\n${origYaml.replace("port: 3000", "port: 3099")}`);
    await fullApp.click("[data-set-yaml-save]");
    await fullApp.waitForSelector("[data-set-yaml-conflict]");
    expect(await fullApp.textContent("[data-set-yaml-disk-preview]")).toContain("# external disk edit");
    await fullApp.click("[data-set-yaml-overwrite]");
    await until("conflict resolved via overwrite", async () => (await fullApp.$("[data-set-yaml-conflict]")) === null);
    expect(readFileSync(repoYamlPath, "utf8")).toContain("# browser edit wins");
    await fullApp.click("[data-set-yaml-close]");
    await until("yaml editor closed", async () => (await fullApp.$("[data-set-yaml-editor]")) === null);

    // 7. Add a second real local git repo (without cuddy.yaml), create cuddy.yaml from scaffold, rename via inline Edit, archive, and bring back!
    const repo2 = join(scratch, "sandbox-repo");
    mkdirSync(repo2, { recursive: true });
    const gitInit = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repo2 });
    expect(gitInit.exitCode).toBe(0);

    await fullApp.click("[data-set-add-toggle]");
    await fullApp.waitForSelector("[data-set-add-form]");
    await fullApp.fill('[data-set-add-field="source"]', repo2);
    await fullApp.fill('[data-set-add-field="name"]', "sandbox");
    await fullApp.click("[data-set-add-submit]");
    await fullApp.waitForSelector('[data-set-project="sandbox"]');
    expect(await fullApp.getAttribute('[data-set-project="sandbox"] [data-set-yaml-state]', "data-set-yaml-state")).toBe("missing");

    // Create cuddy.yaml from scaffold.
    await fullApp.click('[data-set-proj-yaml="sandbox"]');
    await fullApp.waitForSelector("[data-set-yaml-create-banner]");
    expect(await fullApp.inputValue("[data-set-yaml-text]")).toContain("sandbox");
    await fullApp.click("[data-set-yaml-save]");
    await until("sandbox cuddy.yaml created on disk", () => existsSync(join(repo2, "cuddy.yaml")));
    await until("sandbox badge flips to ok", async () => (await fullApp.getAttribute('[data-set-project="sandbox"] [data-set-yaml-state]', "data-set-yaml-state")) === "ok");
    await fullApp.click("[data-set-yaml-close]");

    // Rename via inline Edit details.
    await fullApp.click('[data-set-proj-edit="sandbox"]');
    await fullApp.waitForSelector('[data-set-edit-form="sandbox"]');
    await fullApp.fill('[data-set-edit-field="name"]', "sandbox-v2");
    await fullApp.click("[data-set-edit-save]");
    await fullApp.waitForSelector('[data-set-project="sandbox-v2"]');
    expect(readFileSync(join(repo2, "cuddy.yaml"), "utf8")).toContain("sandbox-v2");

    // Archive and bring back.
    await fullApp.click('[data-set-proj-archive="sandbox-v2"]');
    await fullApp.waitForSelector('[data-set-archived-project="sandbox-v2"]');
    expect(await fullApp.$('[data-set-project="sandbox-v2"]')).toBeNull();
    await fullApp.click('[data-set-proj-unarchive="sandbox-v2"]');
    await fullApp.waitForSelector('[data-set-project="sandbox-v2"]');

    // 8. Doctor STILL has not been called once before switching to the Doctor sub-tab!
    expect(doctorCalls).toBe(0);

    // 9. Switch to Doctor sub-tab -> runs on demand (doctorCalls === 1), sorted failed -> unknown -> passed, copyable fix command, Re-run increments to 2.
    await fullApp.click('[data-set-tab="doctor"]');
    await fullApp.waitForSelector("[data-set-doctor-list]");
    expect(doctorCalls).toBe(1);

    const checkOrder = await fullApp.$$eval("[data-set-doctor-check]", (els) =>
      els.map((el) => [el.getAttribute("data-set-doctor-check"), el.getAttribute("data-state")]),
    );
    expect(checkOrder).toEqual([
      ["caddy", "failed"],
      ["herdr-remote", "unknown"],
      ["git", "passed"],
      ["sqlite", "passed"],
    ]);
    expect(await fullApp.textContent('[data-set-doctor-check="caddy"] [data-set-doctor-cmd]')).toBe("cuddy daemon start");
    expect(await fullApp.$('[data-set-doctor-check="caddy"] [data-set-copy-cmd="cuddy daemon start"]')).not.toBeNull();
    await settingsShot("03-settings-doctor.png");

    // Dark OS color scheme keeps high-contrast dark ink on the light Sea Chart surface (never unreadable #fca5a5 / #fcd34d).
    await fullApp.emulateMedia({ colorScheme: "dark" });
    const darkColors = await fullApp.evaluate(() => ({
      pillBad: getComputedStyle(document.querySelector(".set-pill.is-bad")!).color,
      badgeFail: getComputedStyle(document.querySelector(".set-doc-badge.is-failed")!).color,
      badgeWarn: getComputedStyle(document.querySelector(".set-doc-badge.is-unknown")!).color,
    }));
    expect(darkColors.pillBad).toBe("rgb(127, 29, 29)");
    expect(darkColors.badgeFail).toBe("rgb(127, 29, 29)");
    expect(darkColors.badgeWarn).toBe("rgb(120, 53, 15)");
    await fullApp.emulateMedia({ colorScheme: "light" });

    // Doctor Copy button gives honest Copied feedback.
    await fullApp.click('[data-set-doctor-check="caddy"] [data-set-copy-cmd="cuddy daemon start"]');
    await until("copy button shows Copied feedback", async () => {
      const btn = await fullApp.$('[data-set-doctor-check="caddy"] [data-set-copy-cmd="cuddy daemon start"]');
      if (!btn) return false;
      const text = (await btn.textContent())?.trim();
      const cls = (await btn.getAttribute("class")) ?? "";
      return text === "Copied" && cls.includes("is-copied");
    });

    await fullApp.click("[data-set-doctor-run]");
    await until("doctor re-run completes", () => doctorCalls === 2);

    // Zero terminal sends across all Settings operations.
    expect(sends().length).toBe(sendsBefore);
  }, 120_000);

  test("Side Panel annotations capture real non-blank crop + viewport PNGs (including lightbox), LLM titles lead pinned task cards while preserving original comment as Message #1, and inline Rename overrides pinned, plain, and agent tasks with zero terminal sends", async () => {
    const parsePngSize = (buf: Buffer): { width: number; height: number } => {
      const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      expect(Array.from(buf.subarray(0, 8))).toEqual(magic);
      expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    };

    const measureImageVariance = async (pngBuf: Buffer): Promise<{ width: number; height: number; nonTransparent: number; distinctColors: number }> => {
      const b64 = pngBuf.toString("base64");
      return await panel.evaluate(async (dataUrl) => {
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        try {
          const canvas = document.createElement("canvas");
          canvas.width = bmp.width;
          canvas.height = bmp.height;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(bmp, 0, 0);
          const { data } = ctx.getImageData(0, 0, bmp.width, bmp.height);
          let nonTransparent = 0;
          const colors = new Set<number>();
          const step = Math.max(1, Math.floor((bmp.width * bmp.height) / 12_000));
          for (let i = 0; i < data.length; i += 4 * step) {
            const a = data[i + 3]!;
            if (a > 0) nonTransparent++;
            const quant = ((data[i]! >> 4) << 8) | ((data[i + 1]! >> 4) << 4) | (data[i + 2]! >> 4);
            colors.add(quant);
          }
          return { width: bmp.width, height: bmp.height, nonTransparent, distinctColors: colors.size };
        } finally {
          bmp.close();
        }
      }, `data:image/png;base64,${b64}`);
    };

    // Ensure a live workspace run on `t4` exists (Slice 2C-UI earlier ended the previous run to test untracked fallback).
    if (!liveRunInTerminal("hc", { machine: null, id: "t4" })) {
      const ws0 = getWorkspaceByTicketId(ticket.id)!;
      const resumed = createRun({
        ticket_id: ticket.id,
        workspace_uid: ws0.uid,
        project: "app",
        folder: ws0.dir,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t4",
        launch_id: "launch-ws-e2e-titles-shots",
        trust: "auto",
        started_by: "you",
      });
      wsRunId = resumed.id;
      wsRunKey = `run:${resumed.id}`;
      await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
    }

    const wsTabId = await worker.evaluate(
      async (port) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(`http://127.0.0.1:${port}/`))?.id ?? null,
      app.port,
    );
    expect(wsTabId).not.toBeNull();
    await panel.bringToFront();
    await panel.setViewportSize({ width: 460, height: 820 });
    await panel.goto(panel.url().replace(/tabId=\d+/, `tabId=${wsTabId}`));
    await until("panel reconnected on workspace tab", async () => (await panel.getAttribute("[data-conn-pill]", "data-state")) === "connected");

    // Pick the live workspace agent (`wsRunKey`) so panel annotations target it cleanly.
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector(`[data-session-key="${wsRunKey}"]`, { timeout: 15_000 });
    await pressInPanel(`[data-session-key="${wsRunKey}"]`);

    // Enable Annotate panel (dev) in Settings.
    await panel.click("[data-settings-toggle]");
    await panel.waitForSelector("[data-settings-pane]:not([hidden])");
    if (!(await panel.isChecked("[data-panel-annotate-toggle]"))) {
      await panel.$eval("[data-panel-annotate-toggle]", (el) => (el as HTMLInputElement).click());
    }
    await panel.waitForSelector("[data-panel-inspect]:not([hidden])");

    // Seed a plain human task & agent plan step so the Tasks tab has real cards and is rich to capture!
    const plainTask = createTask({ ticketSlug: ticket.slug, title: "Audit dark mode contrast", source: "human" });
    const agentStep = createTask({ ticketSlug: ticket.slug, title: "Verify screenshot cropping math", source: "agent" });
    startTask(agentStep.id);

    // Switch to Tasks tab and wait for seeded tasks + loop strip to paint.
    await panel.click('[data-workspace-tab="threads"]');
    await panel.waitForSelector(`[data-task-id="${plainTask.id}"]`);

    // Scroll `.threads-scroll` slightly if scrollable to verify restoreScrollPosition handles scroll containers cleanly.
    const viewportMetrics = await panel.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(".threads-scroll");
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        scroller.scrollTop = Math.min(48, scroller.scrollHeight - scroller.clientHeight);
      }
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        scrollTop: scroller?.scrollTop ?? 0,
      };
    });

    // Drop a real Side Panel annotation on the plain task card inside the Tasks tab!
    const rawComment = "The status pill and title baseline inside this task card should align cleanly on narrow panels";
    await panel.click("[data-panel-inspect]");
    await panel.waitForSelector(".__cuddy-pa-layer");
    await panel.click(`[data-task-id="${plainTask.id}"] .tb-task-top`);
    await panel.waitForSelector(".__cuddy-pa-pop:not([hidden])");
    await panel.fill(".__cuddy-pa-pop-text", rawComment);
    const sendsBeforeAnnotate = sends().length;
    await panel.click(".__cuddy-pa-pop-send");

    const panelAnn = await until("Side Panel Tasks annotation to land in SQLite", () =>
      web.chrome.listAnnotationSummaries().find((a) => a.comment === rawComment),
    ).catch(async (err) => {
      throw new Error(`${(err as Error).message} (toast: ${await toast()})`);
    });
    await until("annotation prompt delivered once", () => sends().length === sendsBeforeAnnotate + 1);
    const storedAnn = getAnnotation(panelAnn.id)!;
    expect(storedAnn.pageUrl).toContain("/cuddy-sidepanel/threads");
    expect(storedAnn.attachments.map((a) => a.kind)).toEqual(["crop", "viewport"]);

    // Verify real PNG files on disk: magic bytes, expected dimensions, AND non-blank rendered Sea Chart pixels!
    const cropAtt = storedAnn.attachments.find((a) => a.kind === "crop")!;
    const viewportAtt = storedAnn.attachments.find((a) => a.kind === "viewport")!;
    const cropPath = join(feedbackRootDir(), cropAtt.relPath);
    const viewportPath = join(feedbackRootDir(), viewportAtt.relPath);
    expect(existsSync(cropPath)).toBe(true);
    expect(existsSync(viewportPath)).toBe(true);

    const cropBuf = readFileSync(cropPath);
    const viewportBuf = readFileSync(viewportPath);
    const expectedScale = Math.min(viewportMetrics.dpr, 2);
    const vpSize = parsePngSize(viewportBuf);
    const cropSize = parsePngSize(cropBuf);
    expect(vpSize).toEqual({
      width: Math.floor(viewportMetrics.width * expectedScale),
      height: Math.floor(viewportMetrics.height * expectedScale),
    });
    expect(cropSize.width).toBeGreaterThan(40);
    expect(cropSize.height).toBeGreaterThan(20);
    expect(cropSize.width).toBeLessThanOrEqual(vpSize.width);
    expect(cropSize.height).toBeLessThanOrEqual(vpSize.height);

    const [vpStats, cropStats] = await Promise.all([measureImageVariance(viewportBuf), measureImageVariance(cropBuf)]);
    expect(vpStats.nonTransparent).toBeGreaterThan(1_000);
    expect(vpStats.distinctColors).toBeGreaterThanOrEqual(6);
    expect(cropStats.nonTransparent).toBeGreaterThan(500);
    expect(cropStats.distinctColors).toBeGreaterThanOrEqual(4);

    // feedback.md must link both PNGs and omit the legacy no-screenshot disclaimer.
    const briefText = readFileSync(storedAnn.briefPath!, "utf8");
    expect(briefText).toContain("pin-1.png");
    expect(briefText).toContain("viewport-annotated.png");
    expect(briefText).not.toContain("No screenshot");
    expect(briefText).not.toContain("captureVisibleTab");

    // Pending triage row shows BOTH the Side Panel target card AND clickable Crop + Viewport thumbnails that open the lightbox!
    const pendingRow = `[data-annotation-id="${panelAnn.id}"]`;
    await panel.waitForSelector(`${pendingRow} [data-panel-target="threads"]`);
    await until("Pending triage thumbnails to load", async () => (await panel.$$(`${pendingRow} .thread-shot:not([data-loading]) img`)).length === 2);
    const pendingKinds = await panel.$$eval(`${pendingRow} .thread-shot-k`, (els) => els.map((e) => e.textContent));
    expect(pendingKinds).toEqual(["Crop", "Viewport"]);
    await panel.click(`${pendingRow} .thread-shot:last-child`);
    await panel.waitForSelector(".shot-lightbox:not([hidden]) img.shot-lightbox-img");
    expect(await panel.textContent(".shot-lightbox-title")).toContain("Viewport");
    await panel.keyboard.press("Escape");
    await until("lightbox closed", () => panel.isHidden(".shot-lightbox"));

    // Export real captured Side Panel PNGs + UI verification shots when PANEL_SHOTS is set.
    if (PANEL_SHOTS) {
      mkdirSync(PANEL_SHOTS, { recursive: true });
      cpSync(viewportPath, join(PANEL_SHOTS, "viewport.png"));
      cpSync(cropPath, join(PANEL_SHOTS, "crop.png"));
      await panel.screenshot({ path: join(PANEL_SHOTS, "panel-pending-triage.png") });
    }

    // Triage with an LLM-authored title (same path as `task_add(title, annotation_id)`):
    // pinned task card must lead with the LLM title, while expanding shows the full original user comment as Message #1 + both thumbnails!
    const sendsBeforeTriageAndRename = sends().length;
    const llmTitle = "Align task card status pill and title baseline";
    const { task: triagedTask } = createTaskForAnnotation(panelAnn.id, {
      title: llmTitle,
      ticketSlug: ticket.slug,
      by: "agent",
    });

    const pinnedCard = `[data-thread-id="${triagedTask.id}"]`;
    await panel.waitForSelector(pinnedCard);
    expect(await panel.textContent(`${pinnedCard} .thread-headline`)).toBe(llmTitle);

    // Expand pinned card: Message #1 preserves the full user comment AND loads BOTH real Crop + Viewport thumbnails!
    await panel.click(`${pinnedCard} .thread-summary`);
    await panel.waitForSelector(`${pinnedCard} .thread-detail`);
    expect(await panel.textContent(`${pinnedCard} .thread-msg:first-child .thread-msg-body`)).toContain(rawComment);
    await until("triaged pinned task thumbnails to load", async () => (await panel.$$(`${pinnedCard} .thread-msg:first-child .thread-shot:not([data-loading]) img`)).length === 2);
    await panel.click(`${pinnedCard} .thread-msg:first-child .thread-shot:first-child`);
    await panel.waitForSelector(".shot-lightbox:not([hidden]) img.shot-lightbox-img");
    expect(await panel.textContent(".shot-lightbox-title")).toContain("Crop");
    await panel.keyboard.press("Escape");
    await until("task lightbox closed", () => panel.isHidden(".shot-lightbox"));

    if (PANEL_SHOTS) {
      await panel.screenshot({ path: join(PANEL_SHOTS, "panel-pinned-llm-title.png") });
    }

    // Inline Rename on the pinned task card: Enter submits -> updates SQLite & headline immediately, preserves Message #1!
    await panel.click(`${pinnedCard} [data-task-rename-open="${triagedTask.id}"]`);
    await panel.waitForSelector(`[data-task-rename-input="${triagedTask.id}"]`);
    await panel.fill(`[data-task-rename-input="${triagedTask.id}"]`, "Tighten task card pill baseline");
    await panel.press(`[data-task-rename-input="${triagedTask.id}"]`, "Enter");
    await until("pinned task renamed in SQLite", () => getTask(triagedTask.id)?.title === "Tighten task card pill baseline");
    await until("pinned card headline updated live", async () => (await panel.textContent(`${pinnedCard} .thread-headline`)) === "Tighten task card pill baseline");
    expect(await panel.textContent(`${pinnedCard} .thread-msg:first-child .thread-msg-body`)).toContain(rawComment);

    // Inline Rename on plain human task: Escape cancels + restores focus, empty rejected inline, Save persists to SQLite!
    const plainRow = `[data-task-id="${plainTask.id}"]`;
    await panel.click(`${plainRow} [data-task-rename-open="${plainTask.id}"]`);
    await panel.waitForSelector(`[data-task-rename-input="${plainTask.id}"]`);
    await panel.fill(`[data-task-rename-input="${plainTask.id}"]`, "Temporary unsaved edit");
    await panel.press(`[data-task-rename-input="${plainTask.id}"]`, "Escape");
    await until("rename form closed on Escape", async () => (await panel.$(`[data-task-rename-form="${plainTask.id}"]`)) === null);
    expect(await panel.evaluate((id) => document.activeElement?.getAttribute("data-task-rename-open") === id, plainTask.id)).toBe(true);
    expect(getTask(plainTask.id)?.title).toBe("Audit dark mode contrast");

    await panel.click(`${plainRow} [data-task-rename-open="${plainTask.id}"]`);
    await panel.fill(`[data-task-rename-input="${plainTask.id}"]`, "   ");
    await panel.click(`[data-task-rename-save="${plainTask.id}"]`);
    await panel.waitForSelector(`[data-task-rename-error="${plainTask.id}"]`);
    expect(await panel.textContent(`[data-task-rename-error="${plainTask.id}"]`)).toBe("Title can't be empty.");
    await panel.fill(`[data-task-rename-input="${plainTask.id}"]`, "Verify dark mode contrast across tabs");
    await panel.click(`[data-task-rename-save="${plainTask.id}"]`);
    await until("plain task renamed in SQLite", () => getTask(plainTask.id)?.title === "Verify dark mode contrast across tabs");
    await until("plain task row updated live", async () => (await panel.textContent(`${plainRow} .tb-task-title`)) === "Verify dark mode contrast across tabs");

    // Inline Rename on agent plan step!
    const stepRow = `[data-task-id="${agentStep.id}"]`;
    await panel.waitForSelector(`${stepRow} [data-task-rename-open="${agentStep.id}"]`);
    await panel.click(`${stepRow} [data-task-rename-open="${agentStep.id}"]`);
    await panel.fill(`[data-task-rename-input="${agentStep.id}"]`, "Verify DPR-capped screenshot cropping");
    await panel.press(`[data-task-rename-input="${agentStep.id}"]`, "Enter");
    await until("agent step renamed in SQLite", () => getTask(agentStep.id)?.title === "Verify DPR-capped screenshot cropping");
    await until("agent step title updated live", async () => (await panel.textContent(`${stepRow} .tb-step-title`)) === "Verify DPR-capped screenshot cropping");

    if (PANEL_SHOTS) {
      await panel.screenshot({ path: join(PANEL_SHOTS, "panel-after-inline-renames.png") });
    }

    // Zero terminal keystrokes across triage + all inline renames!
    expect(sends().length).toBe(sendsBeforeTriageAndRename);
  }, 120_000);

  test("a plain left click reaches a mouse-tracking TUI (Claude Code's Jump to bottom) as one SGR press + release; drag-select, Shift-click and a program without tracking send nothing", async () => {
    // Every key a Side Panel viewer types into t4, in order, as the hc stand-in recorded it.
    const typedToT4 = () =>
      (standins.calls("hc") as unknown as { typed?: unknown; to?: string }[])
        .filter((c) => typeof c.typed === "string" && c.to === "t4")
        .map((c) => c.typed as string)
        .join("");
    const clickReport = /\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m/;

    await panel.bringToFront();
    await panel.setViewportSize({ width: 460, height: 820 });
    if (!(await panel.isHidden("[data-settings-pane]"))) await panel.click("[data-settings-toggle]");
    await pressInPanel("[data-session-trigger]");
    await panel.waitForSelector(`[data-session-key="${wsRunKey}"]`);
    await pressInPanel(`[data-session-key="${wsRunKey}"]`);
    await panel.click('[data-workspace-tab="terminal"]');
    await panel.waitForSelector(".term-box .xterm-screen");

    // Claude Code's fullscreen TUI: alternate screen, button + drag tracking, SGR coordinates.
    standins.hcOutput("t4", "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H\r\n\r\n  JUMP-TO-BOTTOM-TARGET");
    await until("the TUI painted in the panel", async () => ((await panel.textContent(".term-box .xterm-rows")) ?? "").includes("JUMP-TO-BOTTOM-TARGET"));
    const box = (await panel.locator(".term-box .xterm-screen").boundingBox())!;
    const rows = await panel.$$eval(".term-box .xterm-rows > div", (els) => els.length);
    const x = box.x + 40;
    const y = box.y + (box.height / rows) * 2.5; // the middle of row 3
    const before = typedToT4();

    await panel.mouse.click(x, y);
    const sent = await until("the click reported to the program", () => clickReport.exec(typedToT4().slice(before.length)));
    expect(Number(sent[2])).toBe(3);
    expect(Number(sent[1])).toBeGreaterThanOrEqual(1);
    expect(typedToT4().slice(before.length)).toBe(sent[0]); // exactly one press + release, nothing else

    // A drag selects text locally, as before: nothing reaches the program.
    const afterClick = typedToT4();
    await panel.mouse.move(x, y);
    await panel.mouse.down();
    await panel.mouse.move(x + 120, y, { steps: 6 });
    await panel.mouse.up();
    // Shift-click is the terminal convention for selecting under a mouse-aware TUI: local too.
    await panel.keyboard.down("Shift");
    await panel.mouse.click(x + 20, y);
    await panel.keyboard.up("Shift");
    await Bun.sleep(300);
    expect(typedToT4()).toBe(afterClick);

    // A plain click after the selection clears it and reaches the program again.
    await panel.mouse.click(x, y);
    await until("the second click reported", () => clickReport.test(typedToT4().slice(afterClick.length)));

    // The program turns tracking off and leaves fullscreen: clicks are xterm's alone again.
    standins.hcOutput("t4", "\x1b[?1002l\x1b[?1000l\x1b[?1006l\x1b[?1049l\r\nTRACKING-OFF-MARK");
    await until("tracking turned off in the panel", async () => ((await panel.textContent(".term-box .xterm-rows")) ?? "").includes("TRACKING-OFF-MARK"));
    const afterOff = typedToT4();
    await panel.mouse.click(x, y);
    await Bun.sleep(300);
    expect(typedToT4()).toBe(afterOff);
  }, 120_000);

  // Last: it restarts the browser, closing every page.
  test("a browser started again comes up paired: a Side Panel opened at once waits for the worker's read of the stored settings, then shows both saved hubs and connects", async () => {
    const port = portOf(hub);
    const hubs = [
      { id: "hub-home", name: "Home hub", host: "127.0.0.1", port, token, updatedAt: 1 },
      { id: "hub-work", name: "Work hub", host: "192.168.0.48", port: 8558, token: "tok-work", updatedAt: 1 },
    ];
    await worker.evaluate(
      async ({ port, token, hubs }) => {
        // clear(), which the extension never calls (so its own typings, chrome.d.ts, leave out).
        await (chrome.storage.local as unknown as { clear(): Promise<void> }).clear();
        await chrome.storage.local.set({ cuddy_settings: { host: "127.0.0.1", port, token }, cuddy_saved_hubs: hubs });
      },
      { port, token, hubs },
    );
    // The browser starting again on the same profile starts the worker, which reads its settings before any page writes one.
    await context.close();
    ({ context, worker } = await launchBrowser());
    // The panel opens at once, without waiting for that read.
    const fresh = await context.newPage();
    await fresh.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
    await until("the panel to connect with the stored token", async () => (await fresh.getAttribute("[data-conn-pill]", "data-state")) === "connected");
    if (await fresh.isHidden("[data-settings-pane]")) await fresh.click("[data-settings-toggle]");
    await until("the saved hub listed, active", async () => (await fresh.getAttribute('[data-hub-id="hub-home"]', "data-active")) === "true");
    expect(await fresh.textContent('[data-hub-id="hub-home"] .hub-name')).toBe("Home hub");
    expect(await fresh.textContent('[data-hub-id="hub-work"] .hub-name')).toBe("Work hub");
    expect(await fresh.isHidden("[data-banner]")).toBe(true);
    await fresh.close();

    const stored = await worker.evaluate(() => (chrome.storage.local as unknown as { get(keys: null): Promise<Record<string, unknown>> }).get(null));
    expect(stored.cuddy_settings).toEqual({ host: "127.0.0.1", port, token });
    expect(stored.cuddy_saved_hubs).toEqual(hubs);
  }, 60_000);
});
