/**
 * Harness.wire and the hooks it wires: what is written, that
 * nothing is written outside the workspace folder, what a workspace wired
 * by an older cuddy loses, and the identity hook run end to end by the
 * claude and codex stand-ins, as the real harnesses would run it, into a
 * real ledger.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { HARNESS, type WorkspaceInfo } from "../src/core/agents/harness";
import { harnessAbove, sessionStarted, type IdentityProbe } from "../src/core/agents/hooks";
import type { TerminalFacts } from "../src/core/agents/terminal";
import { cuddyArgv, hookCommand, LAUNCH_ID_VAR, writeNewFile } from "../src/core/agents/harness/shared";
import { getRun, createRun } from "../src/core/ledger/runs";
import { processStat } from "../src/core/process";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { HARNESSES, type HarnessId } from "../src/core/harness-id";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins } from "./standins";
import type { HcFixture } from "./standins/hc";

const REPO = join(import.meta.dir, "..");
let box: string;
let ws: WorkspaceInfo;
const runHome = process.env.CUDDY_HOME;

beforeEach(() => {
  box = tmpDir();
  // The cuddy whose ledger the hooks write: their commands pin CUDDY_HOME to it.
  process.env.CUDDY_HOME = join(box, "cuddy-home");
  mkdirSync(join(box, "cuddy-home", ".cuddy"), { recursive: true });
  setDbPath(join(box, "cuddy-home", ".cuddy", "cuddy.db"));
  setUserConfigPath(join(box, "user-config.yaml"));
  const root = join(box, "workspaces", "app", "feat");
  mkdirSync(root, { recursive: true });
  ws = { root, machine: null };
});

afterEach(() => {
  process.env.CUDDY_HOME = runHome;
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

/** Every file and link under `dir`, relative, with its contents: for proving what a call wrote. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isFile()) out[name] = readFileSync(p, "utf8");
    else if (st.isSymbolicLink()) out[name] = "<link>";
  }
  return out;
}

/**
 * Every harness's wire of `root`, run in a child whose HOME is `home`. The
 * child's os.homedir() is that home (a run's own stays the home it started
 * with), so a write meant for a home's harness folders lands where the test
 * sees it, and the real home's folders, which other programs write all the
 * time, are never what is compared.
 */
