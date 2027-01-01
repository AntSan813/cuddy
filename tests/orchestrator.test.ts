import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  ORCHESTRATOR_ROLE,
  PROJECT_LABEL,
  ROLE_LABEL,
} from "../src/core/agents/terminal";
import { LAUNCH_ID_VAR, ORCHESTRATOR_PROJECT_VAR, PARENT_SESSION_VARS } from "../src/core/agents/harness/shared";
import { resetDbPath, setDbPath } from "../src/core/db";
import {
  listOrchestrators,
  ORCHESTRATOR_MODEL,
  ORCHESTRATOR_TEMPLATE,
  orchestratorArgv,
  orchestratorLabels,
  orchestratorTerminalName,
  renderOrchestratorBrief,
  startOrchestrator,
  stopOrchestrator,
} from "../src/core/orchestrator";
import { registerProject } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { CuddyError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const ENTRY = resolve(import.meta.dir, "../src/index.ts");

let savedCuddyHome: string | undefined;
let home: string;
let repoDir: string;
let standins: Standins;

function makeBackends(s: Standins) {
  const hc = hcTerminal({ env: { ...process.env, ...s.env } });
  return { hc, tmux: { ...hc, id: "tmux" as const, attach: undefined } };
}

beforeEach(() => {
  savedCuddyHome = process.env.CUDDY_HOME;
  home = tmpDir();
  process.env.CUDDY_HOME = home;
  setDbPath(join(home, ".cuddy", "cuddy.db"));
  setUserConfigPath(join(home, ".cuddy", "config.yaml"));

  repoDir = join(tmpDir(), "payroll-api");
  mkdirSync(repoDir, { recursive: true });
  registerProject("payroll-api", repoDir);

  standins = makeStandins({
    hc: {
      terminals: [
        { address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle", app: "claude-code" } },
      ],
      run: {
        agy: { status: { state: "idle", app: "antigravity" } },
      },
    },
  });
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  if (savedCuddyHome === undefined) delete process.env.CUDDY_HOME;
  else process.env.CUDDY_HOME = savedCuddyHome;
  cleanupTmpDirs();
});

describe("ORCHESTRATOR.md template & pure helpers", () => {
  test("bundled ORCHESTRATOR.md is crisp and encodes Proposal Mode without status mutations", () => {
    const raw = readFileSync(ORCHESTRATOR_TEMPLATE, "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(18);
    expect(lines.length).toBeLessThanOrEqual(36);
    expect(raw).toContain("{{project}}");
    expect(raw).toContain("{{repoPath}}");
    expect(raw).toContain("**Proposal Mode**");
    expect(raw).toContain("ticket_file");
    expect(raw).toContain("cuddy ticket file");
    expect(raw).toContain("annotation_list");
    expect(raw).toContain("annotation_attach");
    expect(raw).toContain("annotation_dismiss");
    expect(raw).toContain("task_add");
    expect(raw).toContain("browser_reply");
    expect(raw).toContain("userReply");
    expect(raw).toContain("--user-reply");
    expect(raw).toContain("<10s");
    expect(raw).not.toContain("ticket_note");
    expect(raw).not.toContain("user_reply");
    expect(raw).not.toContain(ORCHESTRATOR_MODEL);
    expect(raw).not.toContain("claude-fable");
    expect(raw).not.toContain("--status in_progress");
    expect(raw).not.toContain("cuddy ticket status");
    expect(raw).not.toContain("--done");
  });

  test("renderOrchestratorBrief substitutes placeholders safely and honors user override under ~/.cuddy/templates/agents/", () => {
    const rendered = renderOrchestratorBrief({ project: "payroll-api", repoPath: "/home/dev/projects/$payroll-api" });
    expect(rendered).toContain("# payroll-api Orchestrator");
    expect(rendered).toContain("`/home/dev/projects/$payroll-api`");
    expect(rendered).not.toContain("{{project}}");
    expect(rendered).not.toContain("{{repoPath}}");

    const overrideDir = join(home, ".cuddy", "templates", "agents");
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(join(overrideDir, "ORCHESTRATOR.md"), "Custom brief for {{project}} at {{repoPath}}\n");
    expect(renderOrchestratorBrief({ project: "payroll-api", repoPath: repoDir })).toBe(
      `Custom brief for payroll-api at ${repoDir}`,
    );
  });

  test("orchestratorTerminalName always satisfies hc --name constraints (1-32 of a-z0-9-_)", () => {
    for (const name of ["payroll-api", "orders-desk", "My.Super.Very.Long.Project.Name.2026", "___"]) {
      const termName = orchestratorTerminalName(name);
      expect(termName).toMatch(/^[a-z0-9_-]{1,32}$/);
      expect(termName.endsWith("-orchestrator")).toBe(true);
    }
    expect(orchestratorTerminalName("payroll-api")).toBe("payroll-api-orchestrator");
    expect(orchestratorTerminalName("orders-desk")).toBe("orders-desk-orchestrator");
  });

  test("orchestratorArgv uses agy --no-server --model gemini-4-neon-xhigh --prompt-interactive, sets CUDDY_ORCHESTRATOR_PROJECT, and unsets parent session vars", () => {
    const { argv, env, unset } = orchestratorArgv({ project: "payroll-api", repoPath: repoDir });
    expect(argv[0]).toBe("agy");
    expect(argv[1]).toBe("--no-server");
    expect(argv[2]).toBe("--model");
    expect(argv[3]).toBe(ORCHESTRATOR_MODEL);
    expect(argv[4]).toBe("--prompt-interactive");
    expect(argv[5]).toContain("# payroll-api Orchestrator");
    expect(argv[5]).toContain(repoDir);
    expect(env).toEqual({ [ORCHESTRATOR_PROJECT_VAR]: "payroll-api" });
    // Its own variable is set, never unset.
    expect(unset).toEqual([...PARENT_SESSION_VARS, LAUNCH_ID_VAR]);
    expect(unset).not.toContain(ORCHESTRATOR_PROJECT_VAR);
  });

  test("orchestratorLabels tags cuddy.role=orchestrator and cuddy.project", () => {
    expect(orchestratorLabels("payroll-api")).toEqual({
      [ROLE_LABEL]: ORCHESTRATOR_ROLE,
      [PROJECT_LABEL]: "payroll-api",
      where: "Orchestrators / payroll-api Orchestrator",
    });
  });
});

describe("startOrchestrator, listOrchestrators, stopOrchestrator", () => {
  test("starts once, reuses on repeat and concurrent calls, never calls hc.send, and stops cleanly", async () => {
    const backends = makeBackends(standins);

    // 1. First start launches a new Herdr terminal in the project's repo dir.
    const first = await startOrchestrator({ project: "payroll-api", backends });
    expect(first.created).toBe(true);
    expect(first.project).toBe("payroll-api");
    expect(first.repoPath).toBe(repoDir);
    expect(first.name).toBe("payroll-api Orchestrator");
    expect(first.terminalName).toBe("payroll-api-orchestrator");
    expect(first.terminal).toMatch(/^t[0-9a-z]+$/);
    expect(first.attach).toEqual(["hc", "attach", first.terminal]);

    const runCalls = standins.calls("hc").filter((c) => c.argv[0] === "run");
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].argv).toContain("--label");
    expect(runCalls[0].argv).toContain(`${ROLE_LABEL}=${ORCHESTRATOR_ROLE}`);
    expect(runCalls[0].argv).toContain(`${PROJECT_LABEL}=payroll-api`);
    expect(runCalls[0].argv).toContain("--cwd");
    expect(runCalls[0].argv).toContain(repoDir);
    expect(runCalls[0].argv).toContain("--name");
    expect(runCalls[0].argv).toContain("payroll-api-orchestrator");
    expect(runCalls[0].argv).toContain("agy");
    expect(runCalls[0].argv).toContain("--no-server");
    expect(runCalls[0].argv).toContain(ORCHESTRATOR_MODEL);
    // Its agy has the cuddy tools: the plugin agy loads from the folder it starts in, cuddy's MCP server for that folder.
    const plugin = join(repoDir, ".agents", "plugins", "cuddy");
    expect(JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8"))).toEqual({ name: "cuddy" });
    expect(JSON.parse(readFileSync(join(plugin, "mcp_config.json"), "utf8")).mcpServers.cuddy.args.slice(-2)).toEqual(["mcp", repoDir]);
    expect(readFileSync(join(plugin, ".gitignore"), "utf8")).toBe("*\n");

    // 2. Second start for the same project reuses the existing terminal — strictly idempotent.
    const second = await startOrchestrator({ project: "payroll-api", backends });
    expect(second.created).toBe(false);
    expect(second.terminal).toBe(first.terminal);
    expect(standins.calls("hc").filter((c) => c.argv[0] === "run")).toHaveLength(1);

    // 3. listOrchestrators returns only live orchestrators (excludes regular claude session t1).
    const listed = await listOrchestrators({ backends });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      project: "payroll-api",
      terminal: first.terminal,
      name: "payroll-api Orchestrator",
      repoPath: repoDir,
    });

    // 4. Zero hc send calls.
    expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toEqual([]);

    // 5. stopOrchestrator kills it; stopping again is a clean idempotent no-op.
    const stopped = await stopOrchestrator({ project: "payroll-api", backends });
    expect(stopped).toEqual({ project: "payroll-api", stopped: true, killed: [first.terminal] });
    expect(await listOrchestrators({ backends })).toEqual([]);

    const stoppedAgain = await stopOrchestrator({ project: "payroll-api", backends });
    expect(stoppedAgain).toEqual({ project: "payroll-api", stopped: false, killed: [] });
  });

  test("concurrent starts for the same project spawn only one terminal", async () => {
    const backends = makeBackends(standins);
    const [a, b] = await Promise.all([
      startOrchestrator({ project: "payroll-api", backends }),
      startOrchestrator({ project: "payroll-api", backends }),
    ]);
    expect(a.terminal).toBe(b.terminal);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(standins.calls("hc").filter((c) => c.argv[0] === "run")).toHaveLength(1);
  });

  test("rejects unknown project and missing repo directory with CuddyError", async () => {
    const backends = makeBackends(standins);
    await expect(startOrchestrator({ project: "does-not-exist", backends })).rejects.toMatchObject({
      code: "UNKNOWN_PROJECT",
    });

    registerProject("ghost", join(tmpDir(), "missing-repo"));
    await expect(startOrchestrator({ project: "ghost", backends })).rejects.toMatchObject({
      code: "PROJECT_REPO_MISSING",
    });

    await expect(stopOrchestrator({ project: "does-not-exist", backends })).rejects.toBeInstanceOf(CuddyError);
  });
});

