/**
 * Proposal-mode orchestration: the hub's half and ORCHESTRATOR.md.
 *
 * Covers:
 * - Pure `filed-by.ts` and `lineage.ts` helpers (`you`, `agent`, `agent:<runId>`, `orchestrator:<project>`, live vs gone).
 * - `CUDDY_ORCHESTRATOR_PROJECT` propagation in `startOrchestrator`, `CALLER_ENV_VARS`, and unsetting in `launchEnv` / `runlessLaunch`.
 * - Orchestrator proposal filing via MCP `ticket_file` and CLI `cuddy ticket file` (from repo root, subdirs, or outside cwd), open-inbox cap, unregistered fail-closed, and agent CLI gating (`AGENT_NOT_ALLOWED`).
 * - One-click `ticket.start` Chrome WS RPC (human-only `agent.start` verb, workspace creation, WIP cap, closed/blocked/missing/unavailable refusals, revoked-credential refusal, opt-in `tabId` binding).
 * - Lineage propagation across `tickets.list`, `ticket.get`, `sessions.updated`, `welcome`, and `seaSnapshot()` — live orchestrator -> `orchestratorGone: false`, stopped orchestrator -> `orchestratorGone: true`, run-filed -> parent ticket slug, and `agentInboxCount`.
 * - `ORCHESTRATOR.md` Proposal-Mode template invariants.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { startServer } from "../src/commands/ui";
import { callerOf } from "../src/cli/verbs";
import { HARNESS } from "../src/core/agents/harness";
import { codexOverrides } from "../src/core/agents/harness/codex";
import {
  CALLER_ENV_VARS,
  LAUNCH_ID_VAR,
  launchEnv,
  ORCHESTRATOR_PROJECT_VAR,
  PARENT_SESSION_VARS,
} from "../src/core/agents/harness/shared";
import { runlessLaunch } from "../src/core/agents/runless";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { ORCHESTRATOR_ROLE, PROJECT_LABEL, ROLE_LABEL, RUN_LABEL, type Terminal, type TerminalFacts, type TerminalRef } from "../src/core/agents/terminal";
import { chartRows } from "../src/core/chart";
import { ChromeBridge } from "../src/core/chrome-bridge";
import { ensureChromeToken, rotateChromeToken } from "../src/core/chrome-token";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import {
  filedByAgent,
  filedByOrchestrator,
  filingOrchestratorProject,
  filingRun,
  isFiledByAgent,
  isFiledByOrchestrator,
} from "../src/core/filed-by";
import { primaryCheckout } from "../src/core/layout";
import { appendEvent, eventsOfTicket } from "../src/core/ledger/events";
import { createRun, endRun, liveRunOfTicket } from "../src/core/ledger/runs";
import {
  liveOrchestratorProjectsOf,
  resolveTicketLineage,
  sessionLineageFields,
  ticketLineageFields,
} from "../src/core/lineage";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { deck } from "../src/core/needs";
import {
  ORCHESTRATOR_MODEL,
  ORCHESTRATOR_TEMPLATE,
  orchestratorArgv,
  startOrchestrator,
  stopOrchestrator,
} from "../src/core/orchestrator";
import { editProject } from "../src/core/project-edit";
import { listProjects, registerProject, registerWorkspace } from "../src/core/registry";
import { buildSeaSnapshot } from "../src/core/sea-snapshot";
import { agentHere, callerEnvOf, fileTicket, MAX_FILINGS_PER_RUN } from "../src/core/ticket-filing";
import { addTicketImage, ticketImagesDir, workspaceImagesDir } from "../src/core/ticket-images";
import { createTicket, getTicketBySlug, updateTicket } from "../src/core/tickets";
import { resetUserConfigPath, saveUserConfig, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir, getWorkspaceByTicketId } from "../src/core/workspaces";
import { serverFor, ticketTools } from "../src/mcp/tools";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { ExtSocket } from "./chrome-socket";
import { claudeTerminal, facts, listed, minutesAgo, run as runFact, terminal, ticket as ticketFact } from "./deck-fixtures";
import { makeRepoFixture, setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, STANDIN_BIN, type Standins } from "./standins";
import { git, setupWorld, teardownWorld } from "./workspace-fixtures";

// ── 1. Pure helpers: filed-by.ts + lineage.ts ───────────────────────────────

describe("filed-by and lineage pure helpers", () => {
  test("filedByOrchestrator, isFiledByOrchestrator, filingOrchestratorProject, and isFiledByAgent", () => {
    expect(filedByOrchestrator("payroll-api")).toBe("orchestrator:payroll-api");
    expect(isFiledByOrchestrator("orchestrator:payroll-api")).toBe(true);
    expect(isFiledByOrchestrator("orchestrator:")).toBe(false);
    expect(isFiledByOrchestrator("agent:7")).toBe(false);
    expect(isFiledByOrchestrator("you")).toBe(false);

    expect(filingOrchestratorProject("orchestrator:payroll-api")).toBe("payroll-api");
    expect(filingOrchestratorProject("orchestrator:")).toBeNull();
    expect(filingOrchestratorProject("agent:7")).toBeNull();
    expect(filingOrchestratorProject("you")).toBeNull();

    // Tidy, Chart, Needs, and Insights read isFiledByAgent — orchestrator proposals count as agent-filed.
    expect(isFiledByAgent("orchestrator:payroll-api")).toBe(true);
    expect(isFiledByAgent("agent:7")).toBe(true);
    expect(isFiledByAgent("agent")).toBe(true);
    expect(isFiledByAgent("you")).toBe(false);
    expect(filingRun("orchestrator:payroll-api")).toBeNull();
  });

  test("resolveTicketLineage handles you, agent, agent:<runId> (with and without parent ticket), and orchestrator:<project> (live vs gone)", () => {
    const lookup = (runId: number) => (runId === 7 ? { ticketSlug: "payroll-api-12", ticketTitle: "Parent ticket" } : null);
    const live = new Set(["payroll-api"]);

    expect(resolveTicketLineage("you", lookup, live)).toEqual({
      filedByKind: "you",
      filedByLabel: null,
      filedByProject: null,
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    });

    expect(resolveTicketLineage("agent", lookup, live)).toEqual({
      filedByKind: "agent",
      filedByLabel: "agent",
      filedByProject: null,
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    });

    expect(resolveTicketLineage("agent:7", lookup, live)).toEqual({
      filedByKind: "agent",
      filedByLabel: "payroll-api-12",
      filedByProject: null,
      filedByTicketSlug: "payroll-api-12",
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    });

    expect(resolveTicketLineage("agent:99", lookup, live)).toEqual({
      filedByKind: "agent",
      filedByLabel: "run 99",
      filedByProject: null,
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    });

    const liveOrch = resolveTicketLineage("orchestrator:payroll-api", lookup, live);
    expect(liveOrch).toEqual({
      filedByKind: "orchestrator",
      filedByLabel: "payroll-api Orchestrator",
      filedByProject: "payroll-api",
      filedByTicketSlug: null,
      filedByOrchestratorLive: true,
      orchestratorGone: false,
    });

    const goneOrch = resolveTicketLineage("orchestrator:other", lookup, live);
    expect(goneOrch).toEqual({
      filedByKind: "orchestrator",
      filedByLabel: "other Orchestrator",
      filedByProject: "other",
      filedByTicketSlug: null,
      filedByOrchestratorLive: false,
      orchestratorGone: true,
    });

    // Unknown orchestrator liveness (`null`, e.g. before first poll or `hc` unreachable) never false-positives `orchestratorGone`.
    const unknownOrch = resolveTicketLineage("orchestrator:other", lookup, null);
    expect(unknownOrch).toEqual({
      filedByKind: "orchestrator",
      filedByLabel: "other Orchestrator",
      filedByProject: "other",
      filedByTicketSlug: null,
      filedByOrchestratorLive: null,
      orchestratorGone: false,
    });

    // Wire projections stay compact for human tickets and carry full lineage for agent/orchestrator tickets.
    expect(ticketLineageFields(resolveTicketLineage("you", lookup, live), null)).toEqual({});
    expect(ticketLineageFields(liveOrch, "Needs isolated worktree")).toEqual({
      filedBy: "agent",
      filedByKind: "orchestrator",
      filedByLabel: "payroll-api Orchestrator",
      filedByProject: "payroll-api",
      filedByTicketSlug: null,
      filedByOrchestratorLive: true,
      orchestratorGone: false,
      filedReason: "Needs isolated worktree",
    });
    expect(sessionLineageFields(resolveTicketLineage("you", lookup, live))).toEqual({});
    expect(sessionLineageFields(goneOrch)).toEqual({
      lineageKind: "orchestrator",
      lineageLabel: "other Orchestrator",
      lineageProject: "other",
      lineageTicketSlug: null,
      orchestratorGone: true,
    });
    expect(
      liveOrchestratorProjectsOf([
        { role: "orchestrator", project: "payroll-api", reachable: true },
        { role: "orchestrator", project: "offline", reachable: false },
        { role: null, project: "app", reachable: true },
      ]),
    ).toEqual(new Set(["payroll-api"]));
  });

  test("Tidy and Chart treat orchestrator-filed tickets as agent-filed automatically", () => {
    const f = facts({
      projects: [{ name: "payroll-api", repo: "/repos/payroll-api" }],
      tickets: [
        ticketFact({ id: 1, project: "payroll-api", status: "inbox", title: "Human ticket", filed_by: "you" }),
        ticketFact({
          id: 2,
          project: "payroll-api",
          status: "inbox",
          title: "Proposed auth refactor",
          filed_by: "orchestrator:payroll-api",
          filed_reason: "Multi-file auth changes need isolation.",
        }),
      ],
    });
    expect(deck(f).tidy.filter((t) => t.kind === "filed")).toEqual([
      {
        kind: "filed",
        tickets: [{ slug: "acme-2", title: "Proposed auth refactor", run: null, reason: "Multi-file auth changes need isolation." }],
      },
    ]);
    const rows = chartRows(f, [], { prs: [], deps: [] });
    expect(rows.find((r) => r.ticket.slug === "acme-1")?.filedBy).toBeNull();
    expect(rows.find((r) => r.ticket.slug === "acme-2")?.filedBy).toEqual({
      run: null,
      reason: "Multi-file auth changes need isolation.",
    });
  });
});

// ── 2. Environment isolation & orchestrator identity propagation ────────────

describe("CUDDY_ORCHESTRATOR_PROJECT env propagation & workspace unset isolation", () => {
  let savedCuddyHome: string | undefined;
  let home: string;
  let repoDir: string;

  beforeEach(() => {
    savedCuddyHome = process.env.CUDDY_HOME;
    home = tmpDir();
    process.env.CUDDY_HOME = home;
    setDbPath(join(home, ".cuddy", "cuddy.db"));
    setUserConfigPath(join(home, ".cuddy", "config.yaml"));
    repoDir = join(tmpDir(), "payroll-api");
    mkdirSync(repoDir, { recursive: true });
    registerProject("payroll-api", repoDir);
  });

  afterEach(() => {
    resetDbPath();
    resetUserConfigPath();
    if (savedCuddyHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedCuddyHome;
    cleanupTmpDirs();
  });

  test("CALLER_ENV_VARS includes CUDDY_ORCHESTRATOR_PROJECT and Codex forwards it", () => {
    expect(CALLER_ENV_VARS).toContain(ORCHESTRATOR_PROJECT_VAR);
    const overrides = codexOverrides({ root: "/ws/payroll-api/feat", machine: null });
    const mcp = overrides.find((o) => o.startsWith("mcp_servers.cuddy="))!;
    const parsed = (Bun.TOML.parse(`v = ${mcp.slice("mcp_servers.cuddy=".length)}`) as { v: { env_vars?: string[] } }).v;
    expect(parsed.env_vars).toContain(ORCHESTRATOR_PROJECT_VAR);
  });

  test("launchEnv and runlessLaunch always unset CUDDY_ORCHESTRATOR_PROJECT so workspace runs never inherit orchestrator identity", async () => {
    expect(launchEnv({ launchId: "L-1" }).unset).toContain(ORCHESTRATOR_PROJECT_VAR);
    expect(launchEnv({ launchId: null }).unset).toContain(ORCHESTRATOR_PROJECT_VAR);

    for (const h of Object.values(HARNESS)) {
      const wsLaunch = h.sessionArgv({
        workspace: { root: "/ws/payroll-api/feat", machine: null },
        launchId: "L-ws",
        trust: "ask",
        kickoff: true,
      });
      expect(wsLaunch.unset).toContain(ORCHESTRATOR_PROJECT_VAR);
      expect(wsLaunch.env[ORCHESTRATOR_PROJECT_VAR]).toBeUndefined();

      const outsideLaunch = await runlessLaunch(h, null);
      expect(outsideLaunch.launch.unset).toContain(ORCHESTRATOR_PROJECT_VAR);
      expect(outsideLaunch.launch.env[ORCHESTRATOR_PROJECT_VAR]).toBeUndefined();
    }
  });

  test("startOrchestrator passes CUDDY_ORCHESTRATOR_PROJECT=<project> and unsets CUDDY_LAUNCH_ID", async () => {
    const standins = makeStandins({
      hc: {
        run: { agy: { status: { state: "idle", app: "antigravity" } } },
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const backends = { hc, tmux: { ...hc, id: "tmux" as const, attach: undefined } };

    const { argv, env, unset } = orchestratorArgv({ project: "payroll-api", repoPath: repoDir });
    expect(env).toEqual({ [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" });
    // Its own variable is set, never unset; the launch id is unset.
    expect(unset).toEqual([...PARENT_SESSION_VARS, LAUNCH_ID_VAR]);
    expect(unset).not.toContain(ORCHESTRATOR_PROJECT_VAR);
    expect(argv[0]).toBe("agy");
    expect(argv[1]).toBe("--no-server");

    const started = await startOrchestrator({ project: "payroll-api", backends });
    expect(started.created).toBe(true);
    const runCall = standins.calls("hc").find((c) => c.argv[0] === "run")!;
    expect(runCall.argv).toContain(`${ORCHESTRATOR_PROJECT_VAR}=payroll-api`);
    expect(runCall.argv).toContain("--no-server");
    // Verify `-u CUDDY_LAUNCH_ID` appears before `--` and `CUDDY_ORCHESTRATOR_PROJECT=payroll-api` appears after `--`.
    const sepIdx = runCall.argv.indexOf("--", runCall.argv.indexOf("env"));
    expect(sepIdx).toBeGreaterThan(-1);
    const envFlags = runCall.argv.slice(runCall.argv.indexOf("env"), sepIdx);
    const afterSep = runCall.argv.slice(sepIdx + 1);
    expect(envFlags).toContain(LAUNCH_ID_VAR);
    expect(envFlags).not.toContain(ORCHESTRATOR_PROJECT_VAR);
    expect(afterSep).toContain(`${ORCHESTRATOR_PROJECT_VAR}=payroll-api`);
    expect(afterSep).toContain("--no-server");
  });
});

// ── 3. Proposal-Mode filing, open-inbox cap & agent CLI gating ───────────

describe("Orchestrator ticket_file / cuddy ticket file, inbox cap, and what an agent is refused", () => {
  let savedCuddyHome: string | undefined;

  beforeEach(() => {
    savedCuddyHome = process.env.CUDDY_HOME;
    const dir = tmpDir();
    setDbPath(join(dir, "test.db"));
    setUserConfigPath(join(dir, "user-config.yaml"));
  });

  afterEach(() => {
    resetDbPath();
    resetUserConfigPath();
    if (savedCuddyHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedCuddyHome;
    cleanupTmpDirs();
  });

  test("orchestrator resolves project from CUDDY_ORCHESTRATOR_PROJECT across root, subdir, and outside cwd, fails closed when unregistered, and never impersonates a workspace run", async () => {
    registerProject("payroll-api", "/repos/payroll-api");
    registerProject("other", "/repos/other");
    const wsTicket = createTicket({ project: "other", title: "Other work" });
    registerWorkspace("other", "/repos/other", {
      dir: "/ws/other/branch",
      branch: "branch",
      index: 0,
      created_at: new Date().toISOString(),
      ticket_id: wsTicket.id,
    });
    const ws = getWorkspaceByDir("/ws/other/branch")!;
    createRun({
      ticket_id: wsTicket.id,
      workspace_uid: ws.uid,
      project: "other",
      folder: "/ws/other/branch",
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t8",
      launch_id: "L-other",
      trust: "ask",
      started_by: "you",
    });

    const orchEnv = { [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" };
    const caller = callerEnvOf(orchEnv);
    expect(caller.orchestratorProject).toBe("payroll-api");

    // Works from main checkout, nested subdir, unrelated folder, AND even inside another project's workspace without impersonating run #1.
    for (const folder of ["/repos/payroll-api", "/repos/payroll-api/src/nested", "/tmp/somewhere-else", "/ws/other/branch"]) {
      const here = agentHere({ launchId: null, folder, orchestratorProject: "payroll-api" });
      expect(here).toEqual({
        launch: null,
        run: null,
        workspace: null,
        ticket: null,
        project: "payroll-api",
        orchestratorProject: "payroll-api",
      });
    }

    // MCP ticket_file from a completely different cwd still files into payroll-api with orchestrator:payroll-api lineage.
    const tool = ticketTools("/tmp/unrelated-folder", caller).find((t) => t.name === "ticket_file")!;
    const res = await tool.call({
      title: "Migrate billing webhooks",
      description: "Needs dedicated worktree and integration tests.",
      reason: "Too broad for an inline edit in main checkout.",
    });
    expect(res.isError).toBe(false);
    expect(res.result.ticket).toMatchObject({
      project: "payroll-api",
      status: "inbox",
      filed_by: "orchestrator:payroll-api",
    });
    const created = getTicketBySlug((res.result.ticket as { slug: string }).slug)!;
    const [evt] = eventsOfTicket(created.id);
    expect(evt).toMatchObject({
      kind: "ticket.created",
      actor: "agent",
      actor_ref: "orchestrator:payroll-api",
      project: "payroll-api",
      run_id: null,
      workspace_uid: null,
    });
    expect(JSON.parse(evt.data)).toEqual({
      filed_from: null,
      filed_from_orchestrator: "payroll-api",
      reason: "Too broad for an inline edit in main checkout.",
    });

    // MCP instructions switch to proposal-mode orchestrator instructions when CUDDY_ORCHESTRATOR_PROJECT is valid.
    const orchServer = serverFor("/repos/payroll-api", orchEnv);
    expect(orchServer.instructions).toContain("proposal mode");
    expect(orchServer.instructions).toContain("ticket_file");
    expect(orchServer.instructions).not.toContain("ambient mode");

    // Unregistered project fails closed with NO_WORKSPACE_HERE and actionable error even when cwd is inside a registered project!
    const badCaller = callerEnvOf({ [ORCHESTRATOR_PROJECT_VAR]: "ghost-proj" });
    expect(agentHere({ launchId: null, folder: "/repos/payroll-api", orchestratorProject: "ghost-proj" })).toEqual({
      launch: null,
      run: null,
      workspace: null,
      ticket: null,
      project: null,
      unregisteredOrchestratorProject: "ghost-proj",
    });
    const badRes = await ticketTools("/repos/payroll-api", badCaller)
      .find((t) => t.name === "ticket_file")!
      .call({ title: "Spoof", description: "Should fail closed", reason: "Testing fail-closed" });
    expect(badRes).toMatchObject({
      isError: true,
      result: {
        ok: false,
        error: {
          code: "NO_WORKSPACE_HERE",
          message: expect.stringContaining('unregistered project "ghost-proj"'),
          hint: expect.stringContaining("restart the orchestrator"),
        },
      },
    });
    // Direct fileTicket call with unregistered orchestratorProject also fails closed with actionable hint.
    expect(() =>
      fileTicket(
        { launch: null, run: null, workspace: null, ticket: null, project: "ghost-proj", orchestratorProject: "ghost-proj" },
        { title: "Direct", description: "", reason: "Check" },
        { asAgent: true },
      ),
    ).toThrow(/unregistered project "ghost-proj"/);
  });

  test("orchestrator open-inbox cap refuses at MAX_FILINGS_PER_RUN and frees capacity when tickets leave inbox", async () => {
    registerProject("payroll-api", "/repos/payroll-api");
    const caller = callerEnvOf({ [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" });
    const tool = ticketTools("/repos/payroll-api", caller).find((t) => t.name === "ticket_file")!;

    const slugs: string[] = [];
    for (let i = 0; i < MAX_FILINGS_PER_RUN; i++) {
      const r = await tool.call({ title: `Proposal ${i}`, description: "Details", reason: `Reason ${i}` });
      expect(r.isError).toBe(false);
      slugs.push((r.result.ticket as { slug: string }).slug);
    }

    const over = await tool.call({ title: "One too many", description: "", reason: "Overflow" });
    expect(over).toMatchObject({ isError: true, result: { ok: false, error: { code: "FILING_CAP_REACHED" } } });

    // Once the human moves one proposal out of inbox (e.g. starts or archives it), the orchestrator can propose again.
    updateTicket(slugs[0]!, { status: "in_progress" });
    const next = await tool.call({ title: "Fresh proposal", description: "", reason: "Slot opened" });
    expect(next.isError).toBe(false);
    expect(next.result.ticket).toMatchObject({ project: "payroll-api", status: "inbox", filed_by: "orchestrator:payroll-api" });
  });

  test("agent CLI gating: orchestrator is actor='agent', can run `cuddy ticket file`, and is refused ticket.status, agent.start, run.detach, ticket.new", () => {
    const e = setupE2E();
    setDbPath(join(e.home, ".cuddy", "cuddy.db"));
    registerProject("payroll-api", "/repos/payroll-api");
    const t = createTicket({ project: "payroll-api", title: "Existing ticket" });

    // callerOf classifies both registered and unregistered CUDDY_ORCHESTRATOR_PROJECT as actor: "agent".
    expect(callerOf({ [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" })).toEqual({
      actor: "agent",
      actorRef: "orchestrator:payroll-api",
      launchId: null,
      orchestratorProject: "payroll-api",
    });
    expect(callerOf({ [ORCHESTRATOR_PROJECT_VAR]: "unregistered" })).toEqual({
      actor: "agent",
      actorRef: "orchestrator:unregistered",
      launchId: null,
      orchestratorProject: "unregistered",
    });

    const orchEnv = { CUDDY_HOME: e.home, [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" };

    // Allowed: `cuddy ticket file` works even from `/` (outside repoPath)!
    const filed = e.run(
      ["ticket", "file", "CLI proposed ticket", "--reason", "Needs worktree", "--description", "Full details", "--json"],
      { env: orchEnv, cwd: "/" },
    );
    expect(filed.status).toBe(0);
    expect(JSON.parse(filed.stdout)).toMatchObject({
      ok: true,
      ticket: { project: "payroll-api", status: "inbox", filed_by: "orchestrator:payroll-api" },
      reason: "Needs worktree",
    });

    // Refused to an agent (both VERBS and mutating v1 CLI commands) for BOTH orchestrator AND workspace agent!
    const wsAgentEnv = { CUDDY_HOME: e.home, [LAUNCH_ID_VAR]: "L-ws-agent" };
    const dummyImg = join(e.home, "dummy.png");
    writeFileSync(dummyImg, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));

    const forbiddenArgvs: string[][] = [
      // Verbs
      ["ticket", "status", t.slug, "done", "--json"],
      ["start", t.slug, "--json"],
      ["run", "detach", "--ticket", t.slug, "--json"],
      ["ticket", "new", "Unauthorized", "--project", "payroll-api", "--json"],
      // Mutating v1 CLI commands outside VERBS
      ["ticket", "rm", t.slug, "-y", "--json"],
      ["ticket", "delete", t.slug, "-y", "--json"],
      ["ticket", "image", "add", t.slug, dummyImg, "--json"],
      ["ticket", "image", "rm", t.slug, "dummy.png", "--json"],
      ["orchestrator", "start", "payroll-api", "--json"],
      ["orchestrator", "stop", "payroll-api", "--json"],
      ["claude", "--json"],
      ["agent", "stop", t.slug, "--json"],
      ["projects", "add", "/repos/payroll-api", "--json"],
      ["projects", "rm", "payroll-api", "--json"],
      ["projects", "unarchive", "payroll-api", "--json"],
      ["chrome", "resolve", "tsk-123456", "--json"],
      ["chrome", "token", "--json"],
      ["chrome", "token", "--rotate", "--json"],
      ["chrome", "token", "--pin", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "--json"],
      ["chrome", "token", "--reset-origin", "--json"],
    ];

    for (const agentEnv of [orchEnv, wsAgentEnv]) {
      for (const argv of forbiddenArgvs) {
        const res = e.run(argv, { env: agentEnv, cwd: "/" });
        expect([argv.join(" "), res.status]).toEqual([argv.join(" "), 1]);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, error: { code: "AGENT_NOT_ALLOWED" } });
      }
      // Without --json, v1 mutating commands still exit non-zero and explain the refusal.
      const plainRm = e.run(["ticket", "rm", t.slug, "-y"], { env: agentEnv, cwd: "/" });
      expect(plainRm.status).toBe(1);
      expect(stripAnsi(plainRm.stderr)).toContain("not an agent's");
    }

    // Legitimate read-only v1 CLI commands remain allowed for both orchestrator & workspace agents.
    for (const agentEnv of [orchEnv, wsAgentEnv]) {
      expect(e.run(["ticket", "list", "--project", "payroll-api"], { env: agentEnv, cwd: "/" }).status).toBe(0);
      expect(e.run(["ticket", "view", t.slug, "--json"], { env: agentEnv, cwd: "/" }).status).toBe(0);
      expect(e.run(["ticket", "image", "list", t.slug, "--json"], { env: agentEnv, cwd: "/" }).status).toBe(0);
      expect(e.run(["projects", "list"], { env: agentEnv, cwd: "/" }).status).toBe(0);
    }

    expect(getTicketBySlug(t.slug)!.status).toBe("inbox");
    expect(Object.hasOwn(listProjects(), "payroll-api")).toBe(true);
  }, 20_000);

  test("project rename migrates tickets.filed_by, events.actor_ref, and events.data.filed_from_orchestrator, and stale orchestrator surfaces actionable error", async () => {
    const e = setupE2E();
    setDbPath(join(e.home, ".cuddy", "cuddy.db"));
    const repo = makeRepoFixture(tmpDir(), "oldproj", { withOrigin: false });
    registerProject("oldproj", repo);

    // File via MCP so `tickets.filed_by`, `events.actor_ref`, and `events.data.filed_from_orchestrator` are all written.
    const oldCaller = callerEnvOf({ [ORCHESTRATOR_PROJECT_VAR]: "oldproj" });
    const filedRes = await ticketTools(repo, oldCaller)
      .find((t) => t.name === "ticket_file")!
      .call({ title: "Proposed", description: "Desc", reason: "Why" });
    expect(filedRes.isError).toBe(false);
    const slug = (filedRes.result.ticket as { slug: string }).slug;
    const ticket = getTicketBySlug(slug)!;

    // Seed a malformed JSON event row to verify rename ignores invalid JSON safely.
    getDb().run(
      "INSERT INTO events (at, kind, actor, actor_ref, project, ticket_id, data) VALUES (?, 'ticket.created', 'agent', 'orchestrator:other', 'oldproj', ?, 'not-valid-json{')",
      [Date.now(), ticket.id],
    );

    await editProject({ name: "oldproj", newName: "newproj" });

    expect(getTicketBySlug(slug)).toMatchObject({ project: "newproj", filed_by: "orchestrator:newproj" });
    const evts = eventsOfTicket(ticket.id);
    const migrated = evts.find((ev) => ev.actor_ref === "orchestrator:newproj");
    expect(migrated).toBeDefined();
    expect(JSON.parse(migrated!.data)).toEqual({
      filed_from: null,
      filed_from_orchestrator: "newproj",
      reason: "Why",
    });
    // Unrelated/malformed event row stays intact.
    expect(evts.find((ev) => ev.data === "not-valid-json{")?.actor_ref).toBe("orchestrator:other");

    // Stale orchestrator still carrying old CUDDY_ORCHESTRATOR_PROJECT=oldproj gets clear actionable error via CLI AND MCP.
    const staleMcp = await ticketTools(repo, oldCaller)
      .find((t) => t.name === "ticket_file")!
      .call({ title: "After rename", description: "", reason: "Check" });
    expect(staleMcp).toMatchObject({
      isError: true,
      result: {
        ok: false,
        error: {
          code: "NO_WORKSPACE_HERE",
          message: expect.stringContaining('unregistered project "oldproj"'),
          hint: expect.stringContaining("restart the orchestrator"),
        },
      },
    });
    const staleCli = e.run(["ticket", "file", "After rename", "--reason", "Check", "--json"], {
      env: { CUDDY_HOME: e.home, [ORCHESTRATOR_PROJECT_VAR]: "oldproj" },
      cwd: repo,
    });
    expect(staleCli.status).toBe(1);
    expect(JSON.parse(staleCli.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "NO_WORKSPACE_HERE",
        message: expect.stringContaining('unregistered project "oldproj"'),
      },
    });
    expect(staleCli.stderr).toContain("restart the orchestrator");
  });

  test("cuddy ticket view formats <project> Orchestrator and isolates orchestrator workspaceAsking() inside a workspace dir", () => {
    const e = setupE2E();
    setDbPath(join(e.home, ".cuddy", "cuddy.db"));
    const repo = join(e.home, "repos", "payroll-api");
    const wsDir = join(e.home, "ws", "payroll-api", "feat");
    mkdirSync(repo, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    registerProject("payroll-api", repo);

    const orchTicket = createTicket({
      project: "payroll-api",
      title: "Orchestrator proposal",
      filed_by: filedByOrchestrator("payroll-api"),
      filed_reason: "Deserves its own worktree",
    });
    registerWorkspace("payroll-api", repo, {
      dir: wsDir,
      branch: "feat",
      index: 0,
      created_at: new Date().toISOString(),
      ticket_id: orchTicket.id,
    });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    addTicketImage(orchTicket, { name: "mock.png", bytes: png });

    const parentRun = createRun({
      ticket_id: orchTicket.id,
      project: "payroll-api",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-1",
      trust: "ask",
      started_by: "you",
    });
    endRun(parentRun.id, "exited");
    const agentTicket = createTicket({
      project: "payroll-api",
      title: "Agent filed follow-up",
      filed_by: filedByAgent(parentRun.id),
      filed_reason: "Found edge case",
    });

    // Human text output shows `by payroll-api Orchestrator` for orchestrator-filed, and `by an agent (run N)` for run-filed.
    const orchView = e.run(["ticket", "view", orchTicket.slug], { env: { CUDDY_HOME: e.home }, cwd: repo });
    expect(orchView.status).toBe(0);
    expect(stripAnsi(orchView.stdout)).toContain("by payroll-api Orchestrator: Deserves its own worktree");
    expect(stripAnsi(orchView.stdout)).not.toContain("by an agent");

    const agentView = e.run(["ticket", "view", agentTicket.slug], { env: { CUDDY_HOME: e.home }, cwd: repo });
    expect(agentView.status).toBe(0);
    expect(stripAnsi(agentView.stdout)).toContain(`by an agent (run ${parentRun.id}): Found edge case`);

    // Workspace isolation: inside wsDir, a regular caller sees the workspace copy, while an orchestrator stays isolated and gets the canonical store copy.
    const wsCopyPath = join(workspaceImagesDir(wsDir), "mock.png");
    const storePath = join(ticketImagesDir(orchTicket.id), "mock.png");

    const normalView = JSON.parse(e.run(["ticket", "view", orchTicket.slug, "--json"], { env: { CUDDY_HOME: e.home }, cwd: wsDir }).stdout);
    expect(normalView.images[0].path).toBe(wsCopyPath);
    const normalImgList = JSON.parse(e.run(["ticket", "image", "list", orchTicket.slug, "--json"], { env: { CUDDY_HOME: e.home }, cwd: wsDir }).stdout);
    expect(normalImgList.images[0].path).toBe(wsCopyPath);

    const orchEnv = { CUDDY_HOME: e.home, [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" };
    const isolatedView = JSON.parse(e.run(["ticket", "view", orchTicket.slug, "--json"], { env: orchEnv, cwd: wsDir }).stdout);
    expect(isolatedView.images[0].path).toBe(storePath);
    const isolatedImgList = JSON.parse(e.run(["ticket", "image", "list", orchTicket.slug, "--json"], { env: orchEnv, cwd: wsDir }).stdout);
    expect(isolatedImgList.images[0].path).toBe(storePath);
  });
});

// ── 4. Chrome WS `ticket.start` RPC + Lineage across tickets, sessions & Sea ─

describe("Chrome WS ticket.start RPC and end-to-end lineage across tickets.list, ticket.get, sessions.updated, and seaSnapshot", () => {
  let savedCuddyHome: string | undefined;
  let savedHome: string | undefined;
  let savedShell: string | undefined;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;
  let repo: string;
  let worldDir: string;

  beforeEach(() => {
    const world = setupWorld();
    worldDir = world.dir;
    savedCuddyHome = process.env.CUDDY_HOME;
    savedHome = process.env.HOME;
    savedShell = process.env.SHELL;
    process.env.CUDDY_HOME = worldDir;
    process.env.HOME = worldDir;
    setLogPath(join(worldDir, "logs"));
    saveUserConfig({ min_free_memory_mb: 0 });
    token = ensureChromeToken();

    // Stand-in `claude` available via login shell (and logged in); `pi` intentionally unavailable for HARNESS_UNAVAILABLE tests.
    mkdirSync(join(worldDir, ".claude"), { recursive: true });
    writeFileSync(join(worldDir, ".claude", ".credentials.json"), "{}");
    const loginBin = join(worldDir, "login-bin");
    mkdirSync(loginBin, { recursive: true });
    symlinkSync(join(STANDIN_BIN, "claude"), join(loginBin, "claude"));
    const shell = join(worldDir, "login-shell");
    writeFileSync(shell, `#!/bin/sh\nPATH=${loginBin}:/usr/bin:/bin; export PATH\n[ "$1" = -lc ] && shift\nexec /bin/sh -c "$1"\n`);
    chmodSync(shell, 0o755);
    process.env.SHELL = shell;

    repo = makeRepoFixture(worldDir, "payroll-api", {
      withOrigin: true,
      yaml: `project:\n  name: payroll-api\n  workspaces_dir: ${join(worldDir, "workspaces", "payroll-api")}\n  base_branch: main\n  max_workspaces: 1\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n    addressable: true\n`,
    });
    writeFileSync(join(repo, ".gitignore"), ".env\n.agents/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore env and agents");
    git(repo, "push", "-q", "origin", "main");
    registerProject("payroll-api", repo);

    standins = makeStandins({
      hc: {
        server: { name: "dev-server", version: "0.1.21", pid: 7777 },
        run: {
          claude: { status: { state: "working", app: "claude-code" } },
          agy: { status: { state: "idle", app: "antigravity" } },
        },
      },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: {
        hc,
        tmux: { ...hc, id: "tmux", label: "tmux", attach: undefined, can: { ...hc.can, attach: false, machines: false, status: false } },
      },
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
    if (savedCuddyHome === undefined) delete process.env.CUDDY_HOME;
    else process.env.CUDDY_HOME = savedCuddyHome;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
    teardownWorld();
  });

  test("ticket.start starts an orchestrator-filed inbox ticket, propagates lineage live -> orchestratorGone when orchestrator stops, and enforces caps & tab binding discipline", async () => {
    // 1. Start payroll-api orchestrator first so it is live.
    const orch = await startOrchestrator({ project: "payroll-api", backends: web.verbs.backends });
    expect(orch.created).toBe(true);

    // 2. Orchestrator proposes a ticket via ticket_file.
    const orchCaller = callerEnvOf({ [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" });
    const filed = await ticketTools(repo, orchCaller)
      .find((t) => t.name === "ticket_file")!
      .call({
        title: "Add export CSV endpoint",
        description: "Multi-file API + tests.",
        reason: "Needs isolated branch and dev loop.",
      });
    expect(filed.isError).toBe(false);
    const slug = (filed.result.ticket as { slug: string }).slug;

    // 3. Also create a parent ticket + run, and have that run file a child ticket to test `agent:<runId>` lineage.
    const parentTicket = createTicket({ project: "payroll-api", title: "Parent import task", status: "in_progress" });
    const parentRun = createRun({
      ticket_id: parentTicket.id,
      project: "payroll-api",
      folder: "/ws/payroll-api/parent",
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t99",
      launch_id: "L-parent",
      trust: "ask",
      started_by: "you",
    });
    endRun(parentRun.id, "exited");
    const runFiled = createTicket({
      project: "payroll-api",
      title: "Fix flaky CSV parser",
      status: "inbox",
      filed_by: filedByAgent(parentRun.id),
      filed_reason: "Failed twice while working parent.",
    });

    const ext = new ExtSocket(server!.port);
    try {
      const welcome = await ext.hello(token);
      // Welcome's tickets and Sea snapshot carry live orchestrator lineage and agentInboxCount = 2.
      expect(welcome.tickets.find((t: { slug: string }) => t.slug === slug)).toMatchObject({
        slug,
        filedBy: "agent",
        filedByKind: "orchestrator",
        filedByLabel: "payroll-api Orchestrator",
        filedByProject: "payroll-api",
        filedByTicketSlug: null,
        filedByOrchestratorLive: true,
        orchestratorGone: false,
        filedReason: "Needs isolated branch and dev loop.",
      });
      expect(welcome.sea.projects.find((p: { slug: string }) => p.slug === "payroll-api")).toMatchObject({
        agentInboxCount: 2,
      });

      // tickets.list and ticket.get carry full lineage while orchestrator is live.
      const listedBefore = await ext.request("tickets.list", { project: "payroll-api" }, "tickets.list.result");
      expect(listedBefore.ok).toBe(true);
      expect(listedBefore.tickets.find((t: { slug: string }) => t.slug === slug)).toMatchObject({
        filedBy: "agent",
        filedByKind: "orchestrator",
        filedByLabel: "payroll-api Orchestrator",
        filedByProject: "payroll-api",
        filedByOrchestratorLive: true,
        orchestratorGone: false,
        filedReason: "Needs isolated branch and dev loop.",
      });
      expect(listedBefore.tickets.find((t: { slug: string }) => t.slug === runFiled.slug)).toMatchObject({
        filedBy: "agent",
        filedByKind: "agent",
        filedByLabel: parentTicket.slug,
        filedByTicketSlug: parentTicket.slug,
        filedByOrchestratorLive: null,
        orchestratorGone: false,
        filedReason: "Failed twice while working parent.",
      });

      const detailBefore = await ext.request("ticket.get", { slug }, "ticket.get.result");
      expect(detailBefore.ok).toBe(true);
      expect(detailBefore.ticket).toMatchObject({
        slug,
        filedBy: "agent",
        filedByKind: "orchestrator",
        filedByLabel: "payroll-api Orchestrator",
        filedByProject: "payroll-api",
        filedByOrchestratorLive: true,
        orchestratorGone: false,
        filedReason: "Needs isolated branch and dev loop.",
      });

      // Sync an existing tab bound to the orchestrator — omitting `tabId` on ticket.start must NOT hijack it!
      ext.ws.send(
        JSON.stringify({
          type: "tabs.sync",
          tabs: [{ tabId: 42, windowId: 1, url: "http://localhost:3000/dashboard", title: "App", active: true, updatedAt: Date.now() }],
        }),
      );
      ext.ws.send(
        JSON.stringify({
          type: "session.bind",
          tabId: 42,
          sessionKey: `hc:${orch.terminal}`,
          url: "http://localhost:3000/dashboard",
          title: "App",
        }),
      );
      await ext.next((m) => m.type === "bindings.updated" && m.bindings.some((b: { tabId: number }) => b.tabId === 42));

      // 4. One-click WS `ticket.start` starts the orchestrator-filed inbox ticket!
      const started = await ext.request("ticket.start", { slug }, "ticket.start.result");
      expect(started).toMatchObject({
        ok: true,
        slug,
        createdWorkspace: true,
        session: {
          key: `run:${started.runId}`,
          ticketSlug: slug,
          project: "payroll-api",
          harness: "claude",
          lineageKind: "orchestrator",
          lineageLabel: "payroll-api Orchestrator",
          lineageProject: "payroll-api",
          lineageTicketSlug: null,
          orchestratorGone: false,
        },
      });
      expect(typeof started.runId).toBe("number");
      expect(typeof started.workspaceDir).toBe("string");
      expect(existsSync(started.workspaceDir)).toBe(true);
      // Ticket moved inbox -> in_progress (human-owned via agent.start -> createWorkspace as actor: "you").
      expect(getTicketBySlug(slug)!.status).toBe("in_progress");
      expect(liveRunOfTicket(getTicketBySlug(slug)!.id)?.id).toBe(started.runId);
      // Verify the launched workspace terminal unset CUDDY_ORCHESTRATOR_PROJECT.
      const claudeRunCall = standins.calls("hc").filter((c) => c.argv[0] === "run").at(-1)!;
      expect(claudeRunCall.argv).toContain(ORCHESTRATOR_PROJECT_VAR);
      const envStart = claudeRunCall.argv.indexOf("env");
      const envSep = claudeRunCall.argv.indexOf("--", envStart);
      expect(claudeRunCall.argv.slice(envStart, envSep)).toContain(ORCHESTRATOR_PROJECT_VAR);
      expect(claudeRunCall.argv.slice(envSep + 1).some((a) => a.startsWith(`${ORCHESTRATOR_PROJECT_VAR}=`))).toBe(false);

      // Tab 42 was NOT hijacked because tabId was not passed.
      expect(web.chrome.listBindings().find((b) => b.tabId === 42)?.sessionKey).toBe(`hc:${orch.terminal}`);

      // Broadcasts arrived with the new session and lineage.
      await ext.next(
        (m) =>
          m.type === "sessions.updated" &&
          m.sessions.some(
            (s: { key: string; lineageKind?: string; orchestratorGone?: boolean }) =>
              s.key === `run:${started.runId}` && s.lineageKind === "orchestrator" && s.orchestratorGone === false,
          ),
      );
      await ext.next((m) => m.type === "threads.updated");

      // seaSnapshot() carries live lineage on the running session and decremented agentInboxCount (2 -> 1).
      const seaLive = await web.chrome.seaSnapshot();
      expect(seaLive.liveNow.find((s) => s.key === `run:${started.runId}`)).toMatchObject({
        ticketSlug: slug,
        lineageKind: "orchestrator",
        lineageLabel: "payroll-api Orchestrator",
        lineageProject: "payroll-api",
        lineageTicketSlug: null,
        orchestratorGone: false,
      });
      expect(seaLive.projects.find((p) => p.slug === "payroll-api")?.agentInboxCount).toBe(1);

      // 5. Stop the orchestrator -> lineage flips to `orchestratorGone: true` EVERYWHERE!
      const stopped = await stopOrchestrator({ project: "payroll-api", backends: web.verbs.backends });
      expect(stopped.stopped).toBe(true);

      const listedAfterStop = await ext.request("tickets.list", { project: "payroll-api" }, "tickets.list.result");
      expect(listedAfterStop.tickets.find((t: { slug: string }) => t.slug === slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByLabel: "payroll-api Orchestrator",
        filedByOrchestratorLive: false,
        orchestratorGone: true,
      });

      const detailAfterStop = await ext.request("ticket.get", { slug }, "ticket.get.result");
      expect(detailAfterStop.ticket).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: false,
        orchestratorGone: true,
      });

      const sessionsAfterStop = await web.chrome.listSessions();
      expect(sessionsAfterStop.find((s) => s.key === `run:${started.runId}`)).toMatchObject({
        lineageKind: "orchestrator",
        lineageLabel: "payroll-api Orchestrator",
        orchestratorGone: true,
      });

      const seaAfterStop = await web.chrome.seaSnapshot();
      expect(seaAfterStop.liveNow.find((s) => s.key === `run:${started.runId}`)).toMatchObject({
        lineageKind: "orchestrator",
        lineageLabel: "payroll-api Orchestrator",
        orchestratorGone: true,
      });

      // 6. Error paths on `ticket.start` return structured `{ ok: false, slug, error, code }` without dropping the socket!
      // 6a. Already running -> RUN_CLAIMED.
      const alreadyRunning = await ext.request("ticket.start", { slug }, "ticket.start.result");
      expect(alreadyRunning).toMatchObject({ ok: false, slug, code: "RUN_CLAIMED" });

      // 6b. WIP cap reached (`max_workspaces: 1` with work in flight on the first workspace) -> WIP_CAP_REACHED.
      const ws = getWorkspaceByTicketId(getTicketBySlug(slug)!.id)!;
      git(primaryCheckout(ws), "commit", "-q", "--allow-empty", "-m", "work in flight");
      const capHit = await ext.request("ticket.start", { slug: runFiled.slug }, "ticket.start.result");
      expect(capHit).toMatchObject({ ok: false, slug: runFiled.slug, code: "WIP_CAP_REACHED" });

      // 6c. Closed & blocked & missing tickets + unavailable harness + malformed request.
      const doneTicket = createTicket({ project: "payroll-api", title: "Already done", status: "done" });
      expect(await ext.request("ticket.start", { slug: doneTicket.slug }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: doneTicket.slug,
        code: "TICKET_CLOSED",
      });
      const blockedTicket = createTicket({ project: "payroll-api", title: "Marked blocked", status: "blocked" });
      expect(await ext.request("ticket.start", { slug: blockedTicket.slug }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: blockedTicket.slug,
        code: "TICKET_BLOCKED",
      });
      expect(await ext.request("ticket.start", { slug: "payroll-api-99999" }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: "payroll-api-99999",
        code: "TICKET_NOT_FOUND",
      });
      expect(await ext.request("ticket.start", { slug: runFiled.slug, harness: "pi" }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: runFiled.slug,
        code: "HARNESS_UNAVAILABLE",
      });
      expect(await ext.request("ticket.start", { slug: "   " }, "ticket.start.result")).toMatchObject({
        ok: false,
        code: "USAGE",
      });
      expect(await ext.request("ticket.start", { slug: runFiled.slug, harness: "not-a-harness" }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: runFiled.slug,
        code: "USAGE",
      });

      // 6d. Draft tickets (both `chat` draft and registered-project draft) -> TICKET_DRAFT; unregistered non-draft -> PROJECT_NOT_FOUND.
      const chatDraft = createTicket({ project: "chat", title: "Adopted chat draft", draft: true });
      expect(await ext.request("ticket.start", { slug: chatDraft.slug }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: chatDraft.slug,
        code: "TICKET_DRAFT",
      });
      const projDraft = createTicket({ project: "payroll-api", title: "Project draft", draft: true });
      expect(await ext.request("ticket.start", { slug: projDraft.slug }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: projDraft.slug,
        code: "TICKET_DRAFT",
      });
      const unregisteredTicket = createTicket({ project: "ghost-project", title: "Unregistered project ticket" });
      expect(await ext.request("ticket.start", { slug: unregisteredTicket.slug }, "ticket.start.result")).toMatchObject({
        ok: false,
        slug: unregisteredTicket.slug,
        code: "PROJECT_NOT_FOUND",
      });

      // Socket is still alive after all errors (ping -> pong).
      ext.ws.send(JSON.stringify({ type: "ping" }));
      await ext.next((m) => m.type === "pong");
    } finally {
      ext.close();
    }
  });

  test("ticket.start binds tabId ONLY when explicitly passed, and refuses revoked credentials cleanly", async () => {
    const t = createTicket({ project: "payroll-api", title: "Explicit tab bind", status: "inbox" });

    const ext = new ExtSocket(server!.port);
    try {
      await ext.hello(token);
      ext.ws.send(
        JSON.stringify({
          type: "tabs.sync",
          tabs: [{ tabId: 77, windowId: 1, url: "http://localhost:3000/app", title: "Local App", active: true, updatedAt: Date.now() }],
        }),
      );
      // Wait for server to ingest tabs.sync before requesting ticket.start with tabId.
      ext.ws.send(JSON.stringify({ type: "ping" }));
      await ext.next((m) => m.type === "pong");

      const res = await ext.request("ticket.start", { slug: t.slug, tabId: 77 }, "ticket.start.result");
      expect(res).toMatchObject({ ok: true, slug: t.slug, createdWorkspace: true });
      expect(web.chrome.listBindings().find((b) => b.tabId === 77)?.sessionKey).toBe(`run:${res.runId}`);

      // Rotate chrome token -> socket is revoked with REVOKED (either via per-frame ticket.start.result or credWatcher error) and closed 1008 without starting another run.
      let closeCode: number | null = null;
      ext.ws.addEventListener("close", (ev) => {
        closeCode = ev.code;
      });
      rotateChromeToken();
      ext.ws.send(JSON.stringify({ type: "ticket.start", requestId: "revoked-req", slug: t.slug }));
      const revoked = await ext.next((m) => m.code === "REVOKED");
      expect(revoked.code).toBe("REVOKED");
      expect(await eventually(() => closeCode === 1008)).toBe(true);
    } finally {
      ext.close();
    }
  });

  test("startProjectOrchestrator triggers threads.updated lineage flip and RPC reads never suppress broadcastSessions threads.updated", async () => {
    const orchTicket = createTicket({
      project: "payroll-api",
      title: "Waiting on orchestrator",
      status: "inbox",
      filed_by: filedByOrchestrator("payroll-api"),
      filed_reason: "Needs isolated branch",
    });

    const ext = new ExtSocket(server!.port);
    try {
      // Initially no orchestrator is running -> welcome reports orchestratorGone: true.
      const welcome = await ext.hello(token);
      expect(welcome.tickets.find((t: { slug: string }) => t.slug === orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: false,
        orchestratorGone: true,
      });

      // Start orchestrator via WS `orchestrator.start` -> pushes `threads.updated` flipping orchestratorGone -> false!
      const msgCountBeforeStart = ext.messages.length;
      const started = await ext.request("orchestrator.start", { project: "payroll-api" }, "orchestrator.start.result");
      expect(started.ok).toBe(true);
      await ext.next(
        (m) =>
          ext.messages.indexOf(m) >= msgCountBeforeStart &&
          m.type === "threads.updated" &&
          m.tickets.some(
            (t: { slug: string; filedByOrchestratorLive?: boolean | null; orchestratorGone?: boolean }) =>
              t.slug === orchTicket.slug && t.filedByOrchestratorLive === true && t.orchestratorGone === false,
          ),
      );

      // Stop orchestrator, then immediately perform a `tickets.list` RPC BEFORE `broadcastSessions()` runs.
      // Because `lastBroadcastOrchProjects` is only updated by `broadcastThreads()`, the RPC must NOT suppress `threads.updated`!
      const msgCountBeforeStop = ext.messages.length;
      await stopOrchestrator({ project: "payroll-api", backends: web.verbs.backends });
      const listed = await ext.request("tickets.list", { project: "payroll-api" }, "tickets.list.result");
      expect(listed.tickets.find((t: { slug: string }) => t.slug === orchTicket.slug)).toMatchObject({
        filedByOrchestratorLive: false,
        orchestratorGone: true,
      });
      await (web.chrome as unknown as { broadcastSessions: () => Promise<void> }).broadcastSessions();
      await ext.next(
        (m) =>
          ext.messages.indexOf(m) >= msgCountBeforeStop &&
          m.type === "threads.updated" &&
          m.tickets.some(
            (t: { slug: string; filedByOrchestratorLive?: boolean | null; orchestratorGone?: boolean }) =>
              t.slug === orchTicket.slug && t.filedByOrchestratorLive === false && t.orchestratorGone === true,
          ),
      );
    } finally {
      ext.close();
    }
  });

  test("orchestratorGone never false-positives before first poll, when hc is unreachable, or for remote orchestrators; listTicketPageLive avoids hc.list when page has no orchestrator tickets (Findings #3 & #8)", async () => {
    const orchTicket = createTicket({
      project: "payroll-api",
      title: "Remote orchestrator proposal",
      status: "inbox",
      filed_by: filedByOrchestrator("payroll-api"),
      filed_reason: "Proposed from remote host",
    });
    const archivedOrchTicket = createTicket({
      project: "payroll-api",
      title: "Archived orchestrator proposal",
      status: "archived",
      filed_by: filedByOrchestrator("payroll-api"),
      filed_reason: "Old",
    });
    const humanTicket = createTicket({
      project: "payroll-api",
      title: "Plain human ticket",
      status: "in_progress",
    });
    // Also create a live run on `orchTicket` so `sessions` and `seaSnapshot` carry session lineage.
    const liveRun = createRun({
      ticket_id: orchTicket.id,
      project: "payroll-api",
      folder: "/ws/payroll-api/remote-orch",
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-remote",
      trust: "ask",
      started_by: "you",
    });

    // 1. Mock hc backend: starts unreachable -> later returns a remote orchestrator on `thinkpad`!
    let hcMode: "unreachable" | "remote-live" = "unreachable";
    let listCalls = 0;
    const remoteOrchTerminal: TerminalFacts = {
      ...terminal({
        id: "t9",
        machine: "thinkpad",
        cwd: "/repos/payroll-api",
        app: "antigravity",
        status: "idle",
        statusAt: minutesAgo(2),
        labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: "payroll-api" },
      }),
    };
    const wsRunTerminal: TerminalFacts = claudeTerminal({
      id: "t1",
      cwd: "/ws/payroll-api/remote-orch",
      status: "working",
      statusAt: minutesAgo(1),
      labels: { [RUN_LABEL]: "L-remote" },
    });

    const mockHc: Terminal = {
      id: "hc",
      label: "Herdr Core",
      can: { status: true, machines: true, events: false, attach: true, manageHosts: false, daemonControl: false },
      run: async () => ({ machine: null, id: "tnew" }),
      get: async (ref) => {
        if (hcMode === "unreachable") throw new Error("hc daemon unreachable");
        const all = [wsRunTerminal, remoteOrchTerminal];
        return all.find((t) => t.ref.machine === ref.machine && t.ref.id === ref.id) ?? null;
      },
      list: async (q) => {
        listCalls++;
        if (hcMode === "unreachable") throw new Error("hc daemon unreachable");
        const all = [wsRunTerminal, remoteOrchTerminal];
        return all.filter((t) => {
          const machineOk = q.machine === undefined || q.machine === "*" || t.ref.machine === q.machine;
          const labelsOk = Object.entries(q.labels ?? {}).every(([k, v]) => t.labels[k] === v);
          return machineOk && labelsOk;
        });
      },
      read: async () => ({ text: "", complete: true }),
      kill: async () => {},
      attachArgv: (ref) => ["hc", "attach", ref.machine ? `${ref.machine}/${ref.id}` : ref.id],
      machines: async () => (hcMode === "unreachable" ? [] : [{ name: "thinkpad", state: "connected" }]),
      send: async () => "sent",
      interrupt: async () => {},
      attach: async () => {
        throw new Error("unused");
      },
    };
    const mockTmux: Terminal = {
      ...mockHc,
      id: "tmux",
      label: "tmux",
      attach: undefined,
      can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },
      list: async () => [],
      get: async () => null,
    };

    const bridge = new ChromeBridge({
      backends: { hc: mockHc, tmux: mockTmux },
      transcripts: () => null,
      feed: () => () => {},
    });

    try {
      // (a) Before first poll: sync summaries and sync page report unknown liveness (`orchestratorGone: false`, `filedByOrchestratorLive: null`).
      expect(bridge.getTicketSummary(orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      });
      expect(bridge.listTicketSummaries().find((t) => t.slug === orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      });
      expect(bridge.listTicketPage({ project: "payroll-api" }).tickets.find((t) => t.slug === orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      });

      // (b) When `hc` is unreachable: tickets.list, ticket.get, listSessions, and seaSnapshot all report `orchestratorGone: false`!
      const listUnreach = await bridge.listTicketPageLive({ project: "payroll-api" });
      expect(listUnreach.tickets.find((t) => t.slug === orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      });
      const detailUnreach = await bridge.getTicketDetail(orchTicket.slug);
      expect(detailUnreach).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: null,
        orchestratorGone: false,
      });
      const sessUnreach = await bridge.listSessions();
      expect(sessUnreach.find((s) => s.key === `run:${liveRun.id}`)).toMatchObject({
        lineageKind: "orchestrator",
        orchestratorGone: false,
      });
      const seaUnreach = await bridge.seaSnapshot();
      expect([...seaUnreach.liveNow, ...seaUnreach.harbor].find((s) => s.key === `run:${liveRun.id}`)).toMatchObject({
        lineageKind: "orchestrator",
        orchestratorGone: false,
      });

      // (c) Remote orchestrator on `thinkpad`: `orchestratorGone: false, filedByOrchestratorLive: true` EVERYWHERE!
      hcMode = "remote-live";
      const listRemote = await bridge.listTicketPageLive({ project: "payroll-api" });
      expect(listRemote.tickets.find((t) => t.slug === orchTicket.slug)).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: true,
        orchestratorGone: false,
      });
      const detailRemote = await bridge.getTicketDetail(orchTicket.slug);
      expect(detailRemote).toMatchObject({
        filedByKind: "orchestrator",
        filedByOrchestratorLive: true,
        orchestratorGone: false,
      });
      const sessRemote = await bridge.listSessions();
      expect(sessRemote.find((s) => s.key === `run:${liveRun.id}`)).toMatchObject({
        lineageKind: "orchestrator",
        orchestratorGone: false,
      });
      const seaRemote = await bridge.seaSnapshot();
      expect(seaRemote.liveNow.find((s) => s.key === `run:${liveRun.id}`)).toMatchObject({
        lineageKind: "orchestrator",
        orchestratorGone: false,
      });

      // (d) `listTicketPageLive` does NOT call `hc.list` when the returned page has zero orchestrator-filed tickets,
      // even though an archived orchestrator-filed ticket (`archivedOrchTicket`) AND an inbox orchestrator-filed ticket (`orchTicket`) exist in DB!
      listCalls = 0;
      const onlyInProgress = await bridge.listTicketPageLive({ project: "payroll-api", statuses: ["in_progress"] });
      expect(onlyInProgress.tickets.map((t) => t.slug)).toEqual([humanTicket.slug]);
      expect(listCalls).toBe(0);

      // Page 1 (`limit: 1`) holds `humanTicket` (in_progress ranks ahead of inbox) -> still zero `hc.list` calls!
      const page1 = await bridge.listTicketPageLive({ project: "payroll-api", limit: 1 });
      expect(page1.tickets.map((t) => t.slug)).toEqual([humanTicket.slug]);
      expect(listCalls).toBe(0);

      // Page 2 (`cursor: "1", limit: 1`) DOES include `orchTicket` -> calls `hc.list` once!
      const page2 = await bridge.listTicketPageLive({ project: "payroll-api", cursor: "1", limit: 1 });
      expect(page2.tickets.map((t) => t.slug)).toEqual([orchTicket.slug]);
      expect(listCalls).toBe(1);
      expect(archivedOrchTicket.status).toBe("archived");

      // (e) batch run->ticket lookup resolves multiple distinct `agent:<runId>` ended runs accurately.
      const parentA = createTicket({ project: "payroll-api", title: "Parent A", status: "done" });
      const parentB = createTicket({ project: "payroll-api", title: "Parent B", status: "done" });
      const runA = createRun({ ticket_id: parentA.id, project: "payroll-api", folder: "/ws/a", harness: "claude", terminal_backend: "hc", terminal_id: "t10", trust: "ask", started_by: "you" });
      const runB = createRun({ ticket_id: parentB.id, project: "payroll-api", folder: "/ws/b", harness: "claude", terminal_backend: "hc", terminal_id: "t11", trust: "ask", started_by: "you" });
      endRun(runA.id, "exited");
      endRun(runB.id, "exited");
      const childA = createTicket({ project: "payroll-api", title: "Child A", status: "refined", filed_by: filedByAgent(runA.id) });
      const childB = createTicket({ project: "payroll-api", title: "Child B", status: "refined", filed_by: filedByAgent(runB.id) });
      const childMissing = createTicket({ project: "payroll-api", title: "Child Missing Run", status: "refined", filed_by: filedByAgent(999999) });

      listCalls = 0;
      const db = getDb();
      const origQuery = db.query.bind(db);
      const runQueries: string[] = [];
      (db as unknown as { query: typeof db.query }).query = ((sql: string) => {
        if (/\bFROM\s+runs\b/i.test(sql)) runQueries.push(sql);
        return origQuery(sql);
      }) as typeof db.query;
      let refinedPage;
      try {
        refinedPage = await bridge.listTicketPageLive({ project: "payroll-api", statuses: ["refined"] });
      } finally {
        (db as unknown as { query: typeof db.query }).query = origQuery;
      }
      expect(listCalls).toBe(0);
      // Batch-loaded in a single `SELECT ... FROM runs ... WHERE r.id IN (...)` query (zero N+1 per-run queries).
      expect(runQueries).toHaveLength(1);
      expect(runQueries[0]).toContain("WHERE r.id IN (");
      expect(refinedPage.tickets.find((t) => t.slug === childA.slug)).toMatchObject({ filedByKind: "agent", filedByLabel: parentA.slug, filedByTicketSlug: parentA.slug });
      expect(refinedPage.tickets.find((t) => t.slug === childB.slug)).toMatchObject({ filedByKind: "agent", filedByLabel: parentB.slug, filedByTicketSlug: parentB.slug });
      expect(refinedPage.tickets.find((t) => t.slug === childMissing.slug)).toMatchObject({ filedByKind: "agent", filedByLabel: "run 999999", filedByTicketSlug: null });
    } finally {
      bridge.stop();
    }
  });

  test("startTicket handles listing lag (enriches found with ref:null) and immediate exit (never synthesizes live session or binds tabId)", async () => {
    const makeBridgeWithStartBehavior = (mode: "listing-lag" | "immediate-exit") => {
      let spawnedRef: TerminalRef | null = null;
      let spawnedLaunchId: string | null = null;
      const mockHc: Terminal = {
        id: "hc",
        label: "Herdr Core",
        can: { status: true, machines: true, events: false, attach: true, manageHosts: false, daemonControl: false },
        run: async (spec) => {
          spawnedRef = { machine: spec.machine, id: "t77" };
          spawnedLaunchId = spec.labels?.[RUN_LABEL] ?? null;
          return spawnedRef;
        },
        list: async () => [],
        get: async (ref) => {
          if (!spawnedRef || ref.id !== spawnedRef.id) return null;
          if (mode === "listing-lag") return null;
          // Immediate exit: hc.get reports state: "finished".
          return {
            ...claudeTerminal({
              id: ref.id,
              cwd: repo,
              status: "error",
              labels: spawnedLaunchId ? { [RUN_LABEL]: spawnedLaunchId } : {},
            }),
            state: "finished",
            exitCode: 1,
            exitReason: "exited",
          };
        },
        read: async () => ({ text: "", complete: true }),
        kill: async () => {},
        attachArgv: (ref) => ["hc", "attach", ref.id],
        machines: async () => [],
        send: async () => "sent",
        interrupt: async () => {},
        attach: async () => {
          throw new Error("unused");
        },
      };
      const mockTmux: Terminal = {
        ...mockHc,
        id: "tmux",
        label: "tmux",
        attach: undefined,
        can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },
        list: async () => [],
        get: async () => null,
      };
      const pushed: Record<string, any>[] = [];
      const bridge = new ChromeBridge({
        backends: { hc: mockHc, tmux: mockTmux },
        transcripts: () => null,
        feed: () => () => {},
      });
      // Register a synthetic client to capture broadcasts without network overhead.
      void bridge.attachClient({ id: "c1", extensionId: null, push: (m) => pushed.push(m as Record<string, any>), close: () => {} });
      bridge.syncTabs([{ tabId: 55, windowId: 1, url: "http://localhost:3000/app", title: "App", active: true, updatedAt: Date.now() }]);
      return { bridge, pushed };
    };

    // (a) Listing lag: sessionsOf returns found with ref === null -> startTicket enriches it so it is immediately attachable and binds tabId!
    const lagTicket = createTicket({ project: "payroll-api", title: "Listing lag start", status: "inbox" });
    const lag = makeBridgeWithStartBehavior("listing-lag");
    try {
      const res = await lag.bridge.startTicket({ slug: lagTicket.slug, harness: "claude", tabId: 55 });
      expect(res).toMatchObject({
        ok: true,
        slug: lagTicket.slug,
        session: {
          key: `run:${res.runId}`,
          terminalAddress: "t77",
          hcAddress: "t77",
          controllable: true,
          reachable: true,
          harnessStatus: "workspace",
        },
      });
      const lastSessions = [...lag.pushed].reverse().find((m) => m.type === "sessions.updated");
      const matching = (lastSessions?.sessions ?? []).filter((s: { key: string }) => s.key === `run:${res.runId}`);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toMatchObject({ terminalAddress: "t77", hcAddress: "t77", controllable: true, reachable: true, harnessStatus: "workspace" });
      expect(lag.bridge.listBindings().find((b) => b.tabId === 55)?.sessionKey).toBe(`run:${res.runId}`);
    } finally {
      lag.bridge.stop();
    }

    // (b) Immediate exit: terminal finished before readLiveFacts -> NEVER synthesize fake live session and NEVER bind tabId!
    const exitTicket = createTicket({ project: "payroll-api", title: "Immediate exit start", status: "inbox" });
    // Clear the first workspace so max_workspaces=1 permits starting the second ticket.
    const prevWs = getWorkspaceByTicketId(lagTicket.id);
    if (prevWs) {
      getDb().run("UPDATE workspaces SET removed_at = ? WHERE uid = ?", [new Date().toISOString(), prevWs.uid]);
    }
    const exitCase = makeBridgeWithStartBehavior("immediate-exit");
    try {
      const res = await exitCase.bridge.startTicket({ slug: exitTicket.slug, harness: "claude", tabId: 55 });
      expect(res.ok).toBe(true);
      expect(res.session).toBeUndefined();
      const lastSessions = [...exitCase.pushed].reverse().find((m) => m.type === "sessions.updated");
      expect((lastSessions?.sessions ?? []).some((s: { key: string }) => s.key === `run:${res.runId}`)).toBe(false);
      expect(exitCase.bridge.listBindings().find((b) => b.tabId === 55)).toBeUndefined();
    } finally {
      exitCase.bridge.stop();
    }
  });

  test("pure buildSeaSnapshot propagates agent:<runId> parent slug lineage on Sea sessions", () => {
    const f = facts({
      projects: [{ name: "payroll-api", repo: "/repos/payroll-api" }],
      tickets: [
        ticketFact({ id: 1, project: "payroll-api", status: "in_progress", title: "Parent work", filed_by: "you", updated_at: minutesAgo(5) }),
        ticketFact({
          id: 2,
          project: "payroll-api",
          status: "in_progress",
          title: "Child follow-up",
          filed_by: "agent:1",
          filed_reason: "Found edge case",
          updated_at: minutesAgo(2),
        }),
      ],
      runs: [
        runFact({ id: 1, ticket_id: 1, project: "payroll-api", terminal_id: "t1", folder: "/ws/payroll-api/1", launch_id: "L1", ended_at: minutesAgo(3), end_reason: "exited" }),
        runFact({ id: 2, ticket_id: 2, project: "payroll-api", terminal_id: "t2", folder: "/ws/payroll-api/2", launch_id: "L2" }),
      ],
      sources: [{ backend: "hc", machine: null, reach: "reachable", why: null }],
      terminals: [
        listed(claudeTerminal({ id: "t2", cwd: "/ws/payroll-api/2", status: "working", statusAt: minutesAgo(1), labels: { [RUN_LABEL]: "L2" } })),
        listed(
          terminal({
            id: "t3",
            cwd: "/repos/payroll-api",
            app: "antigravity",
            status: "idle",
            statusAt: minutesAgo(10),
            labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: "payroll-api" },
          }),
        ),
      ],
    });
    const d = deck(f);
    const snap = buildSeaSnapshot({
      deck: d,
      routeThreads: {},
      projects: ["payroll-api"],
      now: f.now,
      tickets: f.tickets,
      runTicket: (id) => (id === 1 ? { ticketSlug: "acme-1", ticketTitle: "Parent work" } : null),
    });
    expect(snap.liveNow.find((s) => s.key === "run:2")).toMatchObject({
      ticketSlug: "acme-2",
      lineageKind: "agent",
      lineageLabel: "acme-1",
      lineageProject: null,
      lineageTicketSlug: "acme-1",
      orchestratorGone: false,
    });
  });
});

// ── 5. ORCHESTRATOR.md Proposal-Mode template assertions ────────────────────

describe("templates/agents/ORCHESTRATOR.md Proposal-Mode invariants", () => {
  test("preserves placeholders, documents Proposal Mode and modern triage tools, and omits hardcoded models/subagents and status-mutating CLI commands", () => {
    const raw = readFileSync(ORCHESTRATOR_TEMPLATE, "utf8");
    expect(raw).toContain("{{project}}");
    expect(raw).toContain("{{repoPath}}");
    expect(raw).toContain("**Proposal Mode**");
    expect(raw).toContain("ticket_file");
    expect(raw).toContain('cuddy ticket file "<title>" --reason "<why>" --description "<what>"');
    expect(raw).toContain("annotation_list");
    expect(raw).toContain("annotation_attach");
    expect(raw).toContain("annotation_dismiss");
    expect(raw).toContain("task_add");
    expect(raw).toContain("browser_reply");
    expect(raw).toContain("userReply");
    expect(raw).toContain("--user-reply");
    expect(raw).toContain("Tasks / Notes");
    expect(raw).toContain("Proposed Ticket Workspaces");

    expect(raw).not.toContain("ticket_note");
    expect(raw).not.toContain("user_reply");
    expect(raw).not.toContain(ORCHESTRATOR_MODEL);
    expect(raw).not.toContain("gemini-4-neon-xhigh");
    expect(raw).not.toContain("claude-fable");
    expect(raw).not.toContain("--status in_progress");
    expect(raw).not.toContain("cuddy ticket status");
    expect(raw).not.toContain("cuddy ticket new");
    expect(raw).not.toContain("--done");
  });
});