function wireInChild(root: string, home: string): { wrote: string[]; skipped: unknown[] } {
  const code = `
    import { HARNESS } from ${JSON.stringify(join(REPO, "src/core/agents/harness"))};
    import { HARNESSES } from ${JSON.stringify(join(REPO, "src/core/harness-id"))};
    const wrote = [], skipped = [];
    for (const id of HARNESSES) {
      const r = await HARNESS[id].wire({ root: ${JSON.stringify(root)}, machine: null });
      wrote.push(...r.wrote);
      skipped.push(...r.skipped);
    }
    console.log(JSON.stringify({ wrote, skipped }));`;
  // Bun's transpiler cache would be written under that home; it is Bun's, not wire's, so the child keeps none.
  const env = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const r = Bun.spawnSync([process.execPath, "-e", code], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`wire failed in the child: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1) ?? "");
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const settingsFile = () => join(ws.root, ".cuddy", "claude-settings.json");
const mcpFile = () => join(ws.root, ".cuddy", "mcp.json");

describe("wire writes inside the workspace folder only", () => {
  test("every harness: nothing anywhere else, and nothing in the harnesses' own folders", async () => {
    // What a home holds, as the home wire runs under: none of it is touched.
    const home = join(box, "home");
    for (const dir of [".claude", ".codex", ".pi/agent", ".gemini", ".agents/skills"]) {
      mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, dir, "settings.json"), '{"mine": true}\n');
    }
    const before = tree(box);

    const { wrote, skipped } = wireInChild(ws.root, home);

    expect(skipped).toEqual([]);
    const plugin = (name: string) => join(ws.root, ".agents", "plugins", "cuddy", name);
    expect(wrote.sort()).toEqual(
      [mcpFile(), settingsFile(), join(ws.root, ".cuddy", "pi-cuddy.ts"), ...["plugin.json", "mcp_config.json", "hooks.json", ".gitignore"].map(plugin)].sort(),
    );
    const after = tree(box);
    expect(Object.keys(after).filter((p) => before[p] !== after[p]).sort()).toEqual(wrote.map((p) => relative(box, p)).sort());
    expect(Object.keys(before).filter((p) => !(p in after))).toEqual([]);
  });

  test("a .cuddy that leads out of the workspace is not written through", async () => {
    mkdirSync(join(box, "elsewhere"));
    symlinkSync(join(box, "elsewhere"), join(ws.root, ".cuddy"));
    const r = await HARNESS.claude.wire(ws);
    expect(r.wrote).toEqual([]);
    expect(r.skipped).toEqual([
      `${settingsFile()}: ${join(ws.root, ".cuddy")} is a link, which could lead out of the workspace`,
      `${mcpFile()}: ${join(ws.root, ".cuddy")} is a link, which could lead out of the workspace`,
    ]);
    expect(readdirSync(join(box, "elsewhere"))).toEqual([]);
  });

  test("a link planted where the temp file goes is never written through", async () => {
    // The old temp name was predictable: <file>.<pid>.tmp. A link there led the write outside.
    mkdirSync(join(box, "elsewhere"));
    const sentinel = join(box, "elsewhere", "sentinel");
    writeFileSync(sentinel, "keep me\n");
    mkdirSync(join(ws.root, ".cuddy"));
    for (const file of [settingsFile(), mcpFile()]) symlinkSync(sentinel, `${file}.${process.pid}.tmp`);

    const r = await HARNESS.claude.wire(ws);
    expect(r.wrote.sort()).toEqual([mcpFile(), settingsFile()].sort());
    expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
    for (const file of [settingsFile(), mcpFile()]) {
      expect(lstatSync(file).isFile()).toBe(true);
      expect(lstatSync(`${file}.${process.pid}.tmp`).isSymbolicLink()).toBe(true);
    }
  });

  test("the temp file is created new, never opened through what is there", () => {
    const dir = join(box, "d");
    mkdirSync(dir);
    const sentinel = join(box, "sentinel");
    writeFileSync(sentinel, "keep me\n");
    symlinkSync(sentinel, join(dir, "planted"));
    expect(() => writeNewFile(join(dir, "planted"), "x")).toThrow();
    expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
    writeNewFile(join(dir, "fresh"), "y");
    expect(readFileSync(join(dir, "fresh"), "utf8")).toBe("y");
    expect(lstatSync(join(dir, "fresh")).mode & 0o777).toBe(0o600);
  });

  test("a workspace on another machine isn't wired from here", async () => {
    await expect(HARNESS.claude.wire({ ...ws, machine: "thinkpad" })).rejects.toMatchObject({ code: "WIRE_REMOTE" });
    expect(existsSync(join(ws.root, ".cuddy"))).toBe(false);
  });
});

describe("Claude's workspace settings", () => {
  test("the identity hook, its tools allowed, and bypass mode's dialog skipped", async () => {
    await HARNESS.claude.wire(ws);
    const s = json(settingsFile());
    expect(s.skipDangerousModePermissionPrompt).toBe(true);
    expect(s.permissions).toEqual({ allow: ["mcp__cuddy"] });
    expect(s.hooks).toEqual({ SessionStart: [{ hooks: [{ type: "command", command: expect.stringMatching(/ agent hook session-start claude$/) }] }] });
    // The hook calls back into this cuddy, in its home.
    expect(s.hooks.SessionStart[0].hooks[0].command).toStartWith(`CUDDY_HOME=${process.env.CUDDY_HOME} ${cuddyArgv().join(" ")} `);

    const [command, ...args] = cuddyArgv();
    expect(json(mcpFile())).toEqual({
      mcpServers: { cuddy: { command, args: [...args, "mcp", ws.root], env: { CUDDY_HOME: process.env.CUDDY_HOME } } },
    });
  });

  test("additive: what is there stays, cuddy's own stale hooks are replaced, and a second wire writes nothing", async () => {
    mkdirSync(join(ws.root, ".cuddy"));
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        model: "opus",
        permissions: { allow: ["Bash(ls *)"], ask: ["Bash(rm *)"], deny: ["Read(.env)"] },
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "CUDDY_HOME=/old bun run /old/src/index.ts agent hook session-start claude" }] }],
          PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "my-formatter" }] }],
          Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        },
      }),
    );
    writeFileSync(mcpFile(), JSON.stringify({ mcpServers: { other: { command: "other-mcp" } } }));

    expect((await HARNESS.claude.wire(ws)).wrote.sort()).toEqual([mcpFile(), settingsFile()].sort());
    const s = json(settingsFile());
    expect(s.model).toBe("opus");
    expect(s.permissions).toEqual({ allow: ["Bash(ls *)", "mcp__cuddy"], ask: ["Bash(rm *)"], deny: ["Read(.env)"] });
    expect(s.hooks).toEqual({
      SessionStart: [{ hooks: [{ type: "command", command: expect.stringMatching(new RegExp(`^CUDDY_HOME=${process.env.CUDDY_HOME} .* agent hook session-start claude$`)) }] }],
      PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "my-formatter" }] }],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    });
    expect(Object.keys(json(mcpFile()).mcpServers)).toEqual(["other", "cuddy"]);

    expect(await HARNESS.claude.wire(ws)).toEqual({ wrote: [], skipped: [] });
  });

  test("his hook beside cuddy's in one entry stays when cuddy's is replaced", async () => {
    await HARNESS.claude.wire(ws);
    const s = json(settingsFile());
    // He adds his own command to the entry cuddy wrote, and keeps a stale cuddy hook beside one of his.
    s.hooks.SessionStart[0].hooks.push({ type: "command", command: "my-audit" });
    s.hooks.SessionStart.push({
      matcher: "startup",
      hooks: [
        { type: "command", command: "CUDDY_HOME=/old bun run /old/src/index.ts agent hook session-start claude" },
        { type: "command", command: "my-greeter" },
      ],
    });
    writeFileSync(settingsFile(), JSON.stringify(s));

    await HARNESS.claude.wire(ws);
    expect(json(settingsFile()).hooks.SessionStart).toEqual([
      { hooks: [{ type: "command", command: "my-audit" }] },
      { matcher: "startup", hooks: [{ type: "command", command: "my-greeter" }] },
      { hooks: [{ type: "command", command: expect.stringMatching(/ agent hook session-start claude$/) }] },
    ]);
    expect(await HARNESS.claude.wire(ws)).toEqual({ wrote: [], skipped: [] });
  });

  test("permission rules he added himself are kept, beside cuddy's allow rule", async () => {
    await HARNESS.claude.wire(ws);
    const his = json(settingsFile());
    his.permissions.ask = ["Bash(supabase db push *)", "Bash(rm *)"];
    his.permissions.allow.unshift("Bash(ls *)");
    writeFileSync(settingsFile(), JSON.stringify(his));
    await HARNESS.claude.wire(ws);
    expect(json(settingsFile()).permissions).toEqual({ allow: ["Bash(ls *)", "mcp__cuddy"], ask: ["Bash(supabase db push *)", "Bash(rm *)"] });
  });

  test("a file that isn't JSON is left as it is", async () => {
    mkdirSync(join(ws.root, ".cuddy"));
    writeFileSync(settingsFile(), "{ not json");
    const r = await HARNESS.claude.wire(ws);
    expect(r.skipped).toEqual([`${settingsFile()}: it isn't a JSON object, so it is left as it is`]);
    expect(r.wrote).toEqual([mcpFile()]);
    expect(readFileSync(settingsFile(), "utf8")).toBe("{ not json");
  });
});

