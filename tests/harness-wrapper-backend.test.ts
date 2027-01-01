/**
 * Harness tracking of chats and terminals, the hub's half:
 * 1. `run.detach` verb & `"detached"` EndReason (OFF = detach, never kill/delete/type).
 * 2. Detached-terminal fallback fix in `agentHere()` (never silently falls back to workspaceHolding).
 * 3. Stage 1 `tmux` discovery (arbitrary panes by `%id`, Linux `/proc` + macOS `ps` foreground detection,
 *    `setLabel`, `$TMUX_PANE` O(1) caller resolution, backend-agnostic `adopt`/`detach`/`stop`/`send`).
 * 4. Bare `cuddy mcp` (0 args -> process.cwd()), Codex `CALLER_ENV_VARS`, context-aware `server.instructions`,
 *    primer task-board mirroring, and `toolReadiness` / `harnessStatus` classification.
 * 5. Chrome WS RPCs: `session.detach` (binding migration `run:<id>` -> `hc:<addr>`, zero terminal typing),
 *    `session.brief` (explicit Send via single audited seam, blocked-prompt refusal returning `briefText`),
 *    `terminal.launch` with `enableHarness: true`, and tmux adoption/feedback dispatch over Chrome bridge.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { uptime } from "os";
import { join } from "path";
import { sessionKeyMoves } from "../extension/src/session-follow";
import { cliContext } from "../src/cli/verbs";
import { codexOverrides } from "../src/core/agents/harness/codex";
import { CALLER_ENV_VARS } from "../src/core/agents/harness/shared";
import { parseTerminalAddress, PROJECT_LABEL, type Terminal, type TerminalFacts, type TerminalRef } from "../src/core/agents/terminal";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  factsFromPane,
  inspectProcForeground,
  parseProcCmdline,
  parseProcStat,
  parsePsTable,
  selectPsForeground,
  tmuxLabelOption,
  tmuxTerminal,
  type ProcScanCache,
} from "../src/core/agents/terminal-tmux";
import { createAnnotations, getAnnotation } from "../src/core/annotations";
import { ChromeBridge, formatSessionBrief } from "../src/core/chrome-bridge";
import {
  argvHasCuddyWiring,
  harnessStatusOf,
  hasCuddyMcpChildProc,
  inspectToolReadiness,
  matchCallerSession,
  resolvePlainShellName,
  resolveSessionName,
  summarizePlainShell,
  summarizeSession,
} from "../src/core/chrome-session-summary";
import { resolveChromeCaller } from "../src/core/chrome-client";
import { ensureChromeToken } from "../src/core/chrome-token";
import { readFacts, type TerminalBackends } from "../src/core/facts";
import { eventsOfTicket } from "../src/core/ledger/events";
import { createRun, endRun, getRun, liveRunInTerminal, liveRunOfTicket, type Run } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { readLoop } from "../src/core/loop";
import { waitingList } from "../src/core/needs";
import { PRIMER_TEMPLATE, renderPrimer, type PrimerFacts } from "../src/core/primer";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { findTarget, isRawCommandTitle, sessionDisplayName, sessionsOf } from "../src/core/sessions";
import { completeTask, createTask, getTask, listTasks } from "../src/core/tasks";
import { agentHere, callerEnvOf } from "../src/core/ticket-filing";
import { createTicket, DRAFT_PROJECT, getTicketBySlug, listTickets, updateTicket } from "../src/core/tickets";
import { sendKeys, type TmuxRunner } from "../src/core/tmux";
import { AGENT_ALLOWED_VERBS, callVerb, readArgs, verbNamed, type VerbContext } from "../src/core/verbs";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { serverFor } from "../src/mcp/tools";
import { startServer } from "../src/commands/ui";
import { CuddyError } from "../src/ui";
import { webContext, type WebContext } from "../src/web/context";
import { followEvents } from "../src/web/live";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { claudeTerminal, facts, listed, run as runFixture, terminal, ticket as ticketFixture } from "./deck-fixtures";
import { makeRepoFixture } from "./e2e-helpers";
import { tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { setupWorld, teardownWorld } from "./workspace-fixtures";

function tmuxRunnerFor(standins: Standins): TmuxRunner {
  const env = { ...process.env, ...standins.env };
  return (args, opts) => spawnSync("tmux", args, { encoding: "utf8", env, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
}

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const addr = (r: TerminalRef) => (r.machine ? `${r.machine}/${r.id}` : r.id);

function spyTerminal(id: "hc" | "tmux", terminals: TerminalFacts[] = [], screens: Record<string, string> = {}) {
  const calls: string[] = [];
  const sent: { ref: TerminalRef; text: string; opts?: { force?: boolean } }[] = [];
  const labelsSet: { ref: TerminalRef; key: string; value: string | null }[] = [];
  const t: Terminal = {
    id,
    label: id === "hc" ? "Herdr" : "tmux",
    can: { status: id === "hc", machines: id === "hc", events: false, attach: id === "hc", manageHosts: false, daemonControl: false },
    run: async () => (calls.push("run"), { machine: null, id: id === "hc" ? "tnew" : "%99" }),
    get: async (ref) => (calls.push("get"), terminals.find((x) => addr(x.ref) === addr(ref)) ?? null),
    list: async (q) => (calls.push("list"), terminals.filter((x) => q.machine === undefined || q.machine === "*" || x.ref.machine === q.machine)),
    read: async (ref) => {
      calls.push("read");
      const text = screens[addr(ref)] ?? "";
      return { text, complete: true };
    },
    kill: async (ref) => {
      calls.push(`kill:${addr(ref)}`);
    },
    setLabel: async (ref, key, value) => {
      calls.push("setLabel");
      labelsSet.push({ ref, key, value });
      const found = terminals.find((x) => addr(x.ref) === addr(ref));
      if (found) {
        if (value === null) delete found.labels[key];
        else found.labels[key] = value;
      }
    },
    attachArgv: (ref) => (calls.push("attachArgv"), id === "hc" ? ["hc", "attach", addr(ref)] : ["tmux", "select-pane", "-t", ref.id]),
    machines: async () => (calls.push("machines"), []),
    send: async (ref, text, opts) => {
      calls.push("send");
      sent.push({ ref, text, opts });
      return "sent";
    },
    interrupt: async () => void calls.push("interrupt"),
    ...(id === "hc"
      ? {
          attach: async () => {
            throw new Error("attach unused");
          },
        }
      : {}),
  };
  return { terminal: t, calls, sent, labelsSet };
}

function asCtx(backends: TerminalBackends, over: Partial<VerbContext> = {}): VerbContext {
  return {
    actor: "you",
    actorRef: null,
    cwd: null,
    interactive: null,
    backends,
    transcripts: () => null,
    tidy: { doctor: () => [] },
    now: () => 1_760_000_000_000,
    ...over,
  };
}

function callV(name: string, args: Record<string, unknown>, ctx: VerbContext) {
  const v = verbNamed(name);
  return callVerb(v, ctx, () => readArgs(v, args, (a) => `missing ${a.name}`));
}

// ── 1. run.detach & "detached" EndReason ────────────────────────────────────

describe("run.detach & detached EndReason", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("run.detach is human-only (NOT in AGENT_ALLOWED_VERBS) and refuses agent callers", async () => {
    expect(AGENT_ALLOWED_VERBS.has("run.detach")).toBe(false);
    const backends: TerminalBackends = { hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal };
    const err = await callV("run.detach", { run: 1 }, asCtx(backends, { actor: "agent", actorRef: "1" })).catch((e) => e);
    expect(err).toBeInstanceOf(CuddyError);
    expect(err.code).toBe("AGENT_NOT_ALLOWED");
  });

  test("detaches an ad-hoc/adopted run without killing terminal, typing into it, or deleting ticket/tasks; raises no Died/Finished cards", async () => {
    registerProject("app", "/repos/app");
    const folder = tmpDir();
    const hc = spyTerminal("hc", [claudeTerminal({ id: "t5", cwd: folder })]);
    const tmux = spyTerminal("tmux");
    const ctx = asCtx({ hc: hc.terminal, tmux: tmux.terminal });

    const adopted = await callV("agent.adopt", { terminal: "t5", title: "Scratch chat", draft: true }, ctx);
    const run = adopted.run as Run;
    const slug = adopted.ticket as string;
    const task = createTask({ ticketSlug: slug, title: "Keep this task" });

    hc.calls.length = 0;
    const res = await callV("run.detach", { terminal: "hc:t5" }, ctx);
    expect(res).toMatchObject({ detached: true, ticket: slug, terminal: "hc:t5" });

    const updated = getRun(run.id)!;
    expect(updated.ended_at).not.toBeNull();
    expect(updated.end_reason).toBe("detached");

    // run.ended event recorded with { reason: "detached" }.
    const endedEvent = eventsOfTicket(run.ticket_id).find((e) => e.kind === "run.ended");
    expect(endedEvent).toBeDefined();
    expect(JSON.parse(endedEvent!.data)).toEqual({ reason: "detached" });

    // Terminal NEVER killed or typed into; ticket, draft, and tasks stay intact.
    expect(hc.calls).toEqual([]);
    expect(hc.sent).toEqual([]);
    expect(getTicketBySlug(slug)).not.toBeNull();
    expect(listTasks({ ticketSlug: slug }).map((t) => t.id)).toEqual([task.id]);

    // A detached run NEVER produces Died or Finished waiting cards.
    const f = facts({
      tickets: [ticketFixture({ id: run.ticket_id, slug, project: updated.project, title: "Scratch chat" })],
      runs: [updated],
      terminals: [],
    });
    expect(waitingList(f, sessionsOf(f))).toEqual([]);
  });

  test("refuses workspace runs without --force (WORKSPACE_RUN_LOCKED), and detaches cleanly when --force is set", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "Workspace work" });
    const wsDir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "feat", index: 1, created_at: "2026-11-01", ticket_id: ticket.id });
    const ws = getWorkspaceByDir(wsDir)!;
    const run = createRun({
      ticket_id: ticket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t8",
      launch_id: "L-ws",
      trust: "ask",
      started_by: "you",
    });
    const hc = spyTerminal("hc");
    const ctx = asCtx({ hc: hc.terminal, tmux: spyTerminal("tmux").terminal });

    const refused = await callV("run.detach", { ticket: ticket.slug }, ctx).catch((e) => e);
    expect(refused).toBeInstanceOf(CuddyError);
    expect(refused.code).toBe("WORKSPACE_RUN_LOCKED");
    expect(refused.message).toBe("Workspace runs are managed by their workspace and stay connected to cuddy.");
    expect(getRun(run.id)!.ended_at).toBeNull();

    const forced = await callV("run.detach", { run: run.id, force: true }, ctx);
    expect(forced).toMatchObject({ detached: true, ticket: ticket.slug, terminal: "hc:t8" });
    expect(getRun(run.id)!.end_reason).toBe("detached");
    expect(hc.calls).toEqual([]);
  });
});

// ── 2. Detached-terminal fallback in agentHere() ────────────────────────────

describe("agentHere() detached-terminal fallback", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("a detached terminal inside a workspace folder does NOT silently fall back to workspaceHolding(folder)", () => {
    registerProject("app", "/repos/app");
    const wsTicket = createTicket({ project: "app", title: "Workspace ticket" });
    const wsDir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "ws-branch", index: 1, created_at: "2026-11-01", ticket_id: wsTicket.id });
    const ws = getWorkspaceByDir(wsDir)!;
    // Another run is live on the workspace itself.
    createRun({
      ticket_id: wsTicket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-ws-live",
      trust: "ask",
      started_by: "you",
    });

    // An ad-hoc terminal t9 inside wsDir had an adopted run that was explicitly detached in this boot/session.
    const now = Date.now();
    const adHocTicket = createTicket({ project: "app", title: "Ad-hoc chat", draft: true });
    const detachedRun = createRun({
      ticket_id: adHocTicket.id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      started_at: now - 2_000,
    });
    endRun(detachedRun.id, "detached", now - 1_000);

    const hcEnv = { HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: "/tmp/hc.sock" };
    const here = agentHere({ launchId: null, folder: wsDir, terminal: callerEnvOf(hcEnv).terminal });
    expect(here.run).toBeNull();
    expect(here.ticket).toBeNull();
    expect(here.workspace).toBeNull();

    // Same behavior for a detached tmux pane inside a workspace folder.
    const tmuxTicket = createTicket({ project: "app", title: "Tmux chat", draft: true });
    const tmuxRun = createRun({
      ticket_id: tmuxTicket.id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "codex",
      terminal_backend: "tmux",
      terminal_id: "%42",
      trust: "ask",
      started_by: "you",
      started_at: now - 2_000,
    });
    endRun(tmuxRun.id, "detached", now - 1_000);
    const tmuxEnv = { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%42" };
    const tmuxHere = agentHere({ launchId: null, folder: wsDir, terminal: callerEnvOf(tmuxEnv).terminal });
    expect(tmuxHere.run).toBeNull();
    expect(tmuxHere.ticket).toBeNull();
    expect(tmuxHere.workspace).toBeNull();

    // Re-adopting t9 immediately restores live resolution.
    const reAdopted = createRun({
      ticket_id: adHocTicket.id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      started_at: now,
    });
    const back = agentHere({ launchId: null, folder: wsDir, terminal: callerEnvOf(hcEnv).terminal });
    expect(back.run?.id).toBe(reAdopted.id);
    expect(back.ticket?.slug).toBe(adHocTicket.slug);

    // By contrast, a terminal whose latest run ended "exited" (not detached) still falls back normally.
    const exitedRun = createRun({
      ticket_id: createTicket({ project: "app", title: "Old exited", draft: true }).id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t10",
      trust: "ask",
      started_by: "you",
      started_at: now - 2_000,
    });
    endRun(exitedRun.id, "exited", now - 1_000);
    const exitedHere = agentHere({
      launchId: null,
      folder: wsDir,
      terminal: callerEnvOf({ HC_TERMINAL_ID: "t10", HC_TERMINAL_SOCKET: "/tmp/hc.sock" }).terminal,
    });
    expect(exitedHere.workspace?.uid).toBe(ws.uid);
    expect(exitedHere.ticket?.slug).toBe(wsTicket.slug);
  });
});

// ── 3. Stage 1 tmux Discovery & Backend-Agnostic Addressing ─────────────────

describe("Stage 1 tmux discovery, Linux /proc & macOS ps foreground detection, and backend-agnostic addressing", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("parseTerminalAddress accepts hc and tmux address formats cleanly", () => {
    expect(parseTerminalAddress("t5")).toEqual({ backend: "hc", ref: { machine: null, id: "t5" }, address: "t5", key: "hc:t5" });
    expect(parseTerminalAddress("hc:box/t5")).toEqual({ backend: "hc", ref: { machine: "box", id: "t5" }, address: "box/t5", key: "hc:box/t5" });
    expect(parseTerminalAddress("%12")).toEqual({ backend: "tmux", ref: { machine: null, id: "%12" }, address: "%12", key: "tmux:%12" });
    expect(parseTerminalAddress("tmux:%12")).toEqual({ backend: "tmux", ref: { machine: null, id: "%12" }, address: "%12", key: "tmux:%12" });
    expect(parseTerminalAddress("bogus")).toBeNull();
  });

  test("Linux /proc foreground detection walks through shell wrappers into tpgid agent without descending into MCP children", () => {
    const statLine = (pid: number, comm: string, ppid: number, pgrp: number, sid: number, tpgid: number) =>
      `${pid} (${comm}) S ${ppid} ${pgrp} ${sid} 34816 ${tpgid} 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0`;
    const procRoot = tmpDir();
    const repoCwd = tmpDir();
    mkdirSync(join(procRoot, "100", "task", "100"), { recursive: true });
    mkdirSync(join(procRoot, "200", "task", "200"), { recursive: true });
    mkdirSync(join(procRoot, "201"), { recursive: true });
    writeFileSync(join(procRoot, "100", "stat"), statLine(100, "zsh", 1, 100, 100, 200));
    writeFileSync(join(procRoot, "100", "cmdline"), "-zsh\0");
    writeFileSync(join(procRoot, "100", "task", "100", "children"), "200");
    writeFileSync(join(procRoot, "200", "stat"), statLine(200, "claude", 100, 200, 100, 200));
    writeFileSync(join(procRoot, "200", "cmdline"), "/usr/local/bin/claude\0--mcp-config\0/tmp/mcp.json\0");
    writeFileSync(join(procRoot, "200", "task", "200", "children"), "201");
    symlinkSync(repoCwd, join(procRoot, "200", "cwd"));
    writeFileSync(join(procRoot, "201", "stat"), statLine(201, "bun", 200, 200, 100, 200));
    writeFileSync(join(procRoot, "201", "cmdline"), "bun\0run\0src/index.ts\0mcp\0/work\0");

    expect(parseProcStat(statLine(100, "zsh (login)", 1, 100, 100, 200))).toEqual({
      pid: 100,
      comm: "zsh (login)",
      state: "S",
      ppid: 1,
      pgid: 100,
      sid: 100,
      tpgid: 200,
    });
    expect(parseProcCmdline("node\0/opt/pi/bin/pi\0--approve\0")).toEqual(["node", "/opt/pi/bin/pi", "--approve"]);

    const fg = inspectProcForeground(100, procRoot);
    expect(fg).toEqual({
      pid: 200,
      name: "claude",
      argv: ["/usr/local/bin/claude", "--mcp-config", "/tmp/mcp.json"],
      cwd: repoCwd,
    });
    // Fails open when procRoot does not contain the pid.
    expect(inspectProcForeground(999999, procRoot)).toBeNull();
  });

  test("macOS (darwin) ps fallback parses ps table, walks shell wrapper to foreground agent without descending into MCP children, and pairs with pane_current_path", () => {
    const psOut = [
      "  100     1   100   200 ttys003  Ss   -zsh",
      "  200   100   200   200 ttys003  S+   /opt/homebrew/bin/codex --no-alt-screen",
      "  201   200   200   200 ttys003  S+   /opt/homebrew/bin/bun run /Users/me/cuddy/src/index.ts mcp /Users/me/proj",
      "  300     1   300   300 ttys004  Ss+  /bin/bash",
    ].join("\n");
    const rows = parsePsTable(psOut);
    expect(rows).toHaveLength(4);
    const fg = selectPsForeground(rows, 100, "/dev/ttys003");
    expect(fg).toEqual({
      pid: 200,
      name: "codex",
      argv: ["/opt/homebrew/bin/codex", "--no-alt-screen"],
      cwd: null,
    });
    // Plain shell pane stays as bash.
    expect(selectPsForeground(rows, 300, "/dev/ttys004")).toEqual({
      pid: 300,
      name: "bash",
      argv: ["/bin/bash"],
      cwd: null,
    });
    // TTY-only match (when panePid has no tpgid) works on macOS `/dev/ttys003` -> `ttys003` too.
    expect(selectPsForeground(rows, null, "/dev/ttys003")?.name).toBe("codex");
    // Empty ps output fails open to null.
    expect(selectPsForeground([], 100, "/dev/ttys003")).toBeNull();

    // factsFromPane pairs macOS ps foreground (cwd: null) with tmux's #{pane_current_path}.
    const paneEntry = factsFromPane(
      ["%7", "work", "dev", "100", "0", "", "/Users/me/proj", "codex", "/dev/ttys003", "", "", "", "codex"],
      () => fg,
    );
    expect(paneEntry?.facts).toMatchObject({
      ref: { machine: null, id: "%7" },
      cwd: "/Users/me/proj",
      pid: 100,
      foregroundPid: 200,
      foreground: { name: "codex", argv: ["/opt/homebrew/bin/codex", "--no-alt-screen"] },
    });
  });

  test("discovers arbitrary user-started tmux panes by %id, supports setLabel, hand-started sessionsOf, adopt, detach, stop, and send", async () => {
    const standin = makeStandins();
    const runner = tmuxRunnerFor(standin);
    try {
      const folder = tmpDir();
      registerProject("app", folder);
      // Create an arbitrary user tmux session (not named cuddy-*) and start a live process in its pane.
      const created = runner(["new-session", "-d", "-s", "work", "-n", "editor", "-c", folder]);
      expect(created.status).toBe(0);
      expect(runner(["send-keys", "-t", "work:editor", "sleep 30", "Enter"]).status).toBe(0);

      // Pretend foreground inspection detects `claude` in the user pane.
      const tmux = tmuxTerminal({
        runner,
        inspectForeground: (pid) => ({ pid, name: "claude", argv: ["claude"], cwd: folder }),
      });

      const all = await tmux.list({});
      expect(all).toHaveLength(1);
      const pane = all[0]!;
      expect(pane.ref.id).toMatch(/^%\d+$/);
      expect(pane.cwd).toBe(folder);
      expect(pane.foreground).toEqual({ name: "claude", argv: ["claude"] });

      // setLabel persists @cuddy_project / @cuddy_labels and reads back via list().
      await tmux.setLabel!(pane.ref, PROJECT_LABEL, "app");
      const relisted = await tmux.get(pane.ref);
      expect(relisted?.labels[PROJECT_LABEL]).toBe("app");

      // Hand-started tmux session appears in sessionsOf() with key `tmux:%<n>`.
      const backends: TerminalBackends = { hc: spyTerminal("hc").terminal, tmux };
      const liveFacts = await readFacts({ terminals: backends, transcripts: () => null, now: Date.now() });
      // Explicitly feed listed tmux facts into sessionsOf (since default terminal_backend is hc until chosen or run exists).
      const withTmux = facts({
        sources: [
          { backend: "hc", machine: null, reach: "reachable", why: null },
          { backend: "tmux", machine: null, reach: "reachable", why: null },
        ],
        terminals: [listed(relisted!, "tmux")],
      });
      const sessions = sessionsOf(withTmux);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ key: `tmux:${pane.ref.id}`, backend: "tmux", harness: "claude", project: "app" });
      expect(findTarget(withTmux, sessions, `tmux:${pane.ref.id}`).session?.key).toBe(`tmux:${pane.ref.id}`);
      expect(findTarget(withTmux, sessions, pane.ref.id).session?.key).toBe(`tmux:${pane.ref.id}`);
      void liveFacts;

      // Backend-agnostic agent.adopt on tmux:%<n> stores terminal_backend: "tmux", terminal_id: "%<n>".
      const ctx = asCtx(backends);
      const adopted = await callV("agent.adopt", { terminal: `tmux:${pane.ref.id}`, title: "Tmux work", draft: true }, ctx);
      const adoptedRun = adopted.run as Run;
      expect(adoptedRun.terminal_backend).toBe("tmux");
      expect(adoptedRun.terminal_id).toBe(pane.ref.id);
      expect(adopted.terminal).toBe(`tmux:${pane.ref.id}`);

      // $TMUX_PANE resolves adopted tmux run in O(1) without spawning tmux.
      const spyTmuxRunner: TmuxRunner = () => {
        throw new Error("should not call tmux for direct pane lookup");
      };
      const caller = callerEnvOf({ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: pane.ref.id }, spyTmuxRunner);
      const here = agentHere({ launchId: null, folder, terminal: caller.terminal });
      expect(here.run?.id).toBe(adoptedRun.id);

      // send() delivers literally to live pane via load-buffer + paste-buffer -p -d + Enter.
      expect(await tmux.send(pane.ref, "hello from brief\r\nline 2")).toBe("sent");
      const tmuxCalls = standin.calls("tmux");
      const loadCall = tmuxCalls.find((c) => "loaded" in c);
      const pasteCall = tmuxCalls.find((c) => "pasted" in c);
      expect(loadCall).toBeDefined();
      expect(loadCall).toMatchObject({ loaded: "hello from brief\nline 2" });
      expect(pasteCall).toBeDefined();
      expect(pasteCall!.argv).toContain("-p");
      expect(pasteCall!.argv).toContain("-d");
      expect(pasteCall).toMatchObject({ pasted: "hello from brief\nline 2", bracketed: true });

      // run.detach detaches by tmux:%<n> without killing the pane.
      const detached = await callV("run.detach", { terminal: `tmux:${pane.ref.id}` }, ctx);
      expect(detached).toMatchObject({ detached: true, terminal: `tmux:${pane.ref.id}` });
      expect(getRun(adoptedRun.id)!.end_reason).toBe("detached");
      expect((await tmux.get(pane.ref))?.state).toBe("live");

      // agent.stop on an untracked hand-started tmux session dispatches kill to backends.tmux (not hc).
      const stopHc = spyTerminal("hc");
      const stopTmux = spyTerminal("tmux", [relisted!]);
      const stopRes = await callV("agent.stop", { target: `tmux:${pane.ref.id}` }, asCtx({ hc: stopHc.terminal, tmux: stopTmux.terminal }));
      expect(stopRes).toMatchObject({ killed: pane.ref.id });
      expect(stopTmux.calls).toContain(`kill:${pane.ref.id}`);
      expect(stopHc.calls.filter((c) => c.startsWith("kill:"))).toEqual([]);

      // kill ends the pane; subsequent send returns "gone".
      await tmux.kill(pane.ref);
      expect(await tmux.send(pane.ref, "after kill")).toBe("gone");
    } finally {
      standin.shutdown();
    }
  });
});

// ── 4. Bare `cuddy mcp`, Codex CALLER_ENV_VARS, Context-Aware Instructions, Readiness ──

describe("Bare cuddy mcp, Codex CALLER_ENV_VARS, context-aware MCP instructions, and readiness classification", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("bare `cuddy mcp` (no folder arg) defaults to process.cwd() and responds cleanly over stdio", async () => {
    const cwd = tmpDir();
    const proc = Bun.spawn([process.execPath, "run", ENTRY, "mcp"], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    proc.stdin.write(`${init}\n`);
    proc.stdin.end();
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    const reply = JSON.parse(stdout.trim());
    expect(reply.id).toBe(1);
    expect(reply.result.serverInfo.name).toBe("cuddy");
    expect(reply.result.instructions).toContain("ambient mode");
  });

  test("Codex workspace overrides forward CALLER_ENV_VARS to cuddy MCP server", () => {
    const overrides = codexOverrides({ root: "/ws/app/feat", machine: null });
    const mcp = overrides.find((o) => o.startsWith("mcp_servers.cuddy="))!;
    const parsed = (Bun.TOML.parse(`v = ${mcp.slice("mcp_servers.cuddy=".length)}`) as { v: { env_vars?: string[] } }).v;
    expect(parsed.env_vars).toEqual([...CALLER_ENV_VARS]);
  });

  test("serverFor(wsDir, env).instructions switches cleanly between active (workspace/run) and ambient mode, and primer mirrors tasks", () => {
    const outsideDir = tmpDir();
    const ambient = serverFor(outsideDir, {});
    expect(ambient.instructions).toContain("ambient mode");
    expect(ambient.instructions).toContain("Only call cuddy task/loop/ticket tools once this terminal is connected to cuddy");

    // Inside a registered workspace -> active instructions mentioning task_add/start/done/block and loop_start/done.
    registerProject("app", "/repos/app");
    const wsDir = tmpDir();
    const ticket = createTicket({ project: "app", title: "Feature X" });
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "feat-x", index: 1, created_at: "2026-11-01", ticket_id: ticket.id });
    const activeWs = serverFor(wsDir, {});
    expect(activeWs.instructions).toContain("Tasks board");
    expect(activeWs.instructions).toContain("task_add");
    expect(activeWs.instructions).toContain("task_block");
    expect(activeWs.instructions).toContain("loop_start");
    expect(activeWs.instructions).toContain("loop_done");

    // Outside a workspace, once a terminal is adopted -> active instructions; after detach -> ambient again!
    const draft = createTicket({ project: DRAFT_PROJECT, title: "Ad-hoc", draft: true });
    const run = createRun({
      ticket_id: draft.id,
      workspace_uid: null,
      project: DRAFT_PROJECT,
      folder: outsideDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t3",
      trust: "ask",
      started_by: "you",
    });
    const env = { HC_TERMINAL_ID: "t3", HC_TERMINAL_SOCKET: "/tmp/hc.sock" };
    expect(serverFor(outsideDir, env).instructions).toContain("Tasks board");
    endRun(run.id, "detached");
    expect(serverFor(outsideDir, env).instructions).toContain("ambient mode");

    // Primer explicitly mentions mirroring multi-step plans onto the cuddy Tasks board.
    const sample: PrimerFacts = {
      name: "feat-x",
      ticket: { slug: ticket.slug, title: ticket.title, loop: "change" },
      project: "app",
      repos: [],
      services: [],
      images: 0,
    };
    expect(renderPrimer(readFileSync(PRIMER_TEMPLATE, "utf8"), sample)).toContain("cuddy Tasks board");
  });

  test("harnessStatusOf and inspectToolReadiness classify shell, native, and cli accurately and fail open", () => {
    expect(harnessStatusOf(null)).toBe("off");
    expect(harnessStatusOf({ workspace_uid: null })).toBe("adopted");
    expect(harnessStatusOf({ workspace_uid: "ws-1" })).toBe("workspace");

    expect(inspectToolReadiness({ kind: "shell", harness: "shell" })).toBe("shell");
    expect(inspectToolReadiness({ kind: "agent", harness: "claude", run: { launch_id: "L1", workspace_uid: "ws-1" } })).toBe("native");
    expect(
      inspectToolReadiness({
        kind: "agent",
        harness: "claude",
        terminal: terminal({ id: "t1", foreground: { name: "claude", argv: ["claude", "--mcp-config", "/home/u/.cuddy/runtime/mcp-abc.json"] } }),
      }),
    ).toBe("native");
    expect(
      inspectToolReadiness({
        kind: "agent",
        harness: "codex",
        terminal: terminal({ id: "t2", foreground: { name: "codex", argv: ["codex", "-c", 'mcp_servers.cuddy={command = "cuddy"}'] } }),
      }),
    ).toBe("native");
    expect(
      inspectToolReadiness({
        kind: "agent",
        harness: "pi",
        terminal: terminal({ id: "t3", foreground: { name: "pi", argv: ["pi", "-e", "/home/u/.cuddy/runtime/pi-ext-1.mjs"] } }),
      }),
    ).toBe("native");
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "agy", folder: "/ws/a", terminal: terminal({ id: "t4", cwd: "/ws/a" }) },
        { exists: (p) => p === "/ws/a/.agents/plugins/cuddy/mcp_config.json" },
      ),
    ).toBe("native");
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "claude", terminal: terminal({ id: "t5", pid: 500, foregroundPid: 500, foreground: { name: "claude", argv: ["claude"] } }) },
        { hasCuddyMcpChild: (pid) => pid === 500 },
      ),
    ).toBe("native");
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "claude", terminal: terminal({ id: "t6", foreground: { name: "claude", argv: ["claude"] } }) },
        { hasCuddyMcpChild: () => false },
      ),
    ).toBe("cli");
    // Fail-open when a probe throws.
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "claude", terminal: terminal({ id: "t7", pid: 700, foreground: { name: "claude", argv: ["claude"] } }) },
        {
          hasCuddyMcpChild: () => {
            throw new Error("proc boom");
          },
        },
      ),
    ).toBe("cli");

    expect(argvHasCuddyWiring(["claude"])).toBe(false);
    expect(argvHasCuddyWiring(["claude", "--mcp-config", "/ws/.cuddy/mcp.json"])).toBe(true);

    // summarizeSession & summarizePlainShell expose harnessStatus & toolReadiness.
    const plain = summarizePlainShell(terminal({ id: "t8", cwd: "/tmp" }), "hc", "home");
    expect(plain).toMatchObject({ harnessStatus: "off", toolReadiness: "shell" });
    const adoptedRun = runFixture({ id: 9, ticket_id: 1, workspace_uid: null, launch_id: null, terminal_id: "t9" });
    const adoptedFacts = facts({
      tickets: [ticketFixture({ id: 1 })],
      runs: [adoptedRun],
      terminals: [listed(claudeTerminal({ id: "t9", foreground: { name: "claude", argv: ["claude"] } }))],
    });
    const adoptedSummary = summarizeSession(sessionsOf(adoptedFacts)[0]!, "home");
    expect(adoptedSummary).toMatchObject({ harnessStatus: "adopted", toolReadiness: "cli" });
  });
});

// ── 5. Chrome WS RPCs: session.detach, session.brief, terminal.launch enableHarness, tmux bridge ──

describe("Chrome WS RPCs: session.detach, session.brief, terminal.launch enableHarness, and tmux bridge", () => {
  let savedHome: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let chatDir: string;
  let repo: string;
  let tmuxSpy: ReturnType<typeof spyTerminal>;

  beforeEach(() => {
    const world = setupWorld();
    savedHome = process.env.CUDDY_HOME;
    process.env.CUDDY_HOME = world.dir;
    setLogPath(join(world.dir, "logs"));
    token = ensureChromeToken();
    chatDir = tmpDir();
    repo = makeRepoFixture(world.dir, "app", {
      withOrigin: true,
      yaml: `project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\n  base_branch: main\n  max_workspaces: 2\n`,
    });
    registerProject("app", repo);

    const idleChat = (address: string) => ({
      address,
      argv: ["env", "--", "claude"],
      cwd: chatDir,
      status: { state: "idle" as const, app: "claude-code" },
    });
    const blockedChat = {
      address: "t6",
      argv: ["env", "--", "claude"],
      cwd: chatDir,
      status: { state: "blocked" as const, app: "claude-code", kind: "permission" as const, msg: "Run rm -rf build?" },
      screen: "Allow bash command?\n❯ 1. Yes\n  2. No\n",
    };
    standins = makeStandins({
      hc: {
        server: { name: "dev-server", version: "0.1.21", pid: 7777 },
        terminals: [idleChat("t4"), blockedChat],
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    tmuxSpy = spyTerminal(
      "tmux",
      [claudeTerminal({ id: "%12", cwd: chatDir, foreground: { name: "claude", argv: ["claude"] } })],
      { "%12": "Claude Code ready\n❯ " },
    );
    web = webContext({
      backends: { hc, tmux: tmuxSpy.terminal },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web);
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    web.stop();
    standins.shutdown();
    resetLogPath();
    if (savedHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedHome;
    teardownWorld();
  });

  const hcTyped = () => standins.calls("hc").filter((c) => ["send", "keys", "interrupt"].includes(String(c.argv[0])));
  const hcKilled = () => standins.calls("hc").filter((c) => c.argv[0] === "kill");

  test("session.detach migrates tab bindings run:<id> -> hc:<addr>, broadcasts updates, never kills or types into terminal", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // Adopt t4 onto a draft ticket with an initial task, and bind a tab to run:<id>.
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Detach me", initialTask: { title: "Preserve me" } },
        "session.adopt_draft.result",
      );
      expect(adopted.ok).toBe(true);
      const runKey = `run:${adopted.runId}`;
      await web.chrome.bindTab(77, runKey, "user", { url: "http://localhost:3000/", title: "App" });
      expect(web.chrome.listBindings().find((b) => b.tabId === 77)?.sessionKey).toBe(runKey);

      const detach = await ext.request("session.detach", { sessionKey: runKey }, "session.detach.result");
      expect(detach).toMatchObject({ ok: true, terminalKey: "hc:t4" });

      // Binding migrated back to hc:t4, run ended as detached, ticket + task preserved, zero kill/typing.
      expect(web.chrome.listBindings().find((b) => b.tabId === 77)?.sessionKey).toBe("hc:t4");
      expect(getRun(adopted.runId)!.end_reason).toBe("detached");
      expect(getTicketBySlug(adopted.ticket.slug)).not.toBeNull();
      expect(listTasks({ ticketSlug: adopted.ticket.slug })).toHaveLength(1);
      expect(hcTyped()).toEqual([]);
      expect(hcKilled()).toEqual([]);

      // Workspace runs are refused cleanly over WS session.detach without ending the run.
      const wsTicket = createTicket({ project: "app", title: "WS locked" });
      const wsDir = tmpDir();
      registerWorkspace("app", repo, { dir: wsDir, branch: "ws-lock", index: 1, created_at: "2026-11-01", ticket_id: wsTicket.id });
      const wsRun = createRun({
        ticket_id: wsTicket.id,
        workspace_uid: getWorkspaceByDir(wsDir)!.uid,
        project: "app",
        folder: wsDir,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t4",
        launch_id: "L-ws-lock",
        trust: "ask",
        started_by: "you",
      });
      const refused = await ext.request("session.detach", { sessionKey: `run:${wsRun.id}` }, "session.detach.result");
      expect(refused).toMatchObject({
        ok: false,
        error: "Workspace runs are managed by their workspace and stay connected to cuddy.",
      });
      expect(getRun(wsRun.id)!.ended_at).toBeNull();
    } finally {
      ext.close();
    }
  });

  test("session.brief sends crisp 2-line CLI orientation via single explicit-Send seam, refuses blocked modal returning briefText, and refuses untracked terminals", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // Untracked terminal refused cleanly with zero typing.
      const untracked = await ext.request("session.brief", { sessionKey: "hc:t4" }, "session.brief.result");
      expect(untracked).toMatchObject({ ok: false, status: "error" });
      expect(hcTyped()).toEqual([]);

      // Adopt idle t4 -> draft defaults to tasks=true, loop=false: brief sends 1-line Tasks orientation referencing slug.
      const adoptedIdle = await ext.request("session.adopt_draft", { sessionKey: "hc:t4", title: "Brief target" }, "session.adopt_draft.result");
      const sent = await ext.request("session.brief", { sessionKey: `run:${adoptedIdle.runId}` }, "session.brief.result");
      const expectedBrief = formatSessionBrief(adoptedIdle.ticket.slug, { tasks: true, loop: false });
      expect(expectedBrief.split("\n")).toHaveLength(1);
      expect(expectedBrief).toContain(adoptedIdle.ticket.slug);
      expect(expectedBrief).toContain("cuddy task add");
      expect(expectedBrief).not.toContain("cuddy loop start");
      expect(sent).toMatchObject({ ok: true, status: "sent", briefText: expectedBrief });
      const delivered = standins.calls("hc").filter((c) => "sent" in c);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ to: "t4", sent: expectedBrief });

      // Enable Dev Loop on the live draft -> brief now sends the 2-line Tasks + Dev Loop orientation.
      const enabledLoop = await ext.request("session.configure", { sessionKey: `run:${adoptedIdle.runId}`, features: { loop: true } }, "session.configure.result");
      expect(enabledLoop).toMatchObject({ ok: true, features: { tasks: true, loop: true, telemetry: true } });
      const sentBoth = await ext.request("session.brief", { sessionKey: `run:${adoptedIdle.runId}` }, "session.brief.result");
      const expectedBoth = formatSessionBrief(adoptedIdle.ticket.slug);
      expect(expectedBoth.split("\n")).toHaveLength(2);
      expect(expectedBoth).toContain("cuddy loop start");
      expect(sentBoth).toMatchObject({ ok: true, status: "sent", briefText: expectedBoth });

      // Adopt blocked modal t6 -> brief refuses WITHOUT sending and returns briefText for Copy fallback!
      const adoptedBlocked = await ext.request("session.adopt_draft", { sessionKey: "hc:t6", title: "Blocked target" }, "session.adopt_draft.result");
      const sendsBeforeBlocked = hcTyped().length;
      const blocked = await ext.request("session.brief", { sessionKey: `run:${adoptedBlocked.runId}` }, "session.brief.result");
      expect(blocked).toMatchObject({
        ok: false,
        status: "blocked",
        briefText: formatSessionBrief(adoptedBlocked.ticket.slug, { tasks: true, loop: false }),
      });
      expect(hcTyped().length).toBe(sendsBeforeBlocked);
    } finally {
      ext.close();
    }
  });

  test("terminal.launch with enableHarness: true launches agent, adopts it as a draft run, and returns the run:<id> summary", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const launched = await ext.request(
        "terminal.launch",
        {
          machine: null,
          mode: "agent",
          harness: "claude",
          cwd: chatDir,
          name: "Fresh tracked agent",
          enableHarness: true,
          tabId: 88,
          url: "http://localhost:3000/",
          title: "Preview",
        },
        "terminal.launch.result",
      );
      expect(launched.ok).toBe(true);
      expect(launched.session.key).toMatch(/^run:\d+$/);
      expect(launched.session.harnessStatus).toBe("adopted");
      expect(launched.session.ticketSlug).toBeTruthy();
      expect(launched.session.ticketTitle).toBe("Fresh tracked agent");
      expect(web.chrome.listBindings().find((b) => b.tabId === 88)?.sessionKey).toBe(launched.session.key);
      // Launch + adopt must NEVER type into the terminal.
      expect(hcTyped()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("Chrome bridge adopts tmux:%12 and routes explicit user Sends (feedback.send and session.brief) to backends.tmux", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "tmux:%12", title: "Tmux session" },
        "session.adopt_draft.result",
      );
      expect(adopted.ok).toBe(true);
      expect(liveRunInTerminal("tmux", { machine: null, id: "%12" })?.id).toBe(adopted.runId);
      expect(liveRunOfTicket(getTicketBySlug(adopted.ticket.slug)!.id)?.terminal_backend).toBe("tmux");

      const brief = await ext.request("session.brief", { sessionKey: `run:${adopted.runId}` }, "session.brief.result");
      expect(brief).toMatchObject({ ok: true, status: "sent", briefText: formatSessionBrief(adopted.ticket.slug, { tasks: true, loop: false }) });
      expect(tmuxSpy.sent).toHaveLength(1);
      expect(tmuxSpy.sent[0]!.ref).toEqual({ machine: null, id: "%12" });
      expect(hcTyped()).toEqual([]);

      const feedback = await web.chrome.dispatchFeedback({
        id: "fb-tmux-1",
        sessionKey: `run:${adopted.runId}`,
        tabId: null,
        url: "http://localhost:3000/",
        title: "Local",
        viewport: { width: 1280, height: 800, dpr: 1 },
        message: "Fix spacing",
        pins: [],
      });
      expect(feedback.status).toBe("sent");
      expect(tmuxSpy.sent).toHaveLength(2);
      expect(hcTyped()).toEqual([]);
    } finally {
      ext.close();
    }
  });

  test("tmux (!can.status) refuses session.brief & queues feedback on visible confirmation dialogs or unreadable screen without calling send()", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "tmux:%12", title: "Modal tmux" },
        "session.adopt_draft.result",
      );
      const runKey = `run:${adopted.runId}`;
      const expectedBrief = formatSessionBrief(adopted.ticket.slug, { tasks: true, loop: false });

      const modalScreens = [
        "Allow bash command?\n❯ 1. Yes\n  2. No\n",
        "Allow bash command?",
        "Proceed with destructive change? [y/N]",
        "Trust this folder?",
        "   \n",
      ];

      for (const screen of modalScreens) {
        const beforeCount = tmuxSpy.sent.length;
        tmuxSpy.terminal.read = async () => ({ text: screen, complete: true });
        const brief = await ext.request("session.brief", { sessionKey: runKey }, "session.brief.result");
        expect(brief).toMatchObject({ ok: false, status: "blocked", briefText: expectedBrief });
        expect(tmuxSpy.sent.length).toBe(beforeCount);

        const fb = await web.chrome.dispatchFeedback({
          id: `fb-modal-${modalScreens.indexOf(screen)}`,
          sessionKey: runKey,
          tabId: null,
          url: "http://localhost:3000/",
          title: "Local",
          viewport: { width: 1280, height: 800, dpr: 1 },
          message: "Do not confirm modal",
          pins: [],
        });
        expect(fb.status).toBe("blocked");
        expect(tmuxSpy.sent.length).toBe(beforeCount);
      }

      // Throwing read() also fails closed as blocked without calling send().
      const beforeThrow = tmuxSpy.sent.length;
      tmuxSpy.terminal.read = async () => {
        throw new Error("capture-pane failed");
      };
      const readFailed = await ext.request("session.brief", { sessionKey: runKey }, "session.brief.result");
      expect(readFailed).toMatchObject({ ok: false, status: "blocked", briefText: expectedBrief });
      expect(tmuxSpy.sent.length).toBe(beforeThrow);
    } finally {
      ext.close();
    }
  });

  test("session.detach migrates pending annotations & open tasks back to terminalKey, leaves done tasks intact, and no-ops on already-ended runs", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      const adopted = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Detach migrations" },
        "session.adopt_draft.result",
      );
      const runKey = `run:${adopted.runId}`;
      const slug = adopted.ticket.slug;
      await web.chrome.bindTab(91, runKey, "user", { url: "http://localhost:3000/", title: "App" });

      const [ann] = createAnnotations([
        { ticketSlug: slug, sessionId: runKey, pageUrl: "http://localhost:3000/", comment: "Pending pin" },
      ]);
      const openTask = createTask({ ticketSlug: slug, title: "Open queued task", sessionId: runKey });
      const doneTask = createTask({ ticketSlug: slug, title: "Already done task", sessionId: runKey });
      completeTask(doneTask.id, { note: "finished", actor: "user" });

      const detach = await ext.request("session.detach", { sessionKey: runKey }, "session.detach.result");
      expect(detach).toMatchObject({ ok: true, terminalKey: "hc:t4" });

      expect(getAnnotation(ann!.id)).toMatchObject({ sessionId: "hc:t4", ticketSlug: slug, triageState: "pending" });
      expect(getTask(openTask.id)).toMatchObject({ sessionId: "hc:t4", ticketSlug: slug });
      expect(getTask(doneTask.id)).toMatchObject({ sessionId: runKey, status: "done" });
      expect(web.chrome.listBindings().find((b) => b.tabId === 91)?.sessionKey).toBe("hc:t4");

      // Same migration back to `tmux:%12` for a tmux session.
      const adoptedTmux = await ext.request(
        "session.adopt_draft",
        { sessionKey: "tmux:%12", title: "Detach tmux migrations" },
        "session.adopt_draft.result",
      );
      const tmuxRunKey = `run:${adoptedTmux.runId}`;
      const [tmuxAnn] = createAnnotations([
        { ticketSlug: adoptedTmux.ticket.slug, sessionId: tmuxRunKey, pageUrl: "http://localhost:3000/", comment: "Pending tmux pin" },
      ]);
      const tmuxTask = createTask({ ticketSlug: adoptedTmux.ticket.slug, title: "Open tmux task", sessionId: tmuxRunKey });
      const tmuxDetach = await ext.request("session.detach", { sessionKey: tmuxRunKey }, "session.detach.result");
      expect(tmuxDetach).toMatchObject({ ok: true, terminalKey: "tmux:%12" });
      expect(getAnnotation(tmuxAnn!.id)).toMatchObject({ sessionId: "tmux:%12", ticketSlug: adoptedTmux.ticket.slug });
      expect(getTask(tmuxTask.id)).toMatchObject({ sessionId: "tmux:%12", ticketSlug: adoptedTmux.ticket.slug });

      // Calling session.detach on an ALREADY-ended run (detached: false) must NOT rewrite existing bindings or DB rows.
      const adopted2 = await ext.request(
        "session.adopt_draft",
        { sessionKey: "hc:t4", title: "Ended externally" },
        "session.adopt_draft.result",
      );
      const endedRunKey = `run:${adopted2.runId}`;
      const [staleAnn] = createAnnotations([
        { ticketSlug: adopted2.ticket.slug, sessionId: endedRunKey, pageUrl: "http://localhost:3000/", comment: "Should not move on noop" },
      ]);
      await web.chrome.bindTab(92, endedRunKey, "user", { url: "http://localhost:3000/", title: "App2" });
      endRun(adopted2.runId, "exited");
      const noopDetach = await ext.request("session.detach", { sessionKey: endedRunKey }, "session.detach.result");
      expect(noopDetach).toMatchObject({ ok: true, terminalKey: "hc:t4" });
      expect(web.chrome.listBindings().find((b) => b.tabId === 92)?.sessionKey).toBe(endedRunKey);
      expect(getAnnotation(staleAnn!.id)?.sessionId).toBe(endedRunKey);
    } finally {
      ext.close();
    }
  });

  test("terminal.launch with enableHarness preflights claimed workspaces, preserves terminal + warning on adopt error, and synthesizes run:<id> on listing lag", async () => {
    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      // 1. Preflight: workspace already has a live run -> refuses BEFORE spawning any new terminal in hc!
      const wsTicket = createTicket({ project: "app", title: "Claimed WS" });
      const wsDir = tmpDir();
      registerWorkspace("app", repo, { dir: wsDir, branch: "claimed-ws", index: 1, created_at: "2026-11-01", ticket_id: wsTicket.id });
      createRun({
        ticket_id: wsTicket.id,
        workspace_uid: getWorkspaceByDir(wsDir)!.uid,
        project: "app",
        folder: wsDir,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t99",
        launch_id: "L-claimed",
        trust: "ask",
        started_by: "you",
      });
      const runsBefore = standins.calls("hc").filter((c) => c.argv[0] === "run").length;
      const preflightDenied = await ext.request(
        "terminal.launch",
        { machine: null, mode: "agent", harness: "claude", cwd: wsDir, enableHarness: true },
        "terminal.launch.result",
      );
      expect(preflightDenied.ok).toBe(false);
      expect(preflightDenied.error).toContain("which is live");
      expect(standins.calls("hc").filter((c) => c.argv[0] === "run").length).toBe(runsBefore);

      // 2. Listing lag after adoptDraftSession succeeds (persisting through bindTab too): synthesized run:<id> summary is returned & bound!
      const origListResolved = web.chrome.listResolvedSessions.bind(web.chrome);
      let lagCalls = 0;
      web.chrome.listResolvedSessions = async () => {
        lagCalls += 1;
        const list = await origListResolved();
        // Simulate sustained listing lag after adopt by stripping `run:` entries on every post-launch call.
        if (lagCalls >= 2) return list.filter((r) => !r.summary.key.startsWith("run:"));
        return list;
      };
      const lagged = await ext.request(
        "terminal.launch",
        {
          machine: null,
          mode: "agent",
          harness: "claude",
          cwd: chatDir,
          name: "Lagged tracked agent",
          enableHarness: true,
          tabId: 101,
          url: "http://localhost:3000/",
          title: "Preview",
        },
        "terminal.launch.result",
      );
      web.chrome.listResolvedSessions = origListResolved;
      expect(lagged.ok).toBe(true);
      expect(lagged.session.key).toMatch(/^run:\d+$/);
      expect(lagged.session.harnessStatus).toBe("adopted");
      expect(lagged.session.ticketTitle).toBe("Lagged tracked agent");
      expect(web.chrome.listBindings().find((b) => b.tabId === 101)?.sessionKey).toBe(lagged.session.key);

      // 3. Adopt failure after primary.run succeeds: does NOT orphan terminal; returns ok: true + session + warning and binds tab.
      const origAdopt = web.chrome.adoptDraftSession.bind(web.chrome);
      web.chrome.adoptDraftSession = async () => {
        throw new CuddyError("transient adopt race", "RUN_CLAIMED");
      };
      const warned = await ext.request(
        "terminal.launch",
        {
          machine: null,
          mode: "agent",
          harness: "claude",
          cwd: chatDir,
          name: "Adopt failed agent",
          enableHarness: true,
          tabId: 102,
          url: "http://localhost:3000/",
          title: "Preview",
        },
        "terminal.launch.result",
      );
      web.chrome.adoptDraftSession = origAdopt;
      expect(warned.ok).toBe(true);
      expect(warned.warning).toBe("transient adopt race");
      expect(warned.session.key).toMatch(/^hc:t\d+$/);
      expect(warned.session.harnessStatus).toBe("off");
      expect(web.chrome.listBindings().find((b) => b.tabId === 102)?.sessionKey).toBe(warned.session.key);
    } finally {
      ext.close();
    }
  });
});

// ── 6. Edge cases ──

describe("edge cases of attaching and launching", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("detached hc & tmux terminals calling MCP task_add/loop_start and CLI task add/loop start inside a workspace do NOT mutate workspace ticket/tasks/loop", async () => {
    registerProject("app", "/repos/app");
    const wsTicket = createTicket({ project: "app", title: "Workspace protected" });
    const wsDir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "ws-prot", index: 1, created_at: "2026-11-01", ticket_id: wsTicket.id });
    const ws = getWorkspaceByDir(wsDir)!;
    createRun({
      ticket_id: wsTicket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-ws-prot",
      trust: "ask",
      started_by: "you",
    });

    const now = Date.now();
    const detachedHc = createRun({
      ticket_id: createTicket({ project: "app", title: "Detached HC", draft: true }).id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
      started_at: now - 2_000,
    });
    endRun(detachedHc.id, "detached", now - 1_000);

    const detachedTmux = createRun({
      ticket_id: createTicket({ project: "app", title: "Detached Tmux", draft: true }).id,
      workspace_uid: null,
      project: "app",
      folder: wsDir,
      harness: "codex",
      terminal_backend: "tmux",
      terminal_id: "%42",
      trust: "ask",
      started_by: "you",
      started_at: now - 2_000,
    });
    endRun(detachedTmux.id, "detached", now - 1_000);

    const envs = [
      { HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: "/tmp/nonexistent-hc.sock" },
      { TMUX: "/tmp/nonexistent-tmux,1,0", TMUX_PANE: "%42" },
    ];

    for (const env of envs) {
      // MCP surface: viaVerb propagates terminal -> task_add & loop_start refuse without mutating wsTicket.
      const server = serverFor(wsDir, env);
      const mcpTaskAdd = await server.tools.find((t) => t.name === "task_add")!.call({ title: "Must not leak" });
      expect(mcpTaskAdd.isError).toBe(true);
      expect(mcpTaskAdd.result).toMatchObject({ ok: false, error: { code: "NO_TICKET_HERE" } });

      const mcpLoopStart = await server.tools.find((t) => t.name === "loop_start")!.call({ step_id: "build" });
      expect(mcpLoopStart.isError).toBe(true);
      expect(mcpLoopStart.result).toMatchObject({ ok: false, error: { code: "NO_TICKET_HERE" } });

      // CLI surface: cliContext propagates terminal -> task.add & loop.start refuse without mutating wsTicket.
      const ctx: VerbContext = { ...cliContext(env), cwd: wsDir, interactive: null };
      const cliTaskErr = await callV("task.add", { title: "Must not leak CLI" }, ctx).catch((e) => e);
      expect(cliTaskErr).toBeInstanceOf(CuddyError);
      expect(cliTaskErr.code).toBe("NO_TICKET_HERE");

      const cliLoopErr = await callV("loop.start", { step_id: "build" }, ctx).catch((e) => e);
      expect(cliLoopErr).toBeInstanceOf(CuddyError);
      expect(cliLoopErr.code).toBe("NO_TICKET_HERE");
    }

    expect(listTasks({ ticketSlug: wsTicket.slug })).toEqual([]);
    expect(readLoop(wsTicket.slug).activeStepId).toBeNull();
  });

  test("sendKeys normalizes CRLF/CR, uses private load-buffer + paste-buffer -p -d, supports enter: false, and cleans up buffer on failure", () => {
    const calls: { args: string[]; input?: string }[] = [];
    const ok = (): SpawnSyncReturns<string> => ({ pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null });
    const fail = (stderr: string): SpawnSyncReturns<string> => ({ pid: 0, output: [], stdout: "", stderr, status: 1, signal: null });

    const runner: TmuxRunner = (args, opts) => {
      calls.push({ args, input: opts?.input });
      return ok();
    };
    sendKeys({ target: "%12", line: "alpha\r\nbeta\rgamma", literal: true }, runner);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.args.slice(0, 2)).toEqual(["load-buffer", "-b"]);
    const bufName = calls[0]!.args[2]!;
    expect(bufName).toMatch(/^cuddy-/);
    expect(calls[0]!.args[3]).toBe("-");
    expect(calls[0]!.input).toBe("alpha\nbeta\ngamma");
    expect(calls[1]!.args).toEqual(["paste-buffer", "-p", "-d", "-b", bufName, "-t", "%12"]);
    expect(calls[2]!.args).toEqual(["send-keys", "-t", "%12", "Enter"]);

    // enter: false skips Enter.
    calls.length = 0;
    sendKeys({ target: "%12", line: "no enter", literal: true, enter: false }, runner);
    expect(calls.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer"]);

    // paste-buffer failure calls delete-buffer to clean up the private named buffer.
    const failCalls: string[][] = [];
    const failingRunner: TmuxRunner = (args) => {
      failCalls.push(args);
      return args[0] === "paste-buffer" ? fail("can't find pane") : ok();
    };
    expect(() => sendKeys({ target: "%99", line: "text", literal: true }, failingRunner)).toThrow(/paste-buffer/);
    expect(failCalls.map((a) => a[0])).toEqual(["load-buffer", "paste-buffer", "delete-buffer"]);
    expect(failCalls[2]![2]).toBe(failCalls[0]![2]);
  });

  test("inspectProcForeground returns [] on empty children without scanning /proc, and reuses hoisted ProcScanCache on fallback", () => {
    const statLine = (pid: number, comm: string, ppid: number, pgrp: number, sid: number, tpgid: number) =>
      `${pid} (${comm}) S ${ppid} ${pgrp} ${sid} 34816 ${tpgid} 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0`;
    const procRoot = tmpDir();
    mkdirSync(join(procRoot, "100", "task", "100"), { recursive: true });
    mkdirSync(join(procRoot, "200"), { recursive: true });
    writeFileSync(join(procRoot, "100", "stat"), statLine(100, "zsh", 1, 100, 100, 100));
    writeFileSync(join(procRoot, "100", "cmdline"), "-zsh\0");
    // Empty children file for an idle shell pane: MUST NOT fall through to scanAll().
    writeFileSync(join(procRoot, "100", "task", "100", "children"), "");
    // Decoy process in procRoot that a bogus fallback scanAll() would wrongly discover as a child of 100.
    writeFileSync(join(procRoot, "200", "stat"), statLine(200, "claude", 100, 100, 100, 100));
    writeFileSync(join(procRoot, "200", "cmdline"), "claude\0");

    const cache: ProcScanCache = { allStats: null };
    const fg = inspectProcForeground(100, procRoot, cache);
    expect(fg).toEqual({ pid: 100, name: "zsh", argv: ["-zsh"], cwd: null });
    expect(cache.allStats).toBeNull();

    // Without a `children` file (kernel lacking CONFIG_PROC_CHILDREN), fallback scans once into the shared cache.
    const noChildrenProc = tmpDir();
    mkdirSync(join(noChildrenProc, "300"), { recursive: true });
    mkdirSync(join(noChildrenProc, "301"), { recursive: true });
    writeFileSync(join(noChildrenProc, "300", "stat"), statLine(300, "bash", 1, 300, 300, 300));
    writeFileSync(join(noChildrenProc, "300", "cmdline"), "bash\0");
    writeFileSync(join(noChildrenProc, "301", "stat"), statLine(301, "codex", 300, 300, 300, 300));
    writeFileSync(join(noChildrenProc, "301", "cmdline"), "codex\0");
    const sharedCache: ProcScanCache = { allStats: null };
    expect(inspectProcForeground(300, noChildrenProc, sharedCache)?.name).toBe("codex");
    const firstSnapshot = sharedCache.allStats;
    expect(firstSnapshot).not.toBeNull();
    expect(inspectProcForeground(300, noChildrenProc, sharedCache)?.name).toBe("codex");
    expect(sharedCache.allStats).toBe(firstSnapshot);
  });

  test("hasCuddyMcpChildProc inspects all threads in /proc/<pid>/task/<tid>/children so worker-thread MCP children classify as native", () => {
    const procRoot = tmpDir();
    mkdirSync(join(procRoot, "500", "task", "500"), { recursive: true });
    mkdirSync(join(procRoot, "500", "task", "505"), { recursive: true });
    mkdirSync(join(procRoot, "510"), { recursive: true });
    // Main thread has no children; worker thread 505 owns `cuddy mcp`.
    writeFileSync(join(procRoot, "500", "task", "500", "children"), "");
    writeFileSync(join(procRoot, "500", "task", "505", "children"), "510");
    writeFileSync(join(procRoot, "510", "cmdline"), "bun\0/home/u/cuddy/src/index.ts\0mcp\0/ws\0");

    expect(hasCuddyMcpChildProc(500, procRoot)).toBe(true);
    expect(
      inspectToolReadiness(
        {
          kind: "agent",
          harness: "claude",
          terminal: terminal({ id: "t5", pid: 500, foregroundPid: 500, foreground: { name: "claude", argv: ["claude"] } }),
        },
        { hasCuddyMcpChild: (pid) => hasCuddyMcpChildProc(pid, procRoot) },
      ),
    ).toBe("native");
  });

  test("ps -axww output parses cleanly with wide (>80 col) arguments", () => {
    const res = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,pgid=,tpgid=,tty=,stat=,args="], { encoding: "utf8", timeout: 2_000 });
    expect(res.status).toBe(0);
    const parsed = parsePsTable(res.stdout);
    expect(parsed.length).toBeGreaterThan(0);
  });

  test("summarizeSession populates terminalAddress on live tmux sessions so sessionKeyMoves follows tmux:%12 <-> run:<id>", () => {
    const tmuxTerm = claudeTerminal({ id: "%12", cwd: "/tmp/work", foreground: { name: "claude", argv: ["claude"] } });
    const untrackedFacts = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "tmux", machine: null, reach: "reachable", why: null },
      ],
      terminals: [listed(tmuxTerm, "tmux")],
    });
    const untrackedSum = summarizeSession(sessionsOf(untrackedFacts)[0]!, "home");
    expect(untrackedSum).toMatchObject({
      key: "tmux:%12",
      backend: "tmux",
      terminalAddress: "%12",
      hcAddress: null,
      controllable: false,
    });

    const adoptedRun = runFixture({
      id: 42,
      ticket_id: 1,
      workspace_uid: null,
      launch_id: null,
      terminal_backend: "tmux",
      terminal_id: "%12",
    });
    const adoptedFacts = facts({
      tickets: [ticketFixture({ id: 1 })],
      runs: [adoptedRun],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "tmux", machine: null, reach: "reachable", why: null },
      ],
      terminals: [listed(tmuxTerm, "tmux")],
    });
    const adoptedSum = summarizeSession(sessionsOf(adoptedFacts)[0]!, "home");
    expect(adoptedSum).toMatchObject({
      key: "run:42",
      backend: "tmux",
      terminalAddress: "%12",
      hcAddress: null,
      controllable: false,
    });

    expect([...sessionKeyMoves([untrackedSum], [adoptedSum])]).toEqual([["tmux:%12", "run:42"]]);
    expect([...sessionKeyMoves([adoptedSum], [untrackedSum])]).toEqual([["run:42", "tmux:%12"]]);
    expect([...sessionKeyMoves([], [adoptedSum], ["tmux:%12"])]).toEqual([["tmux:%12", "run:42"]]);
  });

  test("legacy-live precedence over stale detached pane, bounded ID reuse across restart/reboot/workspace, and detached CUDDY_LAUNCH_ID suppression", () => {
    registerProject("app", "/repos/app");
    const ws1Ticket = createTicket({ project: "app", title: "WS 1" });
    const ws1Dir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: ws1Dir, branch: "ws-1", index: 1, created_at: "2026-11-01", ticket_id: ws1Ticket.id });
    const ws1 = getWorkspaceByDir(ws1Dir)!;
    createRun({
      ticket_id: ws1Ticket.id,
      workspace_uid: ws1.uid,
      project: "app",
      folder: ws1Dir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-ws-1",
      trust: "ask",
      started_by: "you",
    });

    const now = Date.now();
    // (a) Pane %3 had a detached run earlier, AND now hosts a live legacy cuddy tmux window run -> live legacy run wins!
    const oldPaneDetached = createRun({
      ticket_id: createTicket({ project: "app", title: "Old pane", draft: true }).id,
      workspace_uid: null,
      project: "app",
      folder: ws1Dir,
      harness: "claude",
      terminal_backend: "tmux",
      terminal_id: "%3",
      trust: "ask",
      started_by: "you",
      started_at: now - 5_000,
    });
    endRun(oldPaneDetached.id, "detached", now - 4_000);
    const liveLegacyTicket = createTicket({ project: "app", title: "Live legacy" });
    const liveLegacyRun = createRun({
      ticket_id: liveLegacyTicket.id,
      workspace_uid: null,
      project: "app",
      folder: ws1Dir,
      harness: "claude",
      terminal_backend: "tmux",
      terminal_id: "devbox-claude-legacy",
      trust: "ask",
      started_by: "you",
      started_at: now - 1_000,
    });
    const fakeLegacyTmux: TmuxRunner = () => ({
      pid: 0,
      output: [],
      stdout: "cuddy-devbox-claude-legacy\tdevbox-claude-legacy\n",
      stderr: "",
      status: 0,
      signal: null,
    });
    const legacyCaller = callerEnvOf({ TMUX: "/tmp/no-sock,1,0", TMUX_PANE: "%3" }, fakeLegacyTmux);
    const legacyHere = agentHere({ launchId: null, folder: ws1Dir, terminal: legacyCaller.terminal });
    expect(legacyHere.run?.id).toBe(liveLegacyRun.id);
    expect(legacyHere.ticket?.slug).toBe(liveLegacyTicket.slug);

    // (b) Terminal ID reuse across host reboot, server restart (socket mtime), or different workspace does NOT poison `%0` / `t1`!
    const oldDetached = createRun({
      ticket_id: createTicket({ project: "app", title: "Before reboot", draft: true }).id,
      workspace_uid: null,
      project: "app",
      folder: ws1Dir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t7",
      trust: "ask",
      started_by: "you",
      started_at: now - 20_000,
    });
    endRun(oldDetached.id, "detached", now - 10_000);

    // 1. Rebooted after detach (bootTimeMs > ended_at) -> NOT poisoned, resolves ws1!
    const afterReboot = agentHere({
      launchId: null,
      folder: ws1Dir,
      terminal: { backend: "hc", ref: { machine: null, id: "t7" } },
      bootTimeMs: now - 5_000,
    });
    expect(afterReboot.workspace?.uid).toBe(ws1.uid);
    expect(afterReboot.ticket?.slug).toBe(ws1Ticket.slug);

    // 2. hc restarted after detach (live socket file created now > ended_at) -> NOT poisoned, resolves ws1!
    const freshSock = join(tmpDir(), "hc.sock");
    writeFileSync(freshSock, "");
    const restartedCaller = callerEnvOf({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: freshSock });
    const afterRestart = agentHere({ launchId: null, folder: ws1Dir, terminal: restartedCaller.terminal });
    expect(afterRestart.workspace?.uid).toBe(ws1.uid);
    expect(afterRestart.ticket?.slug).toBe(ws1Ticket.slug);

    // 3. Different workspace ws2 with same terminal ID -> NOT poisoned!
    const ws2Ticket = createTicket({ project: "app", title: "WS 2" });
    const ws2Dir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: ws2Dir, branch: "ws-2", index: 2, created_at: "2026-11-01", ticket_id: ws2Ticket.id });
    const inOtherWs = agentHere({
      launchId: null,
      folder: ws2Dir,
      terminal: { backend: "hc", ref: { machine: null, id: "t7" } },
    });
    expect(inOtherWs.workspace?.dir).toBe(ws2Dir);
    expect(inOtherWs.ticket?.slug).toBe(ws2Ticket.slug);

    // (c) CUDDY_LAUNCH_ID pointing to a run ended with "detached" suppresses workspace AND returns AMBIENT_INSTRUCTIONS!
    const ws3Ticket = createTicket({ project: "app", title: "WS 3" });
    const ws3Dir = tmpDir();
    registerWorkspace("app", "/repos/app", { dir: ws3Dir, branch: "ws-3", index: 3, created_at: "2026-11-01", ticket_id: ws3Ticket.id });
    const detachedLaunchRun = createRun({
      ticket_id: ws3Ticket.id,
      workspace_uid: getWorkspaceByDir(ws3Dir)!.uid,
      project: "app",
      folder: ws3Dir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t8",
      launch_id: "L-detached-ws",
      trust: "ask",
      started_by: "you",
    });
    endRun(detachedLaunchRun.id, "detached", now);
    const launchHere = agentHere({ launchId: "L-detached-ws", folder: ws3Dir });
    expect(launchHere.run).toBeNull();
    expect(launchHere.workspace).toBeNull();
    expect(launchHere.ticket).toBeNull();
    expect(serverFor(ws3Dir, { CUDDY_LAUNCH_ID: "L-detached-ws" }).instructions).toContain("ambient mode");
  });

  test("multi-pane cuddy tmux window treats only the owning pane as isCuddyRun, kills sibling via kill-pane, and guards setLabel collisions & control chars", async () => {
    const meta = JSON.stringify({ cwd: "/ws/r1", labels: { "cuddy.run": "L1" } });
    const paneRows = [
      ["%1", "cuddy-r1", "r1", "1001", "0", "", "/ws/r1", "claude", "/dev/pts/1", meta, "", "", "claude"].join("\t"),
      ["%2", "cuddy-r1", "r1", "1002", "0", "", "/ws/r1", "bash", "/dev/pts/2", meta, "", "", "bash"].join("\t"),
    ].join("\n");

    const killedCalls: string[][] = [];
    const ok = (stdout = ""): SpawnSyncReturns<string> => ({ pid: 0, output: [], stdout, stderr: "", status: 0, signal: null });
    let siblingAlive = true;
    const runner: TmuxRunner = (args) => {
      if (args[0] === "list-panes") {
        const rows = paneRows.split("\n").filter((r) => siblingAlive || !r.startsWith("%2\t"));
        return ok(rows.join("\n") + "\n");
      }
      if (args[0] === "kill-pane") {
        killedCalls.push(args);
        if (args.includes("%2")) siblingAlive = false;
        return ok();
      }
      if (args[0] === "kill-session") {
        killedCalls.push(args);
        return ok();
      }
      return ok();
    };

    const tmux = tmuxTerminal({
      runner,
      inspectForeground: (pid) => ({ pid, name: pid === 1001 ? "claude" : "bash", argv: [pid === 1001 ? "claude" : "bash"], cwd: "/ws/r1" }),
    });
    const list = await tmux.list({});
    expect(list.map((t) => t.ref.id)).toEqual(["r1", "%2"]);

    // Killing split sibling pane %2 calls kill-pane -t %2 and NEVER kill-session!
    await tmux.kill({ machine: null, id: "%2" });
    expect(killedCalls).toEqual([["kill-pane", "-t", "%2"]]);

    // Explicit paneId in @cuddy selects that exact pane even if it appears second.
    const metaWithPane = JSON.stringify({ cwd: "/ws/r1", labels: {}, paneId: "%2" });
    expect(factsFromPane(["%1", "cuddy-r1", "r1", "1001", "0", "", "/ws/r1", "bash", "/dev/pts/1", metaWithPane, "", "", "bash"])?.isCuddyRun).toBe(false);
    expect(factsFromPane(["%2", "cuddy-r1", "r1", "1002", "0", "", "/ws/r1", "claude", "/dev/pts/2", metaWithPane, "", "", "claude"])?.isCuddyRun).toBe(true);

    // setLabel: option name never collides with @cuddy_labels, and control characters (\t, \n, \r) are rejected.
    expect(tmuxLabelOption(PROJECT_LABEL)).toBe("@cuddy_project");
    expect(tmuxLabelOption("labels")).toBe("@cuddy_lbl_labels");
    expect(tmuxLabelOption("cuddy.labels")).toBe("@cuddy_lbl_labels");

    const standin = makeStandins();
    try {
      const sRunner = tmuxRunnerFor(standin);
      sRunner(["new-session", "-d", "-s", "work", "-n", "sh", "-c", tmpDir()]);
      sRunner(["send-keys", "-t", "work:sh", "sleep 30", "Enter"]);
      const st = tmuxTerminal({ runner: sRunner });
      const [pane] = await st.list({});
      await expect(st.setLabel!(pane!.ref, PROJECT_LABEL, "bad\tvalue")).rejects.toMatchObject({ code: "INVALID_LABEL" });
      await expect(st.setLabel!(pane!.ref, PROJECT_LABEL, "bad\nvalue")).rejects.toMatchObject({ code: "INVALID_LABEL" });
      await expect(st.setLabel!(pane!.ref, PROJECT_LABEL, "bad\rvalue")).rejects.toMatchObject({ code: "INVALID_LABEL" });
      await st.setLabel!(pane!.ref, "labels", "custom");
      const updated = await st.get(pane!.ref);
      expect(updated?.labels.labels).toBe("custom");
    } finally {
      standin.shutdown();
    }
  });

  test("runless pi wiring, agy ancestor/workspace plugin walk, agent.stop plain tmux shell refusal, and untracked tmux browser caller resolution", async () => {
    // 1. Runless pi & workspace pi-cuddy wiring recognized.
    expect(argvHasCuddyWiring(["pi", "-e", "/tmp/custom-home/runtime/pi-a1b2c3d4.ts"])).toBe(true);
    expect(argvHasCuddyWiring(["pi", "--extension=/tmp/custom/runtime/pi-9999.ts"])).toBe(true);
    expect(argvHasCuddyWiring(["pi", "-e", "/ws/proj/.cuddy/pi-cuddy.ts"])).toBe(true);

    // 2. agy readiness walks up ancestor dirs AND checks workspaceHolding(folder)?.dir across .git boundary.
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "agy", folder: "/ws/a/repo/src/components", terminal: terminal({ id: "t4", cwd: "/ws/a/repo/src/components" }) },
        { exists: (p) => p === "/ws/a/repo/.agents/plugins/cuddy/mcp_config.json" },
      ),
    ).toBe("native");

    registerProject("app", "/repos/app");
    const wsDir = tmpDir();
    const nestedDir = join(wsDir, "repo", "src");
    mkdirSync(nestedDir, { recursive: true });
    registerWorkspace("app", "/repos/app", { dir: wsDir, branch: "agy-ws", index: 1, created_at: "2026-11-01" });
    expect(
      inspectToolReadiness(
        { kind: "agent", harness: "agy", folder: nestedDir, terminal: terminal({ id: "t4", cwd: nestedDir }) },
        {
          exists: (p) =>
            p === join(wsDir, "repo", ".git") || p === join(wsDir, ".agents", "plugins", "cuddy", "mcp_config.json"),
        },
      ),
    ).toBe("native");

    // 3. agent.stop refuses a plain non-agent tmux shell (%12 running bash) with TARGET_NOT_FOUND.
    const plainShellTmux = spyTerminal("tmux", [
      terminal({ id: "%12", cwd: "/tmp", foreground: { name: "bash", argv: ["/bin/bash"] }, app: null }),
    ]);
    const stopPlainErr = await callV(
      "agent.stop",
      { target: "%12" },
      asCtx({ hc: spyTerminal("hc").terminal, tmux: plainShellTmux.terminal }),
    ).catch((e) => e);
    expect(stopPlainErr).toBeInstanceOf(CuddyError);
    expect(stopPlainErr.code).toBe("TARGET_NOT_FOUND");
    expect(plainShellTmux.calls.filter((c) => c.startsWith("kill:"))).toEqual([]);

    // 4. Untracked tmux pane calling browser_* resolves caller via sessionKey "tmux:%12".
    const caller = resolveChromeCaller("/tmp/work", { TMUX: "/tmp/no-sock,1,0", TMUX_PANE: "%12" });
    expect(caller).toMatchObject({ sessionKey: "tmux:%12", runId: null, hcTerminalId: null, folder: "/tmp/work" });
    const untrackedTmux = summarizeSession(
      sessionsOf(
        facts({
          sources: [
            { backend: "hc", machine: null, reach: "reachable", why: null },
            { backend: "tmux", machine: null, reach: "reachable", why: null },
          ],
          terminals: [listed(claudeTerminal({ id: "%12", cwd: "/tmp/work", foreground: { name: "claude", argv: ["claude"] } }), "tmux")],
        }),
      )[0]!,
      "home",
    );
    expect(matchCallerSession([untrackedTmux], caller)?.key).toBe("tmux:%12");
  });
});

// ── 6. Harness UX Polish: Reattach detached draft & strip raw CLI command titles ──

describe("Harness UX Polish: reattach same-terminal detached draft & strip raw CLI command titles", () => {
  beforeEach(() => setupWorld());
  afterEach(() => teardownWorld());

  test("strip raw CLI command OSC titles in sessionDisplayName, resolveSessionName, and resolvePlainShellName while preserving genuine prose titles", () => {
    // A case seen in use: `t4z` (`work / UX Triage`, OSC `agy -r <uuid>`).
    const agyTitle = "agy -r 1a2b3c4d-0000-4000-8000-000000000001";
    const t4zTerm = terminal({
      id: "t4z",
      cwd: "/scratch",
      title: agyTitle,
      app: "antigravity",
      labels: { where: "work / UX Triage" },
      foreground: { name: "agy", argv: ["env", "--", "agy", "-r", "1a2b3c4d-0000-4000-8000-000000000001"] },
    });
    const t4zFacts = facts({ terminals: [listed(t4zTerm)] });
    const [t4zSession] = sessionsOf(t4zFacts);
    expect(sessionDisplayName(t4zSession!)).toBe("UX Triage");
    expect(resolveSessionName(t4zSession!)).toEqual({ name: "UX Triage", where: "work / UX Triage" });

    // Other raw CLI invocations & bare UUIDs are rejected across harnesses and runtimes.
    for (const raw of [
      "agy -r 1a2b3c4d-0000-4000-8000-000000000001",
      "./bin/agy -r 1a2b3c4d-0000-4000-8000-000000000001",
      "../agy -r 1a2b3c4d-0000-4000-8000-000000000001",
      "/usr/local/bin/agy -r 1a2b3c4d-0000-4000-8000-000000000001",
      "env FOO=1 claude --resume abc",
      "env -u CLAUDECODE -- FOO=1 claude --resume abc",
      "FOO=1 claude --resume abc",
      "claude --resume 1a2b3c4d-0000-4000-8000-000000000002",
      "claude -p fix",
      "codex exec --full-auto fix tests",
      "codex resume 019abc12",
      "pi -e /tmp/ext.mjs",
      "bun run src/index.ts",
      "node server.js",
      "python3 -m http.server",
      "uv run pytest",
      "zsh -lc 'echo hi'",
      "1a2b3c4d-0000-4000-8000-000000000001",
    ]) {
      expect([raw, isRawCommandTitle(raw)]).toEqual([raw, true]);
    }

    // Echoed foreground argv is rejected even for arbitrary custom binaries (including ellipsis-truncated OSC echoes).
    expect(isRawCommandTitle("mytool --watch src/app.ts", ["/usr/local/bin/mytool", "--watch", "src/app.ts"])).toBe(true);
    expect(isRawCommandTitle("mytool --watch src/", ["/usr/local/bin/mytool", "--watch", "src/app.ts"])).toBe(true);
    expect(isRawCommandTitle("mytool --watch src/app…", ["/usr/local/bin/mytool", "--watch", "src/app.ts"])).toBe(true);
    expect(isRawCommandTitle("mytool --watch src/app...", ["/usr/local/bin/mytool", "--watch", "src/app.ts"])).toBe(true);
    expect(isRawCommandTitle("env FOO=1 ./bin/mytool --watch src/app…", ["/usr/local/bin/mytool", "--watch", "src/app.ts"])).toBe(true);

    // Genuine prose titles that happen to mention a harness or runtime word (and slashes, `--`, or filenames) are preserved!
    for (const prose of [
      "Claude integration for auth",
      "Claude - fix auth header",
      "Node upgrade plan",
      "Bun migration notes",
      "UX Triage",
      "Gemini setup alongside Claude Code",
      "Claude UI/UX polish",
      "Node 20/22 migration plan",
      "Bash script for CI/CD pipeline",
      "Claude update package.json deps",
      "Codex read/write sandbox audit",
      "Node -- ESM migration",
      "Python 3.12 / FastAPI notes",
      "Bun fix index.ts exports",
      "claude ui/ux polish",
      "node -- esm migration",
      "python 3.12 / fastapi notes",
      "bun fix index.ts exports",
    ]) {
      expect([prose, isRawCommandTitle(prose)]).toEqual([prose, false]);
    }

    // AI conversation titles (`chat.title`) are NEVER stripped by isRawCommandTitle — only terminal OSC titles!
    const chatTitleSession = {
      ...t4zSession!,
      terminal: { ...t4zTerm, title: "claude --resume abc", labels: { where: "work / Tab 1" } },
      chat: { sessionId: "s1", harness: "claude" as const, folder: "/scratch", startedAt: 1, title: "claude --resume bug", todo: null },
    };
    expect(sessionDisplayName(chatTitleSession)).toBe("claude --resume bug");
    expect(resolveSessionName(chatTitleSession)).toEqual({ name: "claude --resume bug", where: "work / Tab 1" });

    // Generic tab + raw CLI title falls back cleanly to chat.title (or null/folder when chat has no title).
    const genericTabSession = {
      ...t4zSession!,
      terminal: { ...t4zTerm, labels: { where: "work / Tab 1" } },
      chat: { sessionId: "s1", harness: "agy" as const, folder: "/scratch", startedAt: 1, title: "Polish sidepanel", todo: null },
    };
    expect(sessionDisplayName(genericTabSession)).toBe("Polish sidepanel");
    expect(resolveSessionName(genericTabSession)).toEqual({ name: "Polish sidepanel", where: "work / Tab 1" });

    // Plain shell strips raw command OSC titles too.
    const devShell = terminal({
      id: "t9",
      cwd: "/scratch",
      title: "bun run dev",
      labels: { where: "work / Dev Server" },
      foreground: { name: "bun", argv: ["bun", "run", "dev"] },
    });
    expect(resolvePlainShellName(devShell)).toEqual({ name: "Dev Server", where: "work / Dev Server" });
  });

  test("adoptDraftSession reattaches same-terminal detached open draft (preserving tasks & zero extra drafts), and mints fresh draft on folder change / promoted / closed / exited / claimed", async () => {
    const dirA = tmpDir();
    const dirB = tmpDir();
    const projDir = tmpDir();
    registerProject("app", projDir);

    let liveCwd = dirA;
    const makeTerm = (id: string, cwd: string): TerminalFacts =>
      claudeTerminal({
        id,
        cwd,
        title: "agy -r 1a2b3c4d-0000-4000-8000-000000000001",
        labels: { where: "work / UX Triage" },
        foreground: { name: "claude", argv: ["claude"] },
      });

    const hcTerms = () => [makeTerm("t4z", liveCwd), makeTerm("t8", dirA)];
    const hc: Terminal = {
      ...spyTerminal("hc").terminal,
      get: async (ref) => hcTerms().find((x) => addr(x.ref) === addr(ref)) ?? null,
      list: async () => hcTerms(),
    };
    const web = webContext({
      backends: { hc, tmux: spyTerminal("tmux").terminal },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: false,
      regions: regionsNow,
    });
    try {
      // 1. Harness ON -> titles backing draft cleanly ("UX Triage", stripping raw CLI OSC title), add 2 tasks.
      const first = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(first.ticket.draft).toBe(true);
      expect(first.ticket.title).toBe("UX Triage");
      const t1 = createTask({ ticketSlug: first.ticket.slug, title: "Task one", source: "human" });
      const t2 = createTask({ ticketSlug: first.ticket.slug, title: "Task two", source: "human" });
      const draftCountAfterFirst = listTickets({ includeDrafts: true }).length;

      // 2. Harness OFF (detach) -> Harness ON again on same terminal + same folder -> reattaches SAME draft!
      await web.chrome.detachSession(`run:${first.runId}`);
      expect(getRun(first.runId)!.end_reason).toBe("detached");

      const second = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(second.ticket.slug).toBe(first.ticket.slug);
      expect(second.runId).not.toBe(first.runId);
      expect(listTickets({ includeDrafts: true }).length).toBe(draftCountAfterFirst);
      expect(listTasks({ ticketSlug: second.ticket.slug }).map((t) => t.id)).toEqual([t1.id, t2.id]);

      // 3. Terminal `cd`'d to a different folder after detach -> mints a fresh draft!
      await web.chrome.detachSession(`run:${second.runId}`);
      liveCwd = dirB;
      const moved = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(moved.ticket.slug).not.toBe(first.ticket.slug);
      expect(moved.ticket.draft).toBe(true);

      // 4. Detached draft was promoted (draft === false) -> does NOT hijack it; mints a fresh draft!
      await web.chrome.detachSession(`run:${moved.runId}`);
      await web.chrome.promoteDraftTicket({ slug: moved.ticket.slug, project: "app" });
      expect(getTicketBySlug(moved.ticket.slug)!.draft).toBe(false);
      const afterPromote = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(afterPromote.ticket.slug).not.toBe(moved.ticket.slug);
      expect(afterPromote.ticket.draft).toBe(true);

      // 5. Detached draft was closed (`done`) -> does NOT hijack it; mints a fresh draft!
      await web.chrome.detachSession(`run:${afterPromote.runId}`);
      updateTicket(afterPromote.ticket.slug, { status: "done" });
      const afterClosed = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(afterClosed.ticket.slug).not.toBe(afterPromote.ticket.slug);
      expect(afterClosed.ticket.draft).toBe(true);

      // 6. Previous run ended with `"exited"` (not `"detached"`) -> mints a fresh draft!
      endRun(afterClosed.runId, "exited");
      const afterExited = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(afterExited.ticket.slug).not.toBe(afterClosed.ticket.slug);
      expect(afterExited.ticket.draft).toBe(true);

      // 7. Previous detached draft is held by another live run -> mints a fresh draft!
      await web.chrome.detachSession(`run:${afterExited.runId}`);
      const otherRun = createRun({
        ticket_id: getTicketBySlug(afterExited.ticket.slug)!.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: dirA,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t8",
        trust: "ask",
        started_by: "you",
      });
      const afterClaimed = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(afterClaimed.ticket.slug).not.toBe(afterExited.ticket.slug);
      expect(afterClaimed.ticket.draft).toBe(true);
      endRun(otherRun.id, "stopped");
      await web.chrome.detachSession(`run:${afterClaimed.runId}`);

      // 8. agent.adopt allows reattaching onto an existing open DRAFT_PROJECT draft even when terminal cwd is inside a registered project!
      liveCwd = projDir;
      const unassignedDraft = createTicket({ project: DRAFT_PROJECT, title: "Scratch before project add", draft: true });
      const priorRun = createRun({
        ticket_id: unassignedDraft.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: projDir,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t4z",
        trust: "ask",
        started_by: "you",
      });
      endRun(priorRun.id, "detached");
      const reattachedInProj = await web.chrome.adoptDraftSession({ sessionKey: "hc:t4z" });
      expect(reattachedInProj.ticket.slug).toBe(unassignedDraft.slug);
    } finally {
      web.stop();
    }
  });

  test("adoptAsDraft refuses reattach on reused terminal IDs (newer startedAt, pre-boot ended_at, newer local tmux pane/server)", async () => {
    const dirA = tmpDir();
    const now = Date.now();
    let hcStart = now - 60_000;
    let remoteStart = now - 60_000;
    let tmuxLocalStart: number | null = now - 60_000;

    const hcTerms = (): TerminalFacts[] => [
      claudeTerminal({ id: "t1", cwd: dirA, startedAt: hcStart, foreground: { name: "claude", argv: ["claude"] } }),
      claudeTerminal({ id: "t2", cwd: dirA, startedAt: null, foreground: { name: "claude", argv: ["claude"] } }),
      claudeTerminal({ id: "t1", machine: "box", cwd: dirA, startedAt: remoteStart, foreground: { name: "claude", argv: ["claude"] } }),
    ];
    const tmuxTerms = (): TerminalFacts[] => [
      claudeTerminal({ id: "%1", cwd: dirA, startedAt: null, pid: null, foreground: { name: "claude", argv: ["claude"] } }),
    ];

    const hc: Terminal = {
      ...spyTerminal("hc").terminal,
      get: async (ref) => hcTerms().find((x) => addr(x.ref) === addr(ref)) ?? null,
      list: async () => hcTerms(),
    };
    const tmux: Terminal = {
      ...spyTerminal("tmux").terminal,
      get: async (ref) => tmuxTerms().find((x) => addr(x.ref) === addr(ref)) ?? null,
      list: async () => tmuxTerms(),
    };
    const bridge = new ChromeBridge({
      backends: { hc, tmux },
      transcripts: () => null,
      feed: followEvents(hc),
      now: () => now,
      localTerminalStartedAt: (backend) => (backend === "tmux" ? tmuxLocalStart : null),
    });
    try {
      // (a) Home Herdr terminal ID `t1` reused after daemon restart (startedAt > ended_at) -> does NOT hijack old draft!
      const oldHome = createTicket({ project: DRAFT_PROJECT, title: "Old t1 draft", draft: true });
      const oldHomeRun = createRun({
        ticket_id: oldHome.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: dirA,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t1",
        trust: "ask",
        started_by: "you",
        started_at: now - 5_000,
      });
      endRun(oldHomeRun.id, "detached", now - 2_000);
      hcStart = now - 1_000; // New `t1` created AFTER detach!
      const freshHome = await bridge.adoptDraftSession({ sessionKey: "hc:t1" });
      expect(freshHome.ticket.slug).not.toBe(oldHome.slug);
      expect(freshHome.ticket.draft).toBe(true);
      await bridge.detachSession(`run:${freshHome.runId}`);

      // (a2) Remote Herdr terminal ID `box/t1` reused (startedAt > ended_at) -> does NOT hijack old draft!
      const oldRemote = createTicket({ project: DRAFT_PROJECT, title: "Old remote t1 draft", draft: true });
      const oldRemoteRun = createRun({
        ticket_id: oldRemote.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: dirA,
        harness: "claude",
        machine: "box",
        terminal_backend: "hc",
        terminal_id: "t1",
        trust: "ask",
        started_by: "you",
        started_at: now - 5_000,
      });
      endRun(oldRemoteRun.id, "detached", now - 2_000);
      remoteStart = now - 500;
      const freshRemote = await bridge.adoptDraftSession({ sessionKey: "hc:box/t1" });
      expect(freshRemote.ticket.slug).not.toBe(oldRemote.slug);
      expect(freshRemote.ticket.draft).toBe(true);

      // (b) Local terminal `t2` with pre-boot `ended_at` (even when startedAt is null) -> does NOT hijack old draft!
      const preBootTs = now - Math.floor(uptime() * 1000) - 60_000;
      const preBootDraft = createTicket({ project: DRAFT_PROJECT, title: "Pre-boot draft", draft: true });
      const preBootRun = createRun({
        ticket_id: preBootDraft.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: dirA,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t2",
        trust: "ask",
        started_by: "you",
        started_at: preBootTs - 5_000,
      });
      endRun(preBootRun.id, "detached", preBootTs);
      const afterReboot = await bridge.adoptDraftSession({ sessionKey: "hc:t2" });
      expect(afterReboot.ticket.slug).not.toBe(preBootDraft.slug);
      expect(afterReboot.ticket.draft).toBe(true);

      // (c) Local tmux pane (`startedAt: null`): newer pane/server start time refuses reattach; older start time allows reattach!
      const tmuxDraft = createTicket({ project: DRAFT_PROJECT, title: "Old tmux draft", draft: true });
      const tmuxDetachedRun = createRun({
        ticket_id: tmuxDraft.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: dirA,
        harness: "claude",
        terminal_backend: "tmux",
        terminal_id: "%1",
        trust: "ask",
        started_by: "you",
        started_at: now - 5_000,
      });
      endRun(tmuxDetachedRun.id, "detached", now - 2_000);
      tmuxLocalStart = now - 500; // pane/server restarted AFTER detach!
      const freshTmux = await bridge.adoptDraftSession({ sessionKey: "tmux:%1" });
      expect(freshTmux.ticket.slug).not.toBe(tmuxDraft.slug);
      await bridge.detachSession(`run:${freshTmux.runId}`);

      // Same live pane (started BEFORE detach) reattaches cleanly!
      tmuxLocalStart = now - 10_000;
      const reattachedTmux = await bridge.adoptDraftSession({ sessionKey: "tmux:%1" });
      expect(reattachedTmux.ticket.slug).toBe(freshTmux.ticket.slug);
    } finally {
      bridge.stop();
    }
  });

  test("adoptAsDraft honors mapped project before reattach, falls back on PROJECT_MISMATCH, and verbs.ts forbids DRAFT_PROJECT drafts inside workspaces", async () => {
    const dirA = tmpDir();
    const repoDir = tmpDir();
    const wsDir = tmpDir();
    registerProject("app", repoDir);

    let liveCwd = dirA;
    let labels: Record<string, string> = {};
    const makeTerm = (): TerminalFacts =>
      claudeTerminal({
        id: "t5",
        cwd: liveCwd,
        labels: { ...labels },
        foreground: { name: "claude", argv: ["claude"] },
      });
    const hc: Terminal = {
      ...spyTerminal("hc").terminal,
      get: async (ref) => (ref.id === "t5" && ref.machine === null ? makeTerm() : null),
      list: async () => [makeTerm()],
    };
    const backends: TerminalBackends = { hc, tmux: spyTerminal("tmux").terminal };
    const web = webContext({
      backends,
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: false,
      regions: regionsNow,
    });
    try {
      // (a) Detached unassigned draft in dirA, then terminal is mapped to project "app" -> must NOT reattach "chat" draft; mints fresh draft in "app"!
      const chatDraft = await web.chrome.adoptDraftSession({ sessionKey: "hc:t5" });
      expect(chatDraft.ticket.project).toBe(DRAFT_PROJECT);
      await web.chrome.detachSession(`run:${chatDraft.runId}`);

      labels = { [PROJECT_LABEL]: "app" };
      const mappedAdopted = await web.chrome.adoptDraftSession({ sessionKey: "hc:t5" });
      expect(mappedAdopted.ticket.slug).not.toBe(chatDraft.ticket.slug);
      expect(mappedAdopted.ticket.project).toBe("app");
      expect(mappedAdopted.ticket.draft).toBe(true);
      await web.chrome.detachSession(`run:${mappedAdopted.runId}`);

      // (c) Direct verb check: adopting a terminal inside a registered workspace onto an open DRAFT_PROJECT draft is REFUSED with PROJECT_MISMATCH!
      labels = {};
      liveCwd = wsDir;
      const wsTicket = createTicket({ project: "app", title: "App workspace" });
      registerWorkspace("app", repoDir, { dir: wsDir, branch: "feat-ws", index: 1, created_at: "2026-11-01", ticket_id: wsTicket.id });

      const strayDraft = createTicket({ project: DRAFT_PROJECT, title: "Stray chat draft", draft: true });
      const err = await callV("agent.adopt", { terminal: "t5", ticket: strayDraft.slug }, asCtx(backends)).catch((e) => e);
      expect(err).toBeInstanceOf(CuddyError);
      expect(err.code).toBe("PROJECT_MISMATCH");

      // (b) When adoptAsDraft tries to reattach a detached DRAFT_PROJECT draft whose folder is now a registered workspace,
      //     it catches PROJECT_MISMATCH and falls back cleanly to minting a fresh draft in "app" instead of failing!
      const priorWsDraftRun = createRun({
        ticket_id: strayDraft.id,
        workspace_uid: null,
        project: DRAFT_PROJECT,
        folder: wsDir,
        harness: "claude",
        terminal_backend: "hc",
        terminal_id: "t5",
        trust: "ask",
        started_by: "you",
      });
      endRun(priorWsDraftRun.id, "detached");

      const recovered = await web.chrome.adoptDraftSession({ sessionKey: "hc:t5" });
      expect(recovered.ticket.slug).not.toBe(strayDraft.slug);
      expect(recovered.ticket.project).toBe("app");
      expect(recovered.ticket.draft).toBe(true);
    } finally {
      web.stop();
    }
  });

  test("fresh draft adoption scopes task & pending-annotation migration by ticket_slug (never stealing prior detached draft's items)", async () => {
    const dirA = tmpDir();
    const dirB = tmpDir();
    let liveCwd = dirA;
    const makeTerm = (): TerminalFacts =>
      claudeTerminal({
        id: "t7",
        cwd: liveCwd,
        foreground: { name: "claude", argv: ["claude"] },
      });
    const hc: Terminal = {
      ...spyTerminal("hc").terminal,
      get: async (ref) => (ref.id === "t7" && ref.machine === null ? makeTerm() : null),
      list: async () => [makeTerm()],
    };
    const web = webContext({
      backends: { hc, tmux: spyTerminal("tmux").terminal },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: false,
      regions: regionsNow,
    });
    try {
      // Adopt chat-1 in dirA, create a task and a pending annotation on chat-1, then detach (migrating both to hc:t7).
      const first = await web.chrome.adoptDraftSession({ sessionKey: "hc:t7" });
      const firstRunKey = `run:${first.runId}`;
      const task1 = createTask({ ticketSlug: first.ticket.slug, title: "Belongs to chat-1", source: "human", sessionId: firstRunKey });
      const [ann1] = createAnnotations([
        {
          ticketSlug: first.ticket.slug,
          sessionId: firstRunKey,
          pageUrl: "http://127.0.0.1:3000/",
          pageTitle: "App",
          kind: "note",
          comment: "Pending pin for chat-1",
        },
      ]);
      await web.chrome.detachSession(firstRunKey);
      expect(getTask(task1.id)?.sessionId).toBe("hc:t7");
      expect(getAnnotation(ann1!.id)?.sessionId).toBe("hc:t7");

      // Also seed an unticketed pending annotation on hc:t7 (ticket_slug IS NULL).
      const [unticketedAnn] = createAnnotations([
        {
          ticketSlug: null,
          sessionId: "hc:t7",
          pageUrl: "http://127.0.0.1:3000/",
          pageTitle: "App",
          kind: "note",
          comment: "Unticketed pin on hc:t7",
        },
      ]);

      // Terminal moved to dirB -> adopting mints fresh draft chat-2!
      liveCwd = dirB;
      const second = await web.chrome.adoptDraftSession({ sessionKey: "hc:t7" });
      expect(second.ticket.slug).not.toBe(first.ticket.slug);
      const secondRunKey = `run:${second.runId}`;

      // chat-1's task and pending annotation MUST NOT be stolen by chat-2!
      expect(getTask(task1.id)?.sessionId).toBe("hc:t7");
      expect(getTask(task1.id)?.ticketSlug).toBe(first.ticket.slug);
      expect(getAnnotation(ann1!.id)?.sessionId).toBe("hc:t7");
      expect(getAnnotation(ann1!.id)?.ticketSlug).toBe(first.ticket.slug);

      // Unticketed pending annotation on hc:t7 IS cleanly migrated to chat-2!
      expect(getAnnotation(unticketedAnn!.id)?.sessionId).toBe(secondRunKey);
      expect(getAnnotation(unticketedAnn!.id)?.ticketSlug).toBe(second.ticket.slug);
    } finally {
      web.stop();
    }
  });
});
