/**
 * The hub's half of Settings: platform config (`~/.cuddy/config.yaml`), Projects &
 * `cuddy.yaml` management, bounded on-demand Live Doctor, and Chrome WS RPCs
 * (`settings.*`), including security invariants.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import type { Terminal } from "../src/core/agents/terminal";
import { resetCaddyPaths, setCaddyPaths, writeCaddyPid } from "../src/core/caddy";
import { doctorFixParts, sortDoctorChecks, type ChromeDoctorCheck } from "../src/core/chrome-protocol";
import {
  clearPinnedChromeOrigin,
  ensureChromeToken,
  pinChromeOrigin,
  rotateChromeToken,
} from "../src/core/chrome-token";
import { parseConfig } from "../src/core/config";
import { resetDbPath, setDbPath } from "../src/core/db";
import type { CheckResult } from "../src/core/doctor";
import { DOCTOR_TTL_MS, runDoctorSubprocess } from "../src/core/doctor-run";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { setRaceSeam } from "../src/core/pinned-file";
import { resetLanAddress, setLanAddress } from "../src/core/previews";
import { addProject } from "../src/core/project-add";
import { createProjectConfig, MAX_FILE_BYTES, suggestedProjectConfigYaml } from "../src/core/project-files";
import { addWorkspaceRepo, archiveProject, listProjects, registerProject, registerWorkspace } from "../src/core/registry";
import { SILENT } from "../src/core/services";
import { createTicket, getTicketBySlug } from "../src/core/tickets";
import {
  EDITABLE_SETTINGS,
  FILE_ONLY_SETTINGS,
  loadUserConfig,
  resetUserConfigPath,
  setUserConfigPath,
  userConfigPath,
} from "../src/core/user-config";
import { AGENT_ALLOWED_VERBS } from "../src/core/verbs";
import { listWorkspaces } from "../src/core/workspaces";
import { CuddyError } from "../src/ui";
import { chromeControlSocketHandler, type ChromeControlSocket } from "../src/server/chrome";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { EXT_ORIGIN } from "./chrome-socket";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

const HC: HcFixture = {
  server: { name: "dev-server", version: "0.1.21", pid: 7777 },
  machines: [],
  terminals: [
    { address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle", app: "claude-code" } },
  ],
  screens: { t1: "> ready\n" },
};

const VALID_YAML = `# Project comment kept
project:
  name: alpha
  workspaces_dir: ~/workspaces/alpha
  base_branch: main
  max_workspaces: 4
  default_template: node
  sync_files:
    - .env.local
services:
  api:
    path: services/api
    port: 4000
    start: bun run api
    pre_start: echo pre
    setup: bun run migrate
    addressable: true
    hostname: api-svc
    health:
      http: /healthz
    install:
      run: bun install
      inputs: [package.json]
  web:
    path: apps/web
    port: 3000
    start: bun run web
    addressable: true
    depends_on:
      - api
`;

class SettingsSocket {
  readonly ws: WebSocket;
  readonly messages: Record<string, any>[] = [];
  closed = false;
  closeCode: number | null = null;
  private n = 0;

  constructor(port: number | undefined, origin = EXT_ORIGIN) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/chrome/ws`, { headers: { origin } } as unknown as string[]);
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") this.messages.push(JSON.parse(ev.data));
    });
    this.ws.addEventListener("close", (ev) => {
      this.closed = true;
      this.closeCode = ev.code;
    });
  }

  async hello(token: string): Promise<Record<string, any>> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      await new Promise((r) => this.ws.addEventListener("open", r, { once: true }));
    }
    this.ws.send(JSON.stringify({ type: "hello", token, version: 1, extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }));
    return this.next((m) => m.type === "welcome");
  }

  async next(pred: (m: Record<string, any>) => boolean): Promise<Record<string, any>> {
    let found: Record<string, any> | undefined;
    expect(await eventually(() => (found = this.messages.find(pred)) !== undefined)).toBe(true);
    return found!;
  }

  async request(type: string, body: Record<string, unknown>, resultType: string): Promise<Record<string, any>> {
    const requestId = `req-${++this.n}`;
    this.ws.send(JSON.stringify({ type, requestId, ...body }));
    return this.next((m) => m.type === resultType && m.requestId === requestId);
  }

  close(): void {
    this.ws.close();
  }
}

function initGitRepo(parent: string, name: string, yamlText?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", dir]);
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
  if (yamlText !== undefined) {
    writeFileSync(join(dir, "cuddy.yaml"), yamlText);
    spawnSync("git", ["add", "cuddy.yaml"], { cwd: dir });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add cuddy.yaml"], { cwd: dir });
  }
  return dir;
}

function initBareRepo(parent: string, name: string, yamlText?: string): string {
  const seed = initGitRepo(parent, `${name}-seed`, yamlText);
  const bare = join(parent, `${name}.git`);
  spawnSync("git", ["clone", "--bare", "-q", seed, bare]);
  return bare;
}

let savedCuddyHome: string | undefined;
let home: string;
let standins: Standins;
let web: WebContext;
let server: ReturnType<typeof startServer> | null = null;
let token: string;
let sendCalls: { ref: unknown; text: string }[];
let doctorRuns: number;
let doctorMock: (opts?: { signal?: AbortSignal }) => Promise<CheckResult[]>;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return false;
    return true;
  }
}

function bootServer(
  customRunDoctor?: (opts?: { signal?: AbortSignal }) => Promise<CheckResult[]>,
  opts: { now?: () => number } = {},
) {
  sendCalls = [];
  doctorRuns = 0;
  doctorMock =
    customRunDoctor ??
    (async () => {
      doctorRuns++;
      return [
        { name: "database", state: "passed", detail: "Schema up to date." },
        { name: "caddy", state: "failed", detail: "Caddy is not running.", fix: "Start Caddy:\ncuddy daemon start" },
        { name: "gh", state: "unknown", detail: "Could not reach GitHub CLI." },
      ];
    });
  const baseHc = hcTerminal({ env: { ...process.env, ...standins.env } });
  const spyHc: Terminal = {
    ...baseHc,
    send: async (ref, text, sendOpts) => {
      sendCalls.push({ ref, text });
      return baseHc.send(ref, text, sendOpts);
    },
  };
  const spyTmux: Terminal = {
    ...spyHc,
    id: "tmux",
    label: "tmux",
    can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },
    attach: undefined,
  };
  web = webContext({
    backends: { hc: spyHc, tmux: spyTmux },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    supervising: true,
    regions: regionsNow,
    runDoctor: (doctorOpts) => doctorMock(doctorOpts),
    ...(opts.now ? { now: opts.now } : {}),
  });
  server = startServer(0, "127.0.0.1", () => web);
  return server;
}

beforeEach(() => {
  savedCuddyHome = process.env.CUDDY_HOME;
  home = tmpDir();
  process.env.CUDDY_HOME = home;
  setDbPath(join(home, ".cuddy", "cuddy.db"));
  setUserConfigPath(join(home, ".cuddy", "config.yaml"));
  setLogPath(join(home, ".cuddy", "logs"));
  setCaddyPaths({
    caddyfile: join(home, ".cuddy", "Caddyfile"),
    pid: join(home, ".cuddy", "caddy.pid"),
    log: join(home, ".cuddy", "caddy.log"),
  });
  token = ensureChromeToken();
  standins = makeStandins({ hc: HC });
  bootServer();
});

afterEach(() => {
  setRaceSeam(null);
  server?.stop(true);
  server = null;
  web.stop();
  resetLanAddress();
  resetCaddyPaths();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  if (savedCuddyHome === undefined) delete process.env.CUDDY_HOME;
  else process.env.CUDDY_HOME = savedCuddyHome;
  cleanupTmpDirs();
});

// ── 1. User Config ──────────────────────────────────────────────────────────

describe("user config (settings.config.get / settings.config.set)", () => {
  test("saves all 5 EDITABLE_SETTINGS preserving comments, resets defaults cleanly, and surfaces retired keys + invalid preview_port", async () => {
    writeFileSync(
      userConfigPath(),
      [
        "# Personal machine settings",
        "org: cuddy",
        "serve_host: 0.0.0.0",
        "previews: true",
        "preview_domain: preview.example.com",
        'preview_port: "not-a-port"',
        "preview_domains:",
        "  - dev.example.com",
        "rules: []",
        "fuel_warn_pct: 80",
        "custom_note: keep-me",
        "",
      ].join("\n"),
    );

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      const got = await sock.request("settings.config.get", {}, "settings.config.result");
      expect(got.ok).toBe(true);
      expect(got.state.path).toBe(userConfigPath());
      expect(got.state.editable).toEqual([...EDITABLE_SETTINGS]);
      expect(got.state.fileOnly).toEqual([...FILE_ONLY_SETTINGS]);
      expect(got.state.retired).toEqual(["rules", "fuel_warn_pct"]);
      expect(got.state.config).toEqual({
        org: "cuddy",
        base_domain: "dev.localhost",
        quiet_nudges: false,
        min_free_memory_mb: 1024,
        terminal_backend: "hc",
        require_pairing: false,
        serve_host: "0.0.0.0",
        previews: true,
        preview_domain: "preview.example.com",
        preview_port: null,
        preview_port_invalid: true,
        preview_domains: ["dev.example.com"],
      });

      const saved = await sock.request(
        "settings.config.set",
        {
          updates: {
            org: "acme",
            base_domain: "work.localhost",
            quiet_nudges: true,
            min_free_memory_mb: 2048,
            terminal_backend: "tmux",
          },
        },
        "settings.config.set.result",
      );
      expect(saved.ok).toBe(true);
      expect(saved.changed.sort()).toEqual([...EDITABLE_SETTINGS].sort());
      expect(saved.state.config.org).toBe("acme");
      expect(saved.state.config.base_domain).toBe("work.localhost");
      expect(saved.state.config.quiet_nudges).toBe(true);
      expect(saved.state.config.min_free_memory_mb).toBe(2048);
      expect(saved.state.config.terminal_backend).toBe("tmux");

      // terminal_backend change broadcasts backend.updated AND triggers session refresh
      const backendPush = await sock.next((m) => m.type === "backend.updated");
      expect(backendPush.terminalBackend.id).toBe("tmux");
      const sessionsPush = await sock.next((m) => m.type === "sessions.updated");
      expect(Array.isArray(sessionsPush.sessions)).toBe(true);

      // Comments and unknown keys are preserved in config.yaml
      const textAfterSave = readFileSync(userConfigPath(), "utf8");
      expect(textAfterSave).toContain("# Personal machine settings");
      expect(textAfterSave).toContain("custom_note: keep-me");
      expect(textAfterSave).toContain("org: acme");
      expect(textAfterSave).toContain("terminal_backend: tmux");

      // Resetting back to defaults strips the default lines while keeping comments and file-only keys
      const reset = await sock.request(
        "settings.config.set",
        {
          updates: {
            org: "cuddy",
            base_domain: "dev.localhost",
            quiet_nudges: false,
            min_free_memory_mb: 1024,
            terminal_backend: "hc",
          },
        },
        "settings.config.set.result",
      );
      expect(reset.ok).toBe(true);
      expect(reset.changed.sort()).toEqual([...EDITABLE_SETTINGS].sort());
      const textAfterReset = readFileSync(userConfigPath(), "utf8");
      expect(textAfterReset).toContain("# Personal machine settings");
      expect(textAfterReset).toContain("custom_note: keep-me");
      expect(textAfterReset).not.toMatch(/^org:/m);
      expect(textAfterReset).not.toMatch(/^base_domain:/m);
      expect(textAfterReset).not.toMatch(/^quiet_nudges:/m);
      expect(textAfterReset).not.toMatch(/^min_free_memory_mb:/m);
      expect(textAfterReset).not.toMatch(/^terminal_backend:/m);
      expect(sendCalls).toEqual([]);
    } finally {
      sock.close();
    }
  });

  test("rejects require_pairing (PAIRING_SET_IN_FILE), all file-only settings (FILE_ONLY_SETTING), unknown/proto keys, and base_domain overlapping phone previews, leaving file untouched", async () => {
    const initial = [
      "# Keep untouched on refusal",
      "org: keeporg",
      "previews: true",
      "preview_domain: preview.home.test",
      "",
    ].join("\n");
    writeFileSync(userConfigPath(), initial);
    setLanAddress("192.168.0.10");

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      const pairing = await sock.request(
        "settings.config.set",
        { updates: { org: "mutated", require_pairing: true } },
        "settings.config.set.result",
      );
      expect(pairing.ok).toBe(false);
      expect(pairing.code).toBe("PAIRING_SET_IN_FILE");
      expect(pairing.field).toBe("require_pairing");
      expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);

      for (const key of ["serve_host", "previews", "preview_domain", "preview_port", "preview_domains"] as const) {
        const res = await sock.request(
          "settings.config.set",
          { updates: { org: "mutated", [key]: key === "preview_domains" ? ["evil.com"] : key === "previews" ? false : "0.0.0.0" } },
          "settings.config.set.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("FILE_ONLY_SETTING");
        expect(res.field).toBe(key);
        expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);
      }

      // Unknown key + prototype key via raw JSON
      const unknownReqId = "req-proto-test";
      sock.ws.send(`{"type":"settings.config.set","requestId":"${unknownReqId}","updates":{"__proto__":1}}`);
      const protoRes = await sock.next((m) => m.type === "settings.config.set.result" && m.requestId === unknownReqId);
      expect(protoRes.ok).toBe(false);
      expect(protoRes.code).toBe("SETTING_INVALID");
      expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);

      // base_domain overlapping active phone previews
      const overlap = await sock.request(
        "settings.config.set",
        { updates: { base_domain: "home.test" } },
        "settings.config.set.result",
      );
      expect(overlap.ok).toBe(false);
      expect(overlap.code).toBe("SETTING_INVALID");
      expect(overlap.field).toBe("base_domain");
      expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);
      expect(loadUserConfig().org).toBe("keeporg");
    } finally {
      sock.close();
    }
  });

  test("rejects wrong JSON types (null, undefined, string/number/float/negative/array/object) in settings.config.set with SETTING_INVALID and field, leaving config.yaml untouched", async () => {
    const initial = "# Strictly typed config\norg: keeporg\nquiet_nudges: false\nmin_free_memory_mb: 1024\n";
    writeFileSync(userConfigPath(), initial);

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      const invalidCases: Array<{ updates: Record<string, unknown>; field: string }> = [
        { updates: { org: null }, field: "org" },
        { updates: { org: 123 }, field: "org" },
        { updates: { base_domain: ["dev.localhost"] }, field: "base_domain" },
        { updates: { terminal_backend: { id: "hc" } }, field: "terminal_backend" },
        { updates: { quiet_nudges: "true" }, field: "quiet_nudges" },
        { updates: { org: "acme", quiet_nudges: null }, field: "quiet_nudges" },
        { updates: { min_free_memory_mb: 1.5 }, field: "min_free_memory_mb" },
        { updates: { min_free_memory_mb: -1 }, field: "min_free_memory_mb" },
        { updates: { min_free_memory_mb: "512" }, field: "min_free_memory_mb" },
        { updates: { min_free_memory_mb: null }, field: "min_free_memory_mb" },
      ];
      for (const tc of invalidCases) {
        const res = await sock.request(
          "settings.config.set",
          { updates: tc.updates },
          "settings.config.set.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("SETTING_INVALID");
        expect(res.field).toBe(tc.field);
        expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);
      }

      // Direct JS caller passing explicit undefined own property is also rejected
      let directErr: unknown = null;
      try {
        await web.chrome.updateUserConfigSettings({ org: undefined });
      } catch (err) {
        directErr = err;
      }
      expect(directErr).toBeInstanceOf(CuddyError);
      expect((directErr as CuddyError).code).toBe("SETTING_INVALID");
      expect((directErr as CuddyError).detail?.field).toBe("org");
      expect(readFileSync(userConfigPath(), "utf8")).toBe(initial);
    } finally {
      sock.close();
    }
  });

  test("serializes non-finite and out-of-range preview_port values (.inf, -.inf, 0, -1, 70000, 8580.5) safely as null + preview_port_invalid: true", async () => {
    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      for (const rawPort of [".inf", "-.inf", ".nan", "0", "-1", "70000", "8580.5"]) {
        writeFileSync(userConfigPath(), `org: cuddy\npreview_port: ${rawPort}\n`);
        const res = await sock.request("settings.config.get", {}, "settings.config.result");
        expect(res.ok).toBe(true);
        expect(res.state.config.preview_port).toBeNull();
        expect(res.state.config.preview_port_invalid).toBe(true);
      }

      // Valid port serializes as number with preview_port_invalid: false
      writeFileSync(userConfigPath(), "org: cuddy\npreview_port: 8580\n");
      const valid = await sock.request("settings.config.get", {}, "settings.config.result");
      expect(valid.ok).toBe(true);
      expect(valid.state.config.preview_port).toBe(8580);
      expect(valid.state.config.preview_port_invalid).toBe(false);

      // Absent port serializes as null with preview_port_invalid: false
      writeFileSync(userConfigPath(), "org: cuddy\n");
      const absent = await sock.request("settings.config.get", {}, "settings.config.result");
      expect(absent.ok).toBe(true);
      expect(absent.state.config.preview_port).toBeNull();
      expect(absent.state.config.preview_port_invalid).toBe(false);
    } finally {
      sock.close();
    }
  });

  test("settings.config.set reloads Caddy asynchronously without blocking WS and still broadcasts backend.updated when Caddy reload fails", async () => {
    const binDir = tmpDir();
    const fakeCaddy = join(binDir, "caddy");
    writeFileSync(
      fakeCaddy,
      `#!/bin/sh
if [ "$1" = "reload" ]; then
  sleep 0.25
  echo "simulated caddy admin reload failure" >&2
  exit 1
fi
exit 0
`,
      { mode: 0o755 },
    );
    // Mark Caddy as "running" using our own live PID so regenerateAndReloadAsync invokes fake caddy reload.
    writeCaddyPid(process.pid);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      const savePromise = sock.request(
        "settings.config.set",
        { updates: { base_domain: "async-caddy.localhost", terminal_backend: "tmux" } },
        "settings.config.set.result",
      );
      // Event loop remains responsive while caddy reload sleeps 250ms
      sock.ws.send(JSON.stringify({ type: "ping" }));
      const pong = await sock.next((m) => m.type === "pong");
      expect(pong.type).toBe("pong");

      const res = await savePromise;
      expect(res.ok).toBe(true);
      expect(res.state.config.base_domain).toBe("async-caddy.localhost");
      expect(res.state.config.terminal_backend).toBe("tmux");

      const backendPush = await sock.next((m) => m.type === "backend.updated");
      expect(backendPush.terminalBackend.id).toBe("tmux");
    } finally {
      process.env.PATH = prevPath;
      sock.close();
    }
  });

  test("revoked credentials refuse all 9 settings.* WS requests with exact *.result types and close 1008", async () => {
    const cases: Array<{ type: string; body: Record<string, unknown>; resultType: string }> = [
      { type: "settings.config.get", body: {}, resultType: "settings.config.result" },
      { type: "settings.config.set", body: { updates: { org: "acme" } }, resultType: "settings.config.set.result" },
      { type: "settings.projects.list", body: {}, resultType: "settings.projects.list.result" },
      { type: "settings.project.add", body: { source: "/tmp/x" }, resultType: "settings.project.add.result" },
      { type: "settings.project.edit", body: { project: "alpha", name: "beta" }, resultType: "settings.project.edit.result" },
      { type: "settings.project.archive", body: { name: "alpha", archived: true }, resultType: "settings.project.archive.result" },
      { type: "settings.project.yaml.get", body: { project: "alpha" }, resultType: "settings.project.yaml.result" },
      { type: "settings.project.yaml.save", body: { project: "alpha", text: "", was: null }, resultType: "settings.project.yaml.save.result" },
      { type: "settings.doctor.run", body: {}, resultType: "settings.doctor.result" },
    ];

    // 1. Deterministic per-message check: every one of the 9 settings.* requests emits its exact *.result with code REVOKED and closes 1008.
    const staleToken = token;
    token = rotateChromeToken();
    for (const c of cases) {
      const sent: Record<string, any>[] = [];
      const closes: { code?: number; reason?: string }[] = [];
      const fakeWs = {
        readyState: 1,
        data: {
          kind: "chrome",
          bridge: web.chrome,
          expectedToken: staleToken,
          requestOrigin: EXT_ORIGIN,
          originStamp: null,
          clientId: `rev-test-${c.type}`,
          authed: true,
          authTimer: null,
          unregisterChrome: null,
        } satisfies ChromeControlSocket,
        sendText: (text: string) => sent.push(JSON.parse(text)),
        close: (code?: number, reason?: string) => {
          closes.push({ code, reason });
        },
      };
      const requestId = `rev-unit-${c.type}`;
      chromeControlSocketHandler.message(fakeWs as any, JSON.stringify({ type: c.type, requestId, ...c.body }));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        type: c.resultType,
        requestId,
        ok: false,
        code: "REVOKED",
      });
      expect(closes).toEqual([{ code: 1008, reason: "token rotated" }]);
    }

    // 2. End-to-end live WS revocation on token rotation + origin pin change
    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      token = rotateChromeToken();
      sock.ws.send(JSON.stringify({ type: "settings.config.get", requestId: "rev-live-1" }));
      expect(await eventually(() => sock.closed)).toBe(true);
      expect(sock.closeCode).toBe(1008);
      expect(sock.messages.some((m) => m.code === "REVOKED")).toBe(true);
    } finally {
      sock.close();
    }

    const sock2 = new SettingsSocket(server!.port);
    try {
      await sock2.hello(token);
      clearPinnedChromeOrigin();
      pinChromeOrigin("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
      sock2.ws.send(JSON.stringify({ type: "settings.config.get", requestId: "rev-origin" }));
      expect(await eventually(() => sock2.closed)).toBe(true);
      expect(sock2.closeCode).toBe(1008);
    } finally {
      sock2.close();
    }
  });
});

// ── 2. Projects & cuddy.yaml ────────────────────────────────────────────────

describe("projects & cuddy.yaml management", () => {
  test("settings.projects.list returns live+archived sorted with configSummary, yamlState (ok/missing/invalid/refused), and multi-repo workspaceRepos", async () => {
    const reposRoot = tmpDir();
    const alphaRepo = initGitRepo(reposRoot, "alpha", VALID_YAML);
    const bareRepo = initGitRepo(reposRoot, "beta");
    const brokenRepo = initGitRepo(reposRoot, "gamma", "project:\n  name: gamma\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: .\n    port: 3000\n    start: echo hi\n    depends_on: [ghost]\n");
    const symRepo = initGitRepo(reposRoot, "delta");
    const outside = tmpDir();
    writeFileSync(join(outside, "secret.yaml"), VALID_YAML);
    symlinkSync(join(outside, "secret.yaml"), join(symRepo, "cuddy.yaml"));
    const archivedRepo = initGitRepo(reposRoot, "zeta", VALID_YAML);

    registerProject("alpha", alphaRepo);
    registerProject("beta", bareRepo);
    registerProject("gamma", brokenRepo);
    registerProject("delta", symRepo);
    registerProject("zeta", archivedRepo);
    archiveProject("zeta");

    const ticket = createTicket({ project: "alpha", title: "Multi-repo task" });
    const wsDir = join(reposRoot, "ws", "alpha", "feat-1");
    registerWorkspace("alpha", alphaRepo, {
      dir: wsDir,
      branch: "feat-1",
      index: 0,
      created_at: new Date().toISOString(),
      ticket_id: ticket.id,
      layout: "folder",
    });
    const ws = listWorkspaces({ project: "alpha" })[0]!;
    addWorkspaceRepo(
      ws.uid,
      { project: "beta", repo_path: bareRepo, branch: "feat-1", worktree_dir: join(wsDir, "beta") },
      {},
    );

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      const res = await sock.request("settings.projects.list", {}, "settings.projects.list.result");
      expect(res.ok).toBe(true);
      const names = res.projects.map((p: any) => p.name);
      expect(names).toEqual(["alpha", "beta", "delta", "gamma", "zeta"]);

      const alpha = res.projects.find((p: any) => p.name === "alpha");
      expect(alpha.present).toBe(true);
      expect(alpha.archived).toBe(false);
      expect(alpha.yamlState).toBe("ok");
      expect(alpha.yamlError).toBeNull();
      expect(alpha.workspaces).toBe(1);
      expect(alpha.configSummary).toMatchObject({
        name: "alpha",
        baseBranch: "main",
        maxWorkspaces: 4,
        defaultTemplate: "node",
        syncFilesCount: 1,
        serviceCount: 2,
      });
      expect(alpha.configSummary.services).toEqual([
        {
          name: "api",
          path: "services/api",
          port: 4000,
          addressable: true,
          hostname: "api-svc",
          hasHealth: true,
          hasInstall: true,
          hookCount: 2,
          dependsOn: [],
        },
        {
          name: "web",
          path: "apps/web",
          port: 3000,
          addressable: true,
          hostname: "web",
          hasHealth: false,
          hasInstall: false,
          hookCount: 0,
          dependsOn: ["api"],
        },
      ]);
      expect(alpha.workspaceRepos).toHaveLength(1);
      expect(alpha.workspaceRepos[0]).toMatchObject({
        branch: "feat-1",
        dir: wsDir,
        layout: "folder",
        ticketSlug: ticket.slug,
      });
      expect(alpha.workspaceRepos[0].repos.map((r: any) => r.project)).toEqual(["alpha", "beta"]);

      const beta = res.projects.find((p: any) => p.name === "beta");
      expect(beta.yamlState).toBe("missing");
      expect(beta.configSummary).toBeNull();

      const gamma = res.projects.find((p: any) => p.name === "gamma");
      expect(gamma.yamlState).toBe("invalid");
      expect(gamma.yamlError).toContain("ghost");

      const delta = res.projects.find((p: any) => p.name === "delta");
      expect(delta.yamlState).toBe("refused");
      expect(delta.yamlError).toContain("leads out of");

      const zeta = res.projects.find((p: any) => p.name === "zeta");
      expect(zeta.archived).toBe(true);
      expect(zeta.yamlState).toBeNull();
      expect(zeta.yamlError).toBeNull();
      expect(zeta.configSummary).toBeNull();
    } finally {
      sock.close();
    }
  });

  test("settings.project.add registers local repos (with & without cuddy.yaml), clones bare repo async with ~ expansion, and refuses invalid/existing inputs", async () => {
    const reposRoot = tmpDir();
    const withYaml = initGitRepo(reposRoot, "alpha", VALID_YAML);
    const noYaml = initGitRepo(reposRoot, "plain-lib");
    const duplicate = initGitRepo(reposRoot, "alpha-copy", VALID_YAML);
    const notGit = join(reposRoot, "not-a-repo");
    mkdirSync(notGit, { recursive: true });
    const bare = initBareRepo(reposRoot, "remote-app", VALID_YAML.replace("name: alpha", "name: remote-app"));

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      // 1. Register local repo with cuddy.yaml
      const r1 = await sock.request("settings.project.add", { source: withYaml }, "settings.project.add.result");
      expect(r1.ok).toBe(true);
      expect(r1.project).toEqual({ name: "alpha", repo: withYaml, cloned: false, hasConfig: true });

      // 2. Register local repo without cuddy.yaml (even with explicit name, hasConfig reflects actual file)
      const r2 = await sock.request(
        "settings.project.add",
        { source: noYaml, name: "plain" },
        "settings.project.add.result",
      );
      expect(r2.ok).toBe(true);
      expect(r2.project).toEqual({ name: "plain", repo: noYaml, cloned: false, hasConfig: false });

      // 3. Refuse missing directory (field: source)
      const missing = await sock.request(
        "settings.project.add",
        { source: join(reposRoot, "does-not-exist") },
        "settings.project.add.result",
      );
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("NOT_FOUND");
      expect(missing.field).toBe("source");

      // 4. Refuse non-git directory (field: source)
      const badGit = await sock.request("settings.project.add", { source: notGit }, "settings.project.add.result");
      expect(badGit.ok).toBe(false);
      expect(badGit.code).toBe("NOT_GIT_REPO");
      expect(badGit.field).toBe("source");

      // 5. Refuse already-registered project name at a different path (PROJECT_EXISTS)
      const dup = await sock.request("settings.project.add", { source: duplicate }, "settings.project.add.result");
      expect(dup.ok).toBe(false);
      expect(dup.code).toBe("PROJECT_EXISTS");

      // 6. Async git clone from file:// bare repo with `~` in dir, keeping WS ping responsive
      const clonePromise = sock.request(
        "settings.project.add",
        { source: `file://${bare}`, dir: "~/cloned-repos/remote-app" },
        "settings.project.add.result",
      );
      sock.ws.send(JSON.stringify({ type: "ping" }));
      const pong = await sock.next((m) => m.type === "pong");
      expect(pong.type).toBe("pong");

      const cloned = await clonePromise;
      expect(cloned.ok).toBe(true);
      const expectedTarget = join(home, "cloned-repos", "remote-app");
      expect(cloned.project).toEqual({ name: "remote-app", repo: expectedTarget, cloned: true, hasConfig: true });
      expect(existsSync(join(expectedTarget, ".git"))).toBe(true);
      expect(sendCalls).toEqual([]);
    } finally {
      sock.close();
    }
  });

  test("addProject in SILENT mode enforces bounded clone timeout, kills grandchild processes, passes -c protocol.ext.allow=never --, and cleans up only staging dir", async () => {
    // Use a fake git wrapper on PATH that verifies hardened argv, spawns a background `sleep 30`
    // grandchild WITHOUT `exec`, writes into the staging target, and hangs until timed out.
    const binDir = tmpDir();
    const targetParent = tmpDir();
    const targetDir = join(targetParent, "stalled-clone");
    const pidFile = join(tmpDir(), "clone-grandchild.pid");
    const argvFile = join(tmpDir(), "clone-argv.txt");
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh
printf '%s\\n' "$@" > "${argvFile}"
has_clone=0
for arg in "$@"; do
  if [ "$arg" = "clone" ]; then has_clone=1; fi
done
if [ "$has_clone" = "1" ]; then
  if [ "$GIT_TERMINAL_PROMPT" != "0" ]; then exit 42; fi
  target=""
  for arg in "$@"; do target="$arg"; done
  mkdir -p "$target"
  echo partial > "$target/partial.txt"
  sleep 30 &
  echo $! > "${pidFile}"
  wait
fi
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    let grandchildPid: number | null = null;
    try {
      let caught: unknown = null;
      try {
        await addProject(
          { source: "https://example.invalid/org/repo.git", dir: targetDir },
          { say: SILENT, repoint: async () => false, cloneTimeoutMs: 400 },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CuddyError);
      expect((caught as CuddyError).code).toBe("GIT_TIMEOUT");
      expect(existsSync(targetDir)).toBe(false);
      // Exclusive staging directory was cleaned up too
      expect(readdirSync(targetParent)).toEqual([]);

      // Verify hardened git clone argv: `-c protocol.ext.allow=never clone -- <source> <stagedTarget>`
      const argvLines = readFileSync(argvFile, "utf8").trim().split("\n");
      expect(argvLines.slice(0, 5)).toEqual([
        "-c",
        "protocol.ext.allow=never",
        "clone",
        "--",
        "https://example.invalid/org/repo.git",
      ]);

      // Verify grandchild `sleep 30` was actually spawned and killed with the process group (ESRCH)
      expect(existsSync(pidFile)).toBe(true);
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
      expect(await eventually(() => !isPidAlive(grandchildPid!))).toBe(true);
    } finally {
      process.env.PATH = prevPath;
      if (grandchildPid !== null && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
  });

  test("addProject never deletes a pre-existing or concurrently populated target directory on clone race or failure, and derives SCP fallback names safely", async () => {
    const binDir = tmpDir();
    const targetParent = tmpDir();
    const racedTarget = join(targetParent, "raced-repo");
    const emptyPreexisting = join(targetParent, "empty-existing");
    mkdirSync(emptyPreexisting, { recursive: true });

    const bare = initBareRepo(tmpDir(), "real-upstream", VALID_YAML.replace("name: alpha", "name: raced-app"));
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh
has_clone=0
for arg in "$@"; do
  if [ "$arg" = "clone" ]; then has_clone=1; fi
done
if [ "$has_clone" = "1" ]; then
  target=""
  prev=""
  source=""
  for arg in "$@"; do
    source="$prev"
    prev="$arg"
  done
  target="$prev"
  if [ "$source" = "https://race.invalid/org/raced-repo.git" ]; then
    # Simulate another process creating and populating the final target dir while clone runs
    mkdir -p "${racedTarget}"
    echo "precious work" > "${racedTarget}/important.txt"
    exec /usr/bin/git -c protocol.ext.allow=never clone -q -- "file://${bare}" "$target"
  fi
  if [ "$source" = "https://fail.invalid/org/empty-existing.git" ]; then
    echo "simulated failure" >&2
    exit 128
  fi
  if [ "$source" = "git@github.com:repo.git" ]; then
    exec /usr/bin/git -c protocol.ext.allow=never clone -q -- "file://${bare}" "$target"
  fi
fi
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    try {
      // 1. Concurrent creation of targetDir during clone: fails EXISTS, leaves precious work intact, removes staging dir
      let raceErr: unknown = null;
      try {
        await addProject(
          { source: "https://race.invalid/org/raced-repo.git", dir: racedTarget },
          { say: SILENT, repoint: async () => false },
        );
      } catch (err) {
        raceErr = err;
      }
      expect(raceErr).toBeInstanceOf(CuddyError);
      expect((raceErr as CuddyError).code).toBe("EXISTS");
      expect((raceErr as CuddyError).detail?.field).toBe("dir");
      expect(readFileSync(join(racedTarget, "important.txt"), "utf8")).toBe("precious work\n");
      expect(readdirSync(targetParent).filter((e) => e.startsWith(".cuddy-clone-"))).toEqual([]);

      // 2. Failed clone into a pre-existing empty dir NEVER deletes the pre-existing dir
      let failErr: unknown = null;
      try {
        await addProject(
          { source: "https://fail.invalid/org/empty-existing.git", dir: emptyPreexisting },
          { say: SILENT, repoint: async () => false },
        );
      } catch (err) {
        failErr = err;
      }
      expect(failErr).toBeInstanceOf(CuddyError);
      expect((failErr as CuddyError).code).toBe("GIT");
      expect(existsSync(emptyPreexisting)).toBe(true);
      expect(readdirSync(targetParent).filter((e) => e.startsWith(".cuddy-clone-"))).toEqual([]);

      // 3. SCP remote `git@github.com:repo.git` derives `~/projects/repo` cleanly (not `~/projects/git@github.com:repo`)
      const scpAdded = await addProject(
        { source: "git@github.com:repo.git" },
        { say: SILENT, repoint: async () => false },
      );
      expect(scpAdded.cloned).toBe(true);
      expect(scpAdded.repo).toBe(join(home, "projects", "repo"));
      expect(existsSync(join(home, "projects", "repo", ".git"))).toBe(true);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("settings.project.add rejects option/ext:: injection, bad fallback URLs, prototype-key names, and malicious cuddy.yaml names; tolerates dir/symlink cuddy.yaml safely", async () => {
    const reposRoot = tmpDir();
    const validRepo = initGitRepo(reposRoot, "clean-repo");
    const protoYamlRepo = initGitRepo(reposRoot, "proto-yaml-repo", "project:\n  name: __proto__\n  workspaces_dir: ./ws\n");
    const ctorYamlRepo = initGitRepo(reposRoot, "ctor-yaml-repo", "project:\n  name: constructor\n  workspaces_dir: ./ws\n");
    const dirYamlRepo = initGitRepo(reposRoot, "dir-yaml-repo");
    mkdirSync(join(dirYamlRepo, "cuddy.yaml"));
    const symYamlRepo = initGitRepo(reposRoot, "sym-yaml-repo");
    const outsideYaml = join(tmpDir(), "outside-cuddy.yaml");
    writeFileSync(outsideYaml, "project:\n  name: stolen-name\n  workspaces_dir: ./ws\n");
    symlinkSync(outsideYaml, join(symYamlRepo, "cuddy.yaml"));

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      // Option-like & ext:: / remote-helper sources + bad fallback URLs
      for (const badSource of [
        "--upload-pack=sh -c id@a:b",
        "ext::sh -c id@a:b",
        "-ufoo@a:b",
        "file:///path/to/repo/.git",
        "https://example.com/...git",
      ]) {
        const res = await sock.request(
          "settings.project.add",
          { source: badSource },
          "settings.project.add.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("USAGE");
        expect(res.field).toBe("source");
      }

      // Prototype-key explicit names
      for (const badName of ["__proto__", "constructor", "prototype"]) {
        const res = await sock.request(
          "settings.project.add",
          { source: validRepo, name: badName },
          "settings.project.add.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("USAGE");
        expect(res.field).toBe("name");
      }

      // Prototype-key names coming from cuddy.yaml inside the repo
      for (const badRepo of [protoYamlRepo, ctorYamlRepo]) {
        const res = await sock.request(
          "settings.project.add",
          { source: badRepo },
          "settings.project.add.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("USAGE");
        expect(res.field).toBe("name");
      }

      // Hardened nameInConfig: directory or external symlink named cuddy.yaml does not crash or follow symlink
      const dirRes = await sock.request("settings.project.add", { source: dirYamlRepo }, "settings.project.add.result");
      expect(dirRes.ok).toBe(true);
      expect(dirRes.project.name).toBe("dir-yaml-repo");
      expect(dirRes.project.hasConfig).toBe(false);

      const symRes = await sock.request("settings.project.add", { source: symYamlRepo }, "settings.project.add.result");
      expect(symRes.ok).toBe(true);
      expect(symRes.project.name).toBe("sym-yaml-repo");
      expect(symRes.project.hasConfig).toBe(false);
    } finally {
      sock.close();
    }
  });

  test("settings.project.edit renames across SQLite + updates cuddy.yaml + broadcasts updates, repoints repo, and surfaces yamlRefused cleanly", async () => {
    const reposRoot = tmpDir();
    const repo1 = initGitRepo(reposRoot, "alpha", VALID_YAML);
    const repo2 = initGitRepo(reposRoot, "alpha-moved", VALID_YAML.replace("name: alpha", "name: alpha-v2"));
    registerProject("alpha", repo1);
    const ticket = createTicket({ project: "alpha", title: "Ship settings" });

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);
      const countBefore = sock.messages.length;

      // Rename alpha -> alpha-v2
      const renamed = await sock.request(
        "settings.project.edit",
        { project: "alpha", name: "alpha-v2" },
        "settings.project.edit.result",
      );
      expect(renamed.ok).toBe(true);
      expect(renamed.edit).toMatchObject({
        from: "alpha",
        name: "alpha-v2",
        repo: repo1,
        renamed: true,
        repointed: false,
        yamlUpdated: true,
        yamlRefused: null,
      });
      expect(typeof renamed.edit.terminalsRelabeled).toBe("number");
      expect(getTicketBySlug(ticket.slug)?.project).toBe("alpha-v2");
      expect(readFileSync(join(repo1, "cuddy.yaml"), "utf8")).toContain("name: alpha-v2");
      expect(readFileSync(join(repo1, "cuddy.yaml"), "utf8")).toContain("# Project comment kept");

      // Broadcasts threads.updated with renamed ticket
      const threadsPush = await sock.next(
        (m) => sock.messages.indexOf(m) >= countBefore && m.type === "threads.updated",
      );
      expect(threadsPush.tickets.some((t: any) => t.slug === ticket.slug && t.project === "alpha-v2")).toBe(true);

      // Repoint repo folder
      const repointed = await sock.request(
        "settings.project.edit",
        { project: "alpha-v2", repo: repo2 },
        "settings.project.edit.result",
      );
      expect(repointed.ok).toBe(true);
      expect(repointed.edit).toMatchObject({
        from: "alpha-v2",
        name: "alpha-v2",
        repo: repo2,
        renamed: false,
        repointed: true,
      });

      // Rename project whose cuddy.yaml is a symlink outside repo -> rename stands, yamlRefused surfaced
      const outside = tmpDir();
      writeFileSync(join(outside, "ext.yaml"), VALID_YAML.replace("name: alpha", "name: linked"));
      const linkedRepo = initGitRepo(reposRoot, "linked");
      symlinkSync(join(outside, "ext.yaml"), join(linkedRepo, "cuddy.yaml"));
      registerProject("linked", linkedRepo);

      const refusedRename = await sock.request(
        "settings.project.edit",
        { project: "linked", name: "linked-renamed" },
        "settings.project.edit.result",
      );
      expect(refusedRename.ok).toBe(true);
      expect(refusedRename.edit.renamed).toBe(true);
      expect(refusedRename.edit.yamlUpdated).toBe(false);
      expect(refusedRename.edit.yamlRefused).toContain("leads out of");
      expect(Object.hasOwn(listProjects(), "linked-renamed")).toBe(true);

      // Archived project cannot be edited via Settings WS (PROJECT_NOT_FOUND)
      const archivedRepo = initGitRepo(reposRoot, "archived-proj", VALID_YAML.replace("name: alpha", "name: archived-proj"));
      registerProject("archived-proj", archivedRepo);
      archiveProject("archived-proj");
      const editArchived = await sock.request(
        "settings.project.edit",
        { project: "archived-proj", name: "revived-proj" },
        "settings.project.edit.result",
      );
      expect(editArchived.ok).toBe(false);
      expect(editArchived.code).toBe("PROJECT_NOT_FOUND");

      // Reject rename to prototype-chain keys
      for (const badName of ["__proto__", "constructor", "prototype"]) {
        const badEdit = await sock.request(
          "settings.project.edit",
          { project: "alpha-v2", name: badName },
          "settings.project.edit.result",
        );
        expect(badEdit.ok).toBe(false);
        expect(badEdit.code).toBe("USAGE");
        expect(badEdit.field).toBe("name");
      }
    } finally {
      sock.close();
    }
  });

  test("settings.project.archive toggles archived/unarchived while preserving tickets and workspaces", async () => {
    const reposRoot = tmpDir();
    const repo = initGitRepo(reposRoot, "alpha", VALID_YAML);
    registerProject("alpha", repo);
    const ticket = createTicket({ project: "alpha", title: "Keep me" });
    registerWorkspace("alpha", repo, {
      dir: join(reposRoot, "ws", "alpha", "main-work"),
      branch: "main-work",
      index: 0,
      created_at: new Date().toISOString(),
      ticket_id: ticket.id,
    });

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      const a1 = await sock.request(
        "settings.project.archive",
        { name: "alpha", archived: true },
        "settings.project.archive.result",
      );
      expect(a1.ok).toBe(true);
      expect(a1.archived).toBe(true);
      expect(a1.already).toBe(false);
      expect(a1.projects.find((p: any) => p.name === "alpha")?.archived).toBe(true);

      // Idempotent second archive
      const a2 = await sock.request(
        "settings.project.archive",
        { name: "alpha", archived: true },
        "settings.project.archive.result",
      );
      expect(a2.ok).toBe(true);
      expect(a2.already).toBe(true);

      // Tickets & workspaces remain in SQLite
      expect(getTicketBySlug(ticket.slug)).not.toBeNull();
      expect(listWorkspaces({ project: "alpha" })).toHaveLength(1);

      // Unarchive
      const u1 = await sock.request(
        "settings.project.archive",
        { name: "alpha", archived: false },
        "settings.project.archive.result",
      );
      expect(u1.ok).toBe(true);
      expect(u1.archived).toBe(false);
      expect(u1.already).toBe(false);
      expect(u1.projects.find((p: any) => p.name === "alpha")?.archived).toBe(false);
    } finally {
      sock.close();
    }
  });

  test("settings.project.yaml.get & save enforce security fences, validation, optimistic locking, and atomic creation", async () => {
    const reposRoot = tmpDir();
    const repo = initGitRepo(reposRoot, "alpha", VALID_YAML);
    const noYamlRepo = initGitRepo(reposRoot, "empty-app");
    const archivedRepo = initGitRepo(reposRoot, "old-app", VALID_YAML);
    const outSymRepo = initGitRepo(reposRoot, "sym-out");
    const gitSymRepo = initGitRepo(reposRoot, "sym-git");
    const bigRepo = initGitRepo(reposRoot, "big-yaml");
    const brokenRepo = initGitRepo(reposRoot, "broken-app", "project:\n  name: broken-app\n");

    const outside = tmpDir();
    const outsideFile = join(outside, "outside.yaml");
    writeFileSync(outsideFile, VALID_YAML);
    symlinkSync(outsideFile, join(outSymRepo, "cuddy.yaml"));

    const gitConfigBefore = readFileSync(join(gitSymRepo, ".git", "config"), "utf8");
    symlinkSync(".git/config", join(gitSymRepo, "cuddy.yaml"));

    writeFileSync(join(bigRepo, "cuddy.yaml"), "a".repeat(MAX_FILE_BYTES + 10));

    registerProject("alpha", repo);
    registerProject("empty-app", noYamlRepo);
    registerProject("old-app", archivedRepo);
    archiveProject("old-app");
    registerProject("sym-out", outSymRepo);
    registerProject("sym-git", gitSymRepo);
    registerProject("big-yaml", bigRepo);
    registerProject("broken-app", brokenRepo);

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      // 1. Reject unregistered, archived, and prototype keys
      for (const bad of ["nonexistent", "old-app", "__proto__", "toString", "constructor"]) {
        const g = await sock.request("settings.project.yaml.get", { project: bad }, "settings.project.yaml.result");
        expect(g.ok).toBe(false);
        expect(g.code).toBe("PROJECT_NOT_FOUND");

        const s = await sock.request(
          "settings.project.yaml.save",
          { project: bad, text: VALID_YAML, was: null },
          "settings.project.yaml.save.result",
        );
        expect(s.ok).toBe(false);
        expect(s.code).toBe("PROJECT_NOT_FOUND");
      }

      // 2. Reject symlinks outside repo and into .git/ on both get and save (was: null and was: "x")
      for (const proj of ["sym-out", "sym-git"]) {
        const g = await sock.request("settings.project.yaml.get", { project: proj }, "settings.project.yaml.result");
        expect(g.ok).toBe(false);
        expect(g.code).toBe("FILE_REFUSED");

        for (const was of [null, "deadbeef"]) {
          const s = await sock.request(
            "settings.project.yaml.save",
            { project: proj, text: VALID_YAML, was },
            "settings.project.yaml.save.result",
          );
          expect(s.ok).toBe(false);
          expect(s.code).toBe("FILE_REFUSED");
        }
      }
      expect(readFileSync(outsideFile, "utf8")).toBe(VALID_YAML);
      expect(readFileSync(join(gitSymRepo, ".git", "config"), "utf8")).toBe(gitConfigBefore);

      // 3. Reject >1 MiB file on get and >1 MiB payload on save
      const bigGet = await sock.request("settings.project.yaml.get", { project: "big-yaml" }, "settings.project.yaml.result");
      expect(bigGet.ok).toBe(false);
      expect(bigGet.code).toBe("FILE_REFUSED");

      const openedAlpha = await sock.request("settings.project.yaml.get", { project: "alpha" }, "settings.project.yaml.result");
      expect(openedAlpha.ok).toBe(true);
      expect(openedAlpha.exists).toBe(true);
      expect(openedAlpha.parseError).toBeNull();
      expect(openedAlpha.parsed.serviceCount).toBe(2);

      const bigSave = await sock.request(
        "settings.project.yaml.save",
        { project: "alpha", text: "x".repeat(MAX_FILE_BYTES + 10), was: openedAlpha.was },
        "settings.project.yaml.save.result",
      );
      expect(bigSave.ok).toBe(false);
      expect(bigSave.code).toBe("FILE_REFUSED");

      // 4. Reject invalid YAML, unknown depends_on, cycle, and bad health (CONFIG_INVALID), leaving file untouched
      const invalidSamples = [
        "project: [broken\n",
        "project:\n  name: alpha\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: .\n    port: 3000\n    start: echo hi\n    depends_on: [missing]\n",
        "project:\n  name: alpha\n  workspaces_dir: ./ws\nservices:\n  a:\n    path: .\n    port: 3000\n    start: echo a\n    depends_on: [b]\n  b:\n    path: .\n    port: 3001\n    start: echo b\n    depends_on: [a]\n",
        "project:\n  name: alpha\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: .\n    port: 3000\n    start: echo hi\n    health: ftp://bad-scheme\n",
      ];
      for (const badYaml of invalidSamples) {
        const res = await sock.request(
          "settings.project.yaml.save",
          { project: "alpha", text: badYaml, was: openedAlpha.was },
          "settings.project.yaml.save.result",
        );
        expect(res.ok).toBe(false);
        expect(res.code).toBe("CONFIG_INVALID");
        expect(readFileSync(join(repo, "cuddy.yaml"), "utf8")).toBe(VALID_YAML);
      }

      // 5. Optimistic locking: external edit causes FILE_CHANGED with currentText + currentWas
      const modifiedOnDisk = VALID_YAML.replace("max_workspaces: 4", "max_workspaces: 5");
      writeFileSync(join(repo, "cuddy.yaml"), modifiedOnDisk);
      const conflict = await sock.request(
        "settings.project.yaml.save",
        { project: "alpha", text: VALID_YAML.replace("max_workspaces: 4", "max_workspaces: 6"), was: openedAlpha.was },
        "settings.project.yaml.save.result",
      );
      expect(conflict.ok).toBe(false);
      expect(conflict.code).toBe("FILE_CHANGED");
      expect(conflict.currentText).toBe(modifiedOnDisk);
      expect(typeof conflict.currentWas).toBe("string");
      expect(conflict.currentWas).not.toBe(openedAlpha.was);

      // Re-saving with fresh currentWas succeeds
      const updatedYaml = modifiedOnDisk.replace("max_workspaces: 5", "max_workspaces: 7");
      const savedOk = await sock.request(
        "settings.project.yaml.save",
        { project: "alpha", text: updatedYaml, was: conflict.currentWas },
        "settings.project.yaml.save.result",
      );
      expect(savedOk.ok).toBe(true);
      expect(savedOk.changed).toBe(true);
      expect(savedOk.parsed.maxWorkspaces).toBe(7);
      expect(readFileSync(join(repo, "cuddy.yaml"), "utf8")).toBe(updatedYaml);

      // 6. Opening a broken cuddy.yaml succeeds with parseError so the user can fix it
      const brokenGet = await sock.request("settings.project.yaml.get", { project: "broken-app" }, "settings.project.yaml.result");
      expect(brokenGet.ok).toBe(true);
      expect(brokenGet.exists).toBe(true);
      expect(brokenGet.parsed).toBeNull();
      expect(brokenGet.parseError).toContain("workspaces_dir");
      const fixedYaml = suggestedProjectConfigYaml("broken-app");
      const fixedSave = await sock.request(
        "settings.project.yaml.save",
        { project: "broken-app", text: fixedYaml, was: brokenGet.was },
        "settings.project.yaml.save.result",
      );
      expect(fixedSave.ok).toBe(true);
      expect(fixedSave.parsed.name).toBe("broken-app");

      // 7. No config file: get returns suggestedText (valid!), first save with was: null creates cuddy.yaml,
      // second raced save with was: null returns FILE_CHANGED + currentText + currentWas without overwriting.
      const missingGet = await sock.request("settings.project.yaml.get", { project: "empty-app" }, "settings.project.yaml.result");
      expect(missingGet.ok).toBe(true);
      expect(missingGet.exists).toBe(false);
      expect(missingGet.was).toBeNull();
      expect(typeof missingGet.suggestedText).toBe("string");
      expect(parseConfig(missingGet.suggestedText, noYamlRepo).project.name).toBe("empty-app");

      const firstCreate = await sock.request(
        "settings.project.yaml.save",
        { project: "empty-app", text: missingGet.suggestedText, was: null },
        "settings.project.yaml.save.result",
      );
      expect(firstCreate.ok).toBe(true);
      expect(firstCreate.changed).toBe(true);
      expect(firstCreate.parsed.name).toBe("empty-app");
      expect(existsSync(join(noYamlRepo, "cuddy.yaml"))).toBe(true);

      const raceCreate = await sock.request(
        "settings.project.yaml.save",
        { project: "empty-app", text: missingGet.suggestedText.replace("max_workspaces: 3", "max_workspaces: 9"), was: null },
        "settings.project.yaml.save.result",
      );
      expect(raceCreate.ok).toBe(false);
      expect(raceCreate.code).toBe("FILE_CHANGED");
      expect(raceCreate.currentText).toBe(firstCreate.text);
      expect(raceCreate.currentWas).toBe(firstCreate.was);
      expect(readFileSync(join(noYamlRepo, "cuddy.yaml"), "utf8")).toBe(firstCreate.text);

      // Direct unit check on createProjectConfig for >1 MiB + invalid config leaving disk untouched
      const scratchRepo = initGitRepo(reposRoot, "scratch-create");
      expect(() => createProjectConfig(scratchRepo, "x".repeat(MAX_FILE_BYTES + 1))).toThrow(CuddyError);
      expect(() => createProjectConfig(scratchRepo, "not: [valid\n")).toThrow(CuddyError);
      expect(existsSync(join(scratchRepo, "cuddy.yaml"))).toBe(false);
    } finally {
      sock.close();
    }
  });

  test("settings.project.yaml.get & save refuse dangling symlink, directory, non-UTF8 bytes; return FILE_CHANGED on external deletion and was:null symlink race without leaking", async () => {
    const reposRoot = tmpDir();
    const danglingRepo = initGitRepo(reposRoot, "dangling-sym");
    symlinkSync(join(tmpDir(), "does-not-exist.yaml"), join(danglingRepo, "cuddy.yaml"));
    const dirRepo = initGitRepo(reposRoot, "dir-yaml");
    mkdirSync(join(dirRepo, "cuddy.yaml"));
    const binRepo = initGitRepo(reposRoot, "bin-yaml");
    writeFileSync(join(binRepo, "cuddy.yaml"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
    const deletedRepo = initGitRepo(reposRoot, "del-yaml", VALID_YAML.replace("name: alpha", "name: del-yaml"));
    const raceRepo = initGitRepo(reposRoot, "race-sym");
    const outsideSecret = join(tmpDir(), "secret-outside.yaml");
    const secretBody = "project:\n  name: TOP_SECRET_LEAK\n  workspaces_dir: ./ws\nservices: {}\n";
    writeFileSync(outsideSecret, secretBody);

    registerProject("dangling-sym", danglingRepo);
    registerProject("dir-yaml", dirRepo);
    registerProject("bin-yaml", binRepo);
    registerProject("del-yaml", deletedRepo);
    registerProject("race-sym", raceRepo);

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      // 1. Dangling symlink and directory named cuddy.yaml: refused on get and save
      for (const proj of ["dangling-sym", "dir-yaml"]) {
        const g = await sock.request("settings.project.yaml.get", { project: proj }, "settings.project.yaml.result");
        expect(g.ok).toBe(false);
        expect(g.code).toBe("FILE_REFUSED");

        for (const was of [null, "deadbeef"]) {
          const s = await sock.request(
            "settings.project.yaml.save",
            { project: proj, text: VALID_YAML, was },
            "settings.project.yaml.save.result",
          );
          expect(s.ok).toBe(false);
          expect(s.code).toBe("FILE_REFUSED");
        }
      }

      // 2. Non-UTF8 bytes refused on get and save
      const binGet = await sock.request("settings.project.yaml.get", { project: "bin-yaml" }, "settings.project.yaml.result");
      expect(binGet.ok).toBe(false);
      expect(binGet.code).toBe("FILE_REFUSED");

      const binSave = await sock.request(
        "settings.project.yaml.save",
        { project: "bin-yaml", text: VALID_YAML, was: "deadbeef" },
        "settings.project.yaml.save.result",
      );
      expect(binSave.ok).toBe(false);
      expect(binSave.code).toBe("FILE_REFUSED");

      // 3. External deletion between get and save returns FILE_CHANGED (not FILE_NOT_OFFERED) and never recreates it
      const delGet = await sock.request("settings.project.yaml.get", { project: "del-yaml" }, "settings.project.yaml.result");
      expect(delGet.ok).toBe(true);
      rmSync(join(deletedRepo, "cuddy.yaml"));
      const delSave = await sock.request(
        "settings.project.yaml.save",
        { project: "del-yaml", text: delGet.text.replace("max_workspaces: 4", "max_workspaces: 9"), was: delGet.was },
        "settings.project.yaml.save.result",
      );
      expect(delSave.ok).toBe(false);
      expect(delSave.code).toBe("FILE_CHANGED");
      expect(delSave.error).toContain("deleted");
      expect(existsSync(join(deletedRepo, "cuddy.yaml"))).toBe(false);

      // 4. `was: null` race against newly planted external symlink returns FILE_CHANGED cleanly without crashing or leaking secret
      let planted = false;
      setRaceSeam((step) => {
        if (step === "written" && !planted) {
          planted = true;
          symlinkSync(outsideSecret, join(raceRepo, "cuddy.yaml"));
        }
      });
      try {
        const raceSave = await sock.request(
          "settings.project.yaml.save",
          { project: "race-sym", text: suggestedProjectConfigYaml("race-sym"), was: null },
          "settings.project.yaml.save.result",
        );
        expect(planted).toBe(true);
        expect(raceSave.ok).toBe(false);
        expect(raceSave.code).toBe("FILE_CHANGED");
        expect(raceSave.currentText).toBeUndefined();
        expect(raceSave.currentWas).toBeUndefined();
        expect(JSON.stringify(raceSave)).not.toContain("TOP_SECRET_LEAK");
        expect(readFileSync(outsideSecret, "utf8")).toBe(secretBody);
      } finally {
        setRaceSeam(null);
      }
    } finally {
      sock.close();
    }
  });
});

// ── 3. Live Doctor & acme-220 ────────────────────────────────────────────

describe("live Doctor (runDoctorSubprocess & settings.doctor.run)", () => {
  test("runDoctorSubprocess parses exit-code-1 JSON (ok: false) as valid snapshot, rejects malformed output with stderr, and enforces timeout", async () => {
    const scripts = tmpDir();

    // Exit code 1 with valid JSON checks
    const failCheckScript = join(scripts, "doctor-exit1.ts");
    writeFileSync(
      failCheckScript,
      `console.log(JSON.stringify({ ok: false, checks: [{ name: "caddy", state: "failed", detail: "not running", fix: "Start:\\ncuddy daemon start" }, { name: "db", state: "passed", detail: "ok" }] }));
console.error("✗ 1 check failed.");
process.exit(1);
`,
    );
    const checks = await runDoctorSubprocess({ entry: failCheckScript, timeoutMs: 5_000 });
    expect(checks).toHaveLength(2);
    expect(checks[0]).toEqual({ name: "caddy", state: "failed", detail: "not running", fix: "Start:\ncuddy daemon start" });
    expect(checks[1]).toEqual({ name: "db", state: "passed", detail: "ok" });

    // Malformed output -> DOCTOR_FAILED including first stderr line
    const badScript = join(scripts, "doctor-bad.ts");
    writeFileSync(badScript, `console.error("boom on stderr\\nsecond line"); console.log("not json"); process.exit(2);`);
    let badErr: unknown = null;
    try {
      await runDoctorSubprocess({ entry: badScript, timeoutMs: 5_000 });
    } catch (err) {
      badErr = err;
    }
    expect(badErr).toBeInstanceOf(CuddyError);
    expect((badErr as CuddyError).code).toBe("DOCTOR_FAILED");
    expect((badErr as CuddyError).message).toContain("boom on stderr");

    // Hanging subprocess spawning a background `sleep 30` grandchild WITHOUT `exec`:
    // timeout kills the entire process group so the grandchild PID is dead (ESRCH).
    const pidFile = join(scripts, "doctor-grandchild.pid");
    const hangScript = join(scripts, "doctor-hang.ts");
    writeFileSync(
      hangScript,
      `const child = Bun.spawn(["/bin/sh", "-c", ${JSON.stringify(`sleep 30 & echo $! > '${pidFile}'; wait`)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
await child.exited;
`,
    );
    let timeoutErr: unknown = null;
    let grandchildPid: number | null = null;
    try {
      try {
        await runDoctorSubprocess({ entry: hangScript, timeoutMs: 500 });
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr).toBeInstanceOf(CuddyError);
      expect((timeoutErr as CuddyError).code).toBe("DOCTOR_TIMEOUT");
      expect(existsSync(pidFile)).toBe(true);
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
      expect(await eventually(() => !isPidAlive(grandchildPid!))).toBe(true);
    } finally {
      if (grandchildPid !== null && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
  });

  test("ChromeBridge.stop() aborts an in-flight runDoctorChecks subprocess and kills its grandchild process group", async () => {
    const scripts = tmpDir();
    const pidFile = join(scripts, "stop-doctor-grandchild.pid");
    const hangScript = join(scripts, "doctor-hang-stop.ts");
    writeFileSync(
      hangScript,
      `const child = Bun.spawn(["/bin/sh", "-c", ${JSON.stringify(`sleep 30 & echo $! > '${pidFile}'; wait`)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
await child.exited;
`,
    );
    server!.stop(true);
    web.stop();
    bootServer((o) => runDoctorSubprocess({ entry: hangScript, timeoutMs: 30_000, signal: o?.signal }));

    let grandchildPid: number | null = null;
    try {
      const inflight = web.chrome.runDoctorChecks({ fresh: true });
      expect(await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
      grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isPidAlive(grandchildPid)).toBe(true);

      web.chrome.stop();

      let caught: unknown = null;
      try {
        await inflight;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CuddyError);
      expect((caught as CuddyError).code).toBe("DOCTOR_ABORTED");
      expect(await eventually(() => !isPidAlive(grandchildPid!))).toBe(true);
    } finally {
      if (grandchildPid !== null && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
  });

  test("Doctor cache respects DOCTOR_TTL_MS, invalidates on config/yaml mutations, and never lets a pre-mutation in-flight run poison post-mutation cache", async () => {
    let fakeNow = 1_700_000_000_000;
    let calls = 0;
    const resolvers: Array<(checks: CheckResult[]) => void> = [];

    server!.stop(true);
    web.stop();
    bootServer(
      () => {
        calls++;
        return new Promise<CheckResult[]>((resolve) => {
          resolvers.push(resolve);
        });
      },
      { now: () => fakeNow },
    );

    const repo = initGitRepo(tmpDir(), "doc-proj", VALID_YAML.replace("name: alpha", "name: doc-proj"));
    registerProject("doc-proj", repo);

    const sock = new SettingsSocket(server!.port);
    try {
      await sock.hello(token);

      // 1. First run populates cache
      const p1 = sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 1)).toBe(true);
      resolvers[0]!([{ name: "caddy", state: "failed", detail: "run-1" }]);
      const r1 = await p1;
      expect(r1.ok).toBe(true);
      expect(r1.doctor.checks[0].detail).toBe("run-1");

      // Within TTL: cached
      fakeNow += DOCTOR_TTL_MS - 1_000;
      const r1Cached = await sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(calls).toBe(1);
      expect(r1Cached.doctor.checks[0].detail).toBe("run-1");

      // Past TTL: re-runs automatically
      fakeNow += 2_000;
      const p2 = sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 2)).toBe(true);
      resolvers[1]!([{ name: "caddy", state: "passed", detail: "run-2-ttl" }]);
      const r2 = await p2;
      expect(calls).toBe(2);
      expect(r2.doctor.checks[0].detail).toBe("run-2-ttl");

      // 2. settings.config.set invalidates cache so next non-fresh run re-runs
      const cfgSave = await sock.request(
        "settings.config.set",
        { updates: { org: "fresh-org" } },
        "settings.config.set.result",
      );
      expect(cfgSave.ok).toBe(true);
      const p3 = sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 3)).toBe(true);
      resolvers[2]!([{ name: "caddy", state: "passed", detail: "run-3-after-config" }]);
      const r3 = await p3;
      expect(calls).toBe(3);
      expect(r3.doctor.checks[0].detail).toBe("run-3-after-config");

      // 3. settings.project.yaml.save invalidates cache
      const yamlGet = await sock.request("settings.project.yaml.get", { project: "doc-proj" }, "settings.project.yaml.result");
      const yamlSave = await sock.request(
        "settings.project.yaml.save",
        { project: "doc-proj", text: yamlGet.text.replace("max_workspaces: 4", "max_workspaces: 6"), was: yamlGet.was },
        "settings.project.yaml.save.result",
      );
      expect(yamlSave.ok).toBe(true);
      const p4 = sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 4)).toBe(true);
      resolvers[3]!([{ name: "caddy", state: "passed", detail: "run-4-after-yaml" }]);
      const r4 = await p4;
      expect(calls).toBe(4);
      expect(r4.doctor.checks[0].detail).toBe("run-4-after-yaml");

      // 4. Generation counter: mutation during in-flight run forces fresh: true to start a new run,
      // and when the stale pre-mutation run finishes later it MUST NOT overwrite the post-mutation cache.
      const pStale = sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 5)).toBe(true);

      // Mutate config while run #5 is still in flight
      const cfgSave2 = await sock.request(
        "settings.config.set",
        { updates: { org: "post-fix" } },
        "settings.config.set.result",
      );
      expect(cfgSave2.ok).toBe(true);

      // Now user clicks Re-run (`fresh: true`) — must start run #6, NOT coalesce onto stale run #5
      const pPostFix = sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(await eventually(() => resolvers.length === 6)).toBe(true);

      // Resolve post-fix run #6 FIRST, then resolve stale pre-mutation run #5 AFTER it
      resolvers[5]!([{ name: "caddy", state: "passed", detail: "run-6-post-fix" }]);
      const rPostFix = await pPostFix;
      expect(rPostFix.doctor.checks[0].detail).toBe("run-6-post-fix");

      resolvers[4]!([{ name: "caddy", state: "failed", detail: "run-5-stale" }]);
      const rStale = await pStale;
      expect(rStale.doctor.checks[0].detail).toBe("run-5-stale");

      // Cached read must still return run-6-post-fix, NEVER overwritten by run-5-stale
      const cachedAfterRace = await sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(calls).toBe(6);
      expect(cachedAfterRace.doctor.checks[0].detail).toBe("run-6-post-fix");
    } finally {
      sock.close();
    }
  });

  test("attachClient/welcome, seaSnapshot, and /chrome/status NEVER call runDoctor; settings.doctor.run deduplicates concurrent runs and caches", async () => {
    let releaseDoctor!: () => void;
    let calls = 0;
    server!.stop(true);
    web.stop();
    bootServer(async () => {
      calls++;
      await new Promise<void>((r) => {
        releaseDoctor = r;
      });
      return [
        { name: "db", state: "passed", detail: "ok" },
        { name: "gh", state: "unknown", detail: "missing" },
        { name: "caddy", state: "failed", detail: "down", fix: "Run:\ncuddy daemon start" },
        { name: "memory", state: "passed", detail: "mapped" },
      ];
    });

    const sock = new SettingsSocket(server!.port);
    try {
      const welcome = await sock.hello(token);
      expect(welcome.type).toBe("welcome");
      await web.chrome.seaSnapshot();
      await web.chrome.statusSnapshot();
      expect(calls).toBe(0);

      // Fire two concurrent settings.doctor.run requests -> single-flight calls runDoctor ONLY once
      const p1 = sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      const p2 = sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(await eventually(() => calls === 1 && typeof releaseDoctor === "function")).toBe(true);
      releaseDoctor();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(calls).toBe(1);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r1.doctor).toEqual(r2.doctor);
      expect(r1.doctor.ok).toBe(false);
      expect(r1.doctor.summary).toEqual({ passed: 2, failed: 1, unknown: 1, total: 4 });
      expect(r1.doctor.checks.map((c: ChromeDoctorCheck) => c.name)).toEqual(["caddy", "gh", "db", "memory"]);

      // Cached read (`fresh: false` / omitted) does NOT re-invoke runDoctor
      const cached = await sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(calls).toBe(1);
      expect(cached.doctor).toEqual(r1.doctor);

      // `fresh: true` triggers a new run
      const pFresh = sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(await eventually(() => calls === 2)).toBe(true);
      releaseDoctor();
      const freshRes = await pFresh;
      expect(freshRes.ok).toBe(true);
      expect(calls).toBe(2);

      // A failed fresh run returns its CuddyError code and does not poison single-flight or the cached snapshot
      doctorMock = async () => {
        calls++;
        throw new CuddyError("cuddy doctor timed out after 45s.", "DOCTOR_TIMEOUT");
      };
      const errRes = await sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(errRes.ok).toBe(false);
      expect(errRes.code).toBe("DOCTOR_TIMEOUT");
      expect(calls).toBe(3);

      // Previous valid snapshot is still cached for non-fresh reads, and a subsequent fresh run recovers cleanly
      const stillCached = await sock.request("settings.doctor.run", {}, "settings.doctor.result");
      expect(stillCached.ok).toBe(true);
      expect(stillCached.doctor).toEqual(freshRes.doctor);

      doctorMock = async () => {
        calls++;
        return [{ name: "db", state: "passed", detail: "recovered" }];
      };
      const recovered = await sock.request("settings.doctor.run", { fresh: true }, "settings.doctor.result");
      expect(recovered.ok).toBe(true);
      expect(recovered.doctor.ok).toBe(true);
      expect(recovered.doctor.summary).toEqual({ passed: 1, failed: 0, unknown: 0, total: 1 });
      expect(calls).toBe(4);
    } finally {
      sock.close();
    }
  });

  test("sortDoctorChecks and doctorFixParts are pure and follow Doctor's layout rules", () => {
    const input: ChromeDoctorCheck[] = [
      { name: "p1", state: "passed", detail: "ok" },
      { name: "u1", state: "unknown", detail: "?" },
      { name: "f1", state: "failed", detail: "bad" },
      { name: "p2", state: "passed", detail: "ok2" },
      { name: "f2", state: "failed", detail: "bad2" },
      { name: "u2", state: "unknown", detail: "?2" },
    ];
    const sorted = sortDoctorChecks(input);
    expect(sorted.map((c) => c.name)).toEqual(["f1", "f2", "u1", "u2", "p1", "p2"]);
    // Original array is untouched
    expect(input.map((c) => c.name)).toEqual(["p1", "u1", "f1", "p2", "f2", "u2"]);

    expect(doctorFixParts("Start Caddy:\ncuddy daemon start")).toEqual({
      say: "Start Caddy:",
      run: "cuddy daemon start",
    });
    expect(doctorFixParts("Add both lines:\nline 1\nline 2")).toEqual({
      say: "Add both lines:",
      run: "line 1\nline 2",
    });
    expect(doctorFixParts("Just a prose explanation without a command.")).toEqual({
      say: "Just a prose explanation without a command.",
      run: null,
    });
    expect(doctorFixParts("Trailing colon with no command:")).toEqual({
      say: "Trailing colon with no command:",
      run: null,
    });
    // CRLF inputs leave no trailing \r in say or run
    expect(doctorFixParts("Start Caddy:\r\ncuddy daemon start")).toEqual({
      say: "Start Caddy:",
      run: "cuddy daemon start",
    });
    expect(doctorFixParts("Add both lines:\r\nline 1\r\nline 2")).toEqual({
      say: "Add both lines:",
      run: "line 1\nline 2",
    });
    expect(doctorFixParts("Plain prose\r\nsecond line")).toEqual({
      say: "Plain prose\nsecond line",
      run: null,
    });
  });
});

// ── 4. Security & Invariant Checks ──────────────────────────

describe("zero settings.* on /chrome/rpc or MCP, AGENT_ALLOWED_VERBS unchanged", () => {
  test("POST /chrome/rpc rejects every settings.* method with 400 USAGE", async () => {
    const methods = [
      "settings.config.get",
      "settings.config.set",
      "settings.projects.list",
      "settings.project.add",
      "settings.project.edit",
      "settings.project.archive",
      "settings.project.yaml.get",
      "settings.project.yaml.save",
      "settings.doctor.run",
    ];
    for (const method of methods) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/chrome/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ method, args: {} }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("USAGE");
    }
  });

  test("src/mcp/tools.ts exposes zero settings.* tools and AGENT_ALLOWED_VERBS excludes all mutating settings/project verbs", () => {
    const mcpToolsSrc = readFileSync(join(import.meta.dir, "..", "src", "mcp", "tools.ts"), "utf8");
    expect(mcpToolsSrc).not.toMatch(/settings[._]/);
    for (const forbidden of [
      "config.set",
      "project.add",
      "project.edit",
      "project.rename",
      "project.archive",
      "project.unarchive",
    ]) {
      expect(AGENT_ALLOWED_VERBS.has(forbidden)).toBe(false);
    }
  });
});