/** A live run cuddy started, as B's launch will record it, on hc's terminal `terminal` when it has one yet. */
function startRun(harness: HarnessId, launchId: string, terminal?: string) {
  const ticket = createTicket({ project: "app", title: `run ${launchId}` });
  return createRun({ ticket_id: ticket.id, project: "app", folder: ws.root, harness, terminal_backend: "hc", terminal_id: terminal, launch_id: launchId, trust: "auto", started_by: "you" });
}

type HookCall = { hook: string; exit: number; stdout: string; stderr: string };

/** Start a harness's stand-in as hc would start the command line: in the workspace, with the launch's environment. */
function launch(harness: "claude" | "codex", launchId: string, fixture: unknown, o: { resume?: string; hc?: HcFixture } = {}) {
  const s = makeStandins({ [harness]: fixture, ...(o.hc ? { hc: o.hc } : {}) });
  const { argv, env } = HARNESS[harness].sessionArgv({ workspace: ws, launchId, trust: "auto", kickoff: true, resume: o.resume ? { sessionId: o.resume } : undefined });
  const r = spawnSync(argv[0], argv.slice(1), { cwd: ws.root, env: { ...process.env, ...s.env, ...env }, encoding: "utf8" });
  expect(r.status).toBe(0);
  return s.calls(harness).filter((c) => c.hook !== undefined) as unknown as HookCall[];
}