describe("CLI `cuddy orchestrator` and shell completions", () => {
  function runCli(args: string[]) {
    const proc = Bun.spawnSync([process.execPath, "run", ENTRY, ...args], {
      env: { ...process.env, ...standins.env, CUDDY_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  }

  test("start / list / stop --json round-trip and invalid project JSON error", () => {
    const s1 = runCli(["orchestrator", "start", "payroll-api", "--json"]);
    expect(s1.code).toBe(0);
    const j1 = JSON.parse(s1.stdout) as { ok: boolean; created: boolean; project: string; terminal: string; name: string };
    expect(j1).toMatchObject({ ok: true, created: true, project: "payroll-api", name: "payroll-api Orchestrator" });

    const s2 = runCli(["orchestrator", "start", "payroll-api", "--json"]);
    expect(s2.code).toBe(0);
    const j2 = JSON.parse(s2.stdout) as { ok: boolean; created: boolean; terminal: string };
    expect(j2).toMatchObject({ ok: true, created: false, terminal: j1.terminal });

    const ls = runCli(["orchestrator", "list", "--json"]);
    expect(ls.code).toBe(0);
    const jls = JSON.parse(ls.stdout) as { ok: boolean; orchestrators: { project: string; terminal: string }[] };
    expect(jls.ok).toBe(true);
    expect(jls.orchestrators).toEqual([expect.objectContaining({ project: "payroll-api", terminal: j1.terminal })]);

    const st = runCli(["orchestrator", "stop", "payroll-api", "--json"]);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.stdout)).toEqual({ ok: true, project: "payroll-api", stopped: true, killed: [j1.terminal] });

    const bad = runCli(["orchestrator", "start", "unknown-proj", "--json"]);
    expect(bad.code).not.toBe(0);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, error: { code: "UNKNOWN_PROJECT" } });
  });

  test("shell completion lists orchestrator command and project completions", () => {
    const cmds = runCli(["completion", "--list", "commands"]);
    expect(cmds.code).toBe(0);
    expect(cmds.stdout.trim().split("\n")).toContain("orchestrator");

    const zsh = runCli(["completion", "zsh"]);
    expect(zsh.code).toBe(0);
    expect(zsh.stdout).toContain("orchestrator)");
    expect(zsh.stdout).toContain("start list stop");

    const bash = runCli(["completion", "bash"]);
    expect(bash.code).toBe(0);
    expect(bash.stdout).toContain("orchestrator)");
    expect(bash.stdout).toContain("start list stop");
  });
});