/** hc's record of a terminal whose program, and foreground, is the process `pid`. */
const terminalOf = (address: string, pid: number) => ({ address, pid, foreground: { argv: ["claude"], cwd: ws.root, name: "claude", pid } });

/**
 * Start the stand-in as the run's own terminal's process: hc reports the
 * terminal with the stand-in's pid, which the test only learns once it has
 * started, so the stand-in holds its hooks until hc has been told.
 */
async function launchAsTerminal(harness: "claude" | "codex", launchId: string, fixture: object, address: string) {
  const go = join(box, `go-${launchId}`);
  const s = makeStandins({ [harness]: { ...fixture, startWhen: go } });
  const { argv, env } = HARNESS[harness].sessionArgv({ workspace: ws, launchId, trust: "auto", kickoff: true });
  const child = Bun.spawn(argv, { cwd: ws.root, env: { ...process.env, ...s.env, ...env }, stdout: "ignore", stderr: "ignore" });
  s.script("hc", { terminals: [terminalOf(address, child.pid)] } satisfies HcFixture);
  writeFileSync(go, "");
  expect(await child.exited).toBe(0);
  return s.calls(harness).filter((c) => c.hook !== undefined) as unknown as HookCall[];
}

describe("the identity hook (can.identity)", () => {
  test("Claude: SessionStart puts its session id on the run", async () => {
    const run = startRun("claude", "L-claude");
    await HARNESS.claude.wire(ws);
    const hooks = launch("claude", "L-claude", { events: ["SessionStart"] });
    expect(hooks).toEqual([expect.objectContaining({ hook: "SessionStart", exit: 0, stdout: "" })]);
    expect(getRun(run.id)?.harness_session_id).toBe("stand-in-session");
  });

  test("the first id wins over a session started inside it", async () => {
    const run = startRun("claude", "L-1");
    await HARNESS.claude.wire(ws);
    launch("claude", "L-1", {
      events: [
        "SessionStart",
        // A claude the agent ran, inheriting the launch id.
        { event: "SessionStart", session_id: "nested", source: "startup" },
      ],
    });
    expect(getRun(run.id)?.harness_session_id).toBe("stand-in-session");
  });

  test("a session the agent resumes with the workspace's own settings doesn't take the run's id", async () => {
    const run = startRun("claude", "L-2", "t1");
    await HARNESS.claude.wire(ws);
    launch("claude", "L-2", { events: ["SessionStart"] });
    // `claude --settings <the workspace's> --resume other`, run by the agent: the launch id inherited, SessionStart's
    // source "resume". hc says the run's terminal is another process.
    const hooks = launch("claude", "L-2", { events: ["SessionStart"] }, { resume: "other-conversation", hc: { terminals: [terminalOf("t1", process.pid)] } });
    expect(hooks).toEqual([expect.objectContaining({ hook: "SessionStart", exit: 0 })]);
    expect(getRun(run.id)?.harness_session_id).toBe("stand-in-session");
  });

  test("/clear or /resume in the run's own process moves it", async () => {
    const run = startRun("claude", "L-3", "t1");
    await HARNESS.claude.wire(ws);
    launch("claude", "L-3", { events: ["SessionStart"] });
    const hooks = await launchAsTerminal("claude", "L-3", { events: [{ event: "SessionStart", session_id: "after-clear", source: "clear" }] }, "t1");
    // It asked hc, and still printed nothing: Claude adds a SessionStart hook's stdout to the conversation.
    expect(hooks.map((h) => [h.exit, h.stdout])).toEqual([[0, ""]]);
    expect(getRun(run.id)?.harness_session_id).toBe("after-clear");
  });

  test("when it can't tell the hook's process is the run's terminal's, the first id stays", async () => {
    const payload = (source: string) => JSON.stringify({ session_id: `after-${source}`, source });
    const run = startRun("claude", "L-4", "t1");
    await sessionStarted("claude", payload("startup"), { [LAUNCH_ID_VAR]: "L-4" });
    const live = { state: "live", pid: 4242, foregroundPid: 4242 } as TerminalFacts;
    const probes: IdentityProbe[] = [
      { harnessPid: () => null, terminal: async () => live }, // no /proc to say what ran it
      { harnessPid: () => 4242, terminal: async () => null }, // the terminal is gone, or hc can't say
      { harnessPid: () => 4242, terminal: async () => { throw new Error("hc is down"); } },
      { harnessPid: () => 4242, terminal: async () => ({ ...live, state: "finished" }) },
      { harnessPid: () => 99, terminal: async () => live },
    ];
    for (const probe of probes) {
      await sessionStarted("claude", payload("resume"), { [LAUNCH_ID_VAR]: "L-4" }, probe);
      expect(getRun(run.id)?.harness_session_id).toBe("after-startup");
    }
    // A run with no terminal recorded yet can't be checked either, with the real probe.
    const early = startRun("claude", "L-5");
    await sessionStarted("claude", payload("startup"), { [LAUNCH_ID_VAR]: "L-5" });
    await sessionStarted("claude", payload("clear"), { [LAUNCH_ID_VAR]: "L-5" });
    expect(getRun(early.id)?.harness_session_id).toBe("after-startup");
    // And told it is, it moves.
    await sessionStarted("claude", payload("clear"), { [LAUNCH_ID_VAR]: "L-4" }, { harnessPid: () => 4242, terminal: async () => live });
    expect(getRun(run.id)?.harness_session_id).toBe("after-clear");
  });

  test("the process that ran a hook is the nearest one above it that isn't a shell", () => {
    const procs: Record<number, { name: string; ppid: number }> = {
      500: { name: "bun", ppid: 400 }, // the hook
      400: { name: "sh", ppid: 300 }, // the harness's sh -c
      300: { name: "claude", ppid: 200 },
      200: { name: "bash", ppid: 100 }, // the Bash tool's shell of a parent claude
      100: { name: "claude", ppid: 1 },
    };
    const read = (pid: number) => procs[pid] ?? null;
    expect(harnessAbove(500, read)).toBe(300);
    expect(harnessAbove(400, read)).toBe(300);
    expect(harnessAbove(999, read)).toBeNull();
    // This test's own, from the real process table: something above it that isn't a shell.
    const mine = harnessAbove(process.pid);
    expect(mine).not.toBeNull();
    expect(processStat(mine!)?.name).not.toMatch(/^(sh|bash|dash|zsh|ksh|mksh|ash)$/);
  });

  test("only the run's own harness, and only a live run, is heard", async () => {
    const run = startRun("codex", "L-codex-run");
    await HARNESS.claude.wire(ws);
    launch("claude", "L-codex-run", { events: ["SessionStart"] });
    expect(getRun(run.id)?.harness_session_id).toBeNull();
    // Codex, through its own -c hooks.
    launch("codex", "L-codex-run", { events: ["SessionStart"] });
    expect(getRun(run.id)?.harness_session_id).toBe("stand-in-thread");
  });

  test("Codex resumed: its resumed thread's id", async () => {
    const run = startRun("codex", "L-resume");
    launch("codex", "L-resume", { events: ["SessionStart"] }, { resume: "019a-thread" });
    expect(getRun(run.id)?.harness_session_id).toBe("019a-thread");
  });
});

describe("cuddy agent hook, for what wire writes", () => {
  const hook = (args: string[], stdin: string) =>
    spawnSync(process.execPath, ["run", join(REPO, "src", "index.ts"), "agent", "hook", ...args], { input: stdin, encoding: "utf8", env: process.env });

  test("a call it can't read is a usage error", () => {
    for (const args of [["session-start"], ["session-start", "vim"], ["bogus"]]) {
      const r = hook(args, "{}");
      expect([args, r.status === 0]).toEqual([args, false]);
      expect(r.stderr).toContain("cuddy agent hook session-start <harness>");
    }
  });

  test("an unknown hook kind is a usage error, never a refusal: Claude carries on", () => {
    const r = hook(["guard", "ask", ws.root, "main"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push origin main" } }));
    // Claude refuses a call only on exit 2; any other failing exit is a hook error it reports and runs past.
    expect([r.status, r.stdout]).toEqual([1, ""]);
  });

  test("it fails open: a payload it can't read records nothing, and prints nothing", () => {
    for (const stdin of ["", "not json", '{"session_id": "x"}']) {
      const r = hook(["session-start", "claude"], stdin);
      expect([stdin, r.status, r.stdout]).toEqual([stdin, 0, ""]);
    }
  });
});
