/**
 * agy and pi given what Claude and Codex have: the cuddy tools
 * and the identity hook.
 *
 * - agy: the workspace plugin `wire` writes (`.agents/plugins/cuddy/`), its
 *   hook run as agy runs one (`sh -c` from the plugin folder, protojson on
 *   stdin, `{}` read back from stdout) into a real ledger, a lone worktree's
 *   `git status` left clean, and the real `agy plugin validate` when agy is
 *   installed (with a scratch HOME, so nothing of the developer's is read).
 * - pi: the extension `wire` writes (`.cuddy/pi-cuddy.ts`), loaded in a bun
 *   of its own with a stand-in of pi's API: every cuddy tool registered as
 *   the MCP server lists it, calls answered by the real `cuddy __tool-call`,
 *   and its session_start recording pi's session id.
 * - `cuddy __tool-call` itself, and launches outside a run (runless.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { HARNESS, type WorkspaceInfo } from "../src/core/agents/harness";
import { AGY_PLUGIN_DIR, agyHooks } from "../src/core/agents/harness/agy";
import { PI_EXTENSION_FILE, toolLabel } from "../src/core/agents/harness/pi";
import { cuddyArgv, hookCommand, LAUNCH_ID_VAR, mcpServer } from "../src/core/agents/harness/shared";
import { hookAnswer, sessionStarted } from "../src/core/agents/hooks";
import { runlessLaunch } from "../src/core/agents/runless";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createRun, getRun } from "../src/core/ledger/runs";
import { registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { serverFor } from "../src/mcp/tools";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { STANDIN_BIN } from "./standins";

const REPO = join(import.meta.dir, "..");
const ENTRY = join(REPO, "src", "index.ts");
let box: string;
let ws: WorkspaceInfo;
const runHome = process.env.CUDDY_HOME;

beforeEach(() => {
  box = tmpDir();
  // The cuddy whose ledger the hooks and tool calls write: wire pins CUDDY_HOME to it in every command.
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

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const plugin = (name: string) => join(ws.root, AGY_PLUGIN_DIR, name);

function startRun(harness: "agy" | "pi", launchId: string) {
  const ticket = createTicket({ project: "app", title: `run ${launchId}` });
  return createRun({ ticket_id: ticket.id, project: "app", folder: ws.root, harness, terminal_backend: "hc", launch_id: launchId, trust: "auto", started_by: "you" });
}

describe("agy's workspace plugin", () => {
  test("wire writes its manifest, cuddy's MCP server, the identity hook as a flat SessionStart, and a .gitignore of its own", async () => {
    const r = await HARNESS.agy.wire(ws);
    expect(r).toEqual({ wrote: ["plugin.json", "mcp_config.json", "hooks.json", ".gitignore"].map(plugin), skipped: [] });
    expect(json(plugin("plugin.json"))).toEqual({ name: "cuddy" });
    expect(json(plugin("mcp_config.json"))).toEqual({ mcpServers: { cuddy: mcpServer(ws) } });
    expect(json(plugin("hooks.json"))).toEqual({
      cuddy: { SessionStart: [{ type: "command", command: hookCommand(["session-start", "agy"]), timeout: 10 }] },
    });
    expect(json(plugin("hooks.json"))).toEqual(agyHooks());
    expect(readFileSync(plugin(".gitignore"), "utf8")).toBe("*\n");
    // Read back as agy reads it: the server it starts.
    expect(HARNESS.agy.wiredTools(ws)).toEqual({ kind: "mcp", ...mcpServer(ws) });
    expect(await HARNESS.agy.wire(ws)).toEqual({ wrote: [], skipped: [] });
  });

  test("additive: other servers and hooks in its files stay", async () => {
    mkdirSync(join(ws.root, AGY_PLUGIN_DIR), { recursive: true });
    writeFileSync(plugin("mcp_config.json"), JSON.stringify({ mcpServers: { mine: { command: "my-mcp" } } }));
    writeFileSync(plugin("hooks.json"), JSON.stringify({ mine: { Stop: [{ type: "command", command: "say done" }] } }));
    await HARNESS.agy.wire(ws);
    expect(Object.keys(json(plugin("mcp_config.json")).mcpServers)).toEqual(["mine", "cuddy"]);
    expect(Object.keys(json(plugin("hooks.json")))).toEqual(["mine", "cuddy"]);
  });

  test("handlers he added under cuddy's own hooks entry stay through every wire, and its identity hook is never doubled", async () => {
    await HARNESS.agy.wire(ws);
    const file = join(ws.root, AGY_PLUGIN_DIR, "hooks.json");
    const his = { type: "command", command: "say done" };
    const hooks = json(file);
    hooks.cuddy.Stop = [his];
    hooks.cuddy.SessionStart.unshift(his);
    writeFileSync(file, JSON.stringify(hooks));
    for (let i = 0; i < 2; i++) {
      await HARNESS.agy.wire(ws);
      const now = json(file);
      expect(now.cuddy.Stop).toEqual([his]);
      expect(now.cuddy.SessionStart).toEqual([his, ...(agyHooks().cuddy as { SessionStart: unknown[] }).SessionStart]);
    }
  });

  test("a manifest naming another plugin reads back as no cuddy tools", async () => {
    await HARNESS.agy.wire(ws);
    writeFileSync(plugin("plugin.json"), JSON.stringify({ name: "someone-else" }));
    expect(() => HARNESS.agy.wiredTools(ws)).toThrow('names the plugin "someone-else", not cuddy');
  });

  test("in a lone worktree, git status stays clean: the plugin's own .gitignore hides it, and nothing outside the folder changes", async () => {
    const git = (...args: string[]) => spawnSync("git", args, { cwd: ws.root, encoding: "utf8", env: process.env });
    git("init", "-q");
    writeFileSync(join(ws.root, "README.md"), "hi\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "init");
    const exclude = join(ws.root, ".git", "info", "exclude");
    const excludeBefore = existsSync(exclude) ? readFileSync(exclude, "utf8") : null;
    await HARNESS.agy.wire(ws);
    expect(git("status", "--porcelain", "--untracked-files=all").stdout).toBe("");
    expect(existsSync(exclude) ? readFileSync(exclude, "utf8") : null).toBe(excludeBefore);
  });

  test("its hook, run as agy runs it, records the conversation id and answers {}", async () => {
    const run = startRun("agy", "L-agy");
    await HARNESS.agy.wire(ws);
    const [handler] = (json(plugin("hooks.json")) as { cuddy: { SessionStart: { command: string }[] } }).cuddy.SessionStart;
    // agy 1.5's protojson: camelCase, the common fields at the top.
    const payload = { hookEventName: "SessionStart", conversationId: "agy-conv-1", cwd: ws.root, workspacePaths: [ws.root] };
    const r = spawnSync("sh", ["-c", handler!.command], {
      cwd: join(ws.root, AGY_PLUGIN_DIR),
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, [LAUNCH_ID_VAR]: "L-agy" },
    });
    expect([r.status, r.stdout]).toEqual([0, "{}\n"]);
    expect(getRun(run.id)?.harness_session_id).toBe("agy-conv-1");
  });

  test("a hook that can't record anything still answers {} to agy, and nothing to Claude", () => {
    const hook = (harness: string, stdin: string) =>
      spawnSync(process.execPath, ["run", ENTRY, "agent", "hook", "session-start", harness], { input: stdin, encoding: "utf8", env: process.env });
    for (const stdin of ["", "not json", '{"conversationId": "x"}']) {
      expect([stdin, hook("agy", stdin).stdout]).toEqual([stdin, "{}\n"]);
      expect([stdin, hook("claude", stdin).stdout]).toEqual([stdin, ""]);
    }
    expect(hookAnswer(["session-start", "agy"])).toBe("{}\n");
    for (const h of ["claude", "codex", "pi"]) expect(hookAnswer(["session-start", h])).toBe("");
  });
});

describe("the identity hook reads every harness's session id", () => {
  test("session_id, sessionId or agy's conversationId; pi's /new moves it like Claude's /clear", async () => {
    const cases: [string, string][] = [
      ["L-a", JSON.stringify({ session_id: "s-snake" })],
      ["L-b", JSON.stringify({ sessionId: "s-camel" })],
      ["L-c", JSON.stringify({ conversationId: "s-conv" })],
    ];
    for (const [launchId, stdin] of cases) {
      const run = startRun("agy", launchId);
      await sessionStarted("agy", stdin, { [LAUNCH_ID_VAR]: launchId });
      expect(getRun(run.id)?.harness_session_id).toBe(`s-${["snake", "camel", "conv"][cases.findIndex((c) => c[0] === launchId)]}`);
    }
    const run = startRun("pi", "L-pi-new");
    await sessionStarted("pi", JSON.stringify({ session_id: "first", source: "startup" }), { [LAUNCH_ID_VAR]: "L-pi-new" });
    const live = { state: "live", pid: 77, foregroundPid: 77 } as const;
    await sessionStarted("pi", JSON.stringify({ session_id: "after-new", source: "new" }), { [LAUNCH_ID_VAR]: "L-pi-new" }, { harnessPid: () => 77, terminal: async () => live as never });
    expect(getRun(run.id)?.harness_session_id).toBe("after-new");
  });
});

/** The real agy, never the stand-in: the PATH the run started with, less the stand-ins' folder. */
const REAL_PATH = (process.env.PATH ?? "").split(":").filter((d) => d !== STANDIN_BIN).join(":");
const realAgy = Bun.which("agy", { PATH: REAL_PATH });

describe.skipIf(!realAgy)("agy plugin validate (the installed agy)", () => {
  test("agy accepts the plugin cuddy writes: its hook and its MCP server, no error and nothing about hooks.json", async () => {
    await HARNESS.agy.wire(ws);
    const home = tmpDir();
    const argv = [realAgy!, "plugin", "validate", join(ws.root, AGY_PLUGIN_DIR), "--json"];
    const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { PATH: REAL_PATH, HOME: home } });
    const report = JSON.parse(r.stdout.toString()) as {
      name: string;
      components: Record<string, number>;
      findings: { severity: string; file: string; message: string }[];
    };
    // The record of what the installed agy said, for whoever reads this run's output.
    console.log(`agy plugin validate: exit ${r.exitCode} ${JSON.stringify(report)}`);
    expect(r.exitCode).toBe(0);
    expect(report.name).toBe("cuddy");
    expect(report.components).toMatchObject({ hooks: 1, mcpServers: 1 });
    expect(report.findings.filter((f) => f.file === "hooks.json")).toEqual([]);
    expect(report.findings.filter((f) => f.severity === "error")).toEqual([]);
  });

  test("agy refuses the hook wrapped as a tool event's group: why hooks.json lists SessionStart's handlers flat", async () => {
    await HARNESS.agy.wire(ws);
    const [handler] = (json(plugin("hooks.json")) as { cuddy: { SessionStart: unknown[] } }).cuddy.SessionStart;
    writeFileSync(plugin("hooks.json"), JSON.stringify({ cuddy: { SessionStart: [{ hooks: [handler] }] } }));
    const r = Bun.spawnSync([realAgy!, "plugin", "validate", join(ws.root, AGY_PLUGIN_DIR), "--json"], { stdout: "pipe", stderr: "pipe", env: { PATH: REAL_PATH, HOME: tmpDir() } });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.toString()).toContain("must specify 'command'");
  });
});

/**
 * pi's extension, loaded as pi loads it, with a stand-in of its API: exec
 * runs a command as pi's does (no environment of its own, no stdin), and
 * the test then calls tools and session_start the way pi would.
 */
const PI_STAND_IN = `
import { spawnSync } from "child_process";
const [file, script] = process.argv.slice(-2);
const tools = [];
const handlers = {};
const pi = {
  registerTool: (t) => tools.push(t),
  on: (event, handler) => { handlers[event] = handler; },
  exec: async (command, args, options = {}) => {
    const r = spawnSync(command, args, { cwd: options.cwd, encoding: "utf8", timeout: options.timeout });
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? 1, killed: r.signal !== null };
  },
};
(await import(file)).default(pi);
const call = async (name, params) => {
  try {
    return { ok: await tools.find((t) => t.name === name).execute("call-1", params, undefined) };
  } catch (err) {
    return { threw: err.message };
  }
};
const out = { tools: tools.map(({ execute, ...t }) => t), events: Object.keys(handlers), calls: {} };
for (const [key, name, params] of JSON.parse(script)) out.calls[key] = await call(name, params);
await handlers.session_start({ type: "session_start", reason: "startup" }, { sessionManager: { getSessionId: () => "pi-session-1" } });
await handlers.session_start({ type: "session_start", reason: "startup" }, {});
console.log(JSON.stringify(out));
`;

function loadPiExtension(env: Record<string, string>, calls: [string, string, unknown][]) {
  const r = Bun.spawnSync([process.execPath, "-e", PI_STAND_IN, join(ws.root, ".cuddy", PI_EXTENSION_FILE), JSON.stringify(calls)], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  if (r.exitCode !== 0) throw new Error(`the extension didn't load: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!) as {
    tools: { name: string; label: string; description: string; parameters: unknown }[];
    events: string[];
    calls: Record<string, { ok?: { content: { type: string; text: string }[]; details: unknown }; threw?: string }>;
  };
}

describe("pi's extension", () => {
  test("wire writes only .cuddy/pi-cuddy.ts, which imports nothing, and sessionArgv loads it with -e", async () => {
    const r = await HARNESS.pi.wire(ws);
    const file = join(ws.root, ".cuddy", PI_EXTENSION_FILE);
    expect(r).toEqual({ wrote: [file], skipped: [] });
    expect(readdirSync(ws.root)).toEqual([".cuddy"]);
    const source = readFileSync(file, "utf8");
    expect(source).not.toMatch(/^\s*import\b|\brequire\(/m);
    expect(HARNESS.pi.wiredTools(ws)).toEqual({ kind: "extension", file });
    const { argv } = HARNESS.pi.sessionArgv({ workspace: ws, launchId: "L", trust: "ask", kickoff: true });
    expect(argv.slice(0, 4)).toEqual(["pi", "--approve", "-e", file]);
    expect(await HARNESS.pi.wire(ws)).toEqual({ wrote: [], skipped: [] });
  });

  test("loaded as pi loads it: every cuddy tool, its calls answered by cuddy __tool-call, a refusal thrown, pi's session id recorded", async () => {
    const t = createTicket({ project: "app", title: "Through pi's tools" });
    const run = startRun("pi", "L-pi");
    await HARNESS.pi.wire(ws);
    const out = loadPiExtension({ [LAUNCH_ID_VAR]: "L-pi" }, [
      ["list", "ticket_list", {}],
      ["view", "ticket_view", { slug: t.slug }],
      ["refused", "ticket_view", { bogus: true }],
    ]);

    // The MCP server's own tools, as tools/list has them.
    const served = serverFor(ws.root, {}).tools;
    expect(out.tools).toEqual(served.map((s) => ({ name: s.name, label: toolLabel(s.name), description: s.description, parameters: s.inputSchema })));
    expect(out.events).toEqual(["session_start"]);

    const text = (k: string) => JSON.parse(out.calls[k]!.ok!.content[0]!.text);
    expect(out.calls.list!.ok!.details).toEqual({});
    expect(text("list").tickets.map((x: { slug: string }) => x.slug)).toContain(t.slug);
    expect(text("view").ticket.slug).toBe(t.slug);
    expect(JSON.parse(out.calls.refused!.threw!)).toMatchObject({ ok: false, error: { code: "USAGE", message: 'ticket_view takes no argument "bogus".' } });

    // session_start: the first with pi's session id recorded it; the one with no sessionManager failed open.
    expect(getRun(run.id)?.harness_session_id).toBe("pi-session-1");
  });

  test("its calls keep cuddy's home whatever HOME pi's terminal has, since pi's exec passes no environment", async () => {
    const t = createTicket({ project: "app", title: "Pinned home" });
    await HARNESS.pi.wire(ws);
    const out = loadPiExtension({ HOME: tmpDir(), CUDDY_HOME: tmpDir() }, [["view", "ticket_view", { slug: t.slug }]]);
    expect(JSON.parse(out.calls.view!.ok!.content[0]!.text).ticket.slug).toBe(t.slug);
  });
});

const realPi = Bun.which("pi", { PATH: REAL_PATH });

describe.skipIf(!realPi)("pi's extension under the installed pi", () => {
  test("pi -e loads it with no trust asked, and its session_start records the session id pi itself reports", async () => {
    const run = startRun("pi", "L-real-pi");
    await HARNESS.pi.wire(ws);
    // RPC mode starts a session without a model call; a scratch HOME, so nothing of the developer's pi is read or written.
    const proc = Bun.spawn([realPi!, "--mode", "rpc", "--no-session", "-e", join(ws.root, ".cuddy", PI_EXTENSION_FILE)], {
      cwd: ws.root,
      env: { PATH: REAL_PATH, HOME: tmpDir(), [LAUNCH_ID_VAR]: "L-real-pi" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      proc.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);
      await proc.stdin.flush();
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && getRun(run.id)?.harness_session_id == null) await Bun.sleep(100);
    } finally {
      proc.stdin.end();
      proc.kill();
    }
    const state = (await new Response(proc.stdout).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === "state");
    expect(state?.success).toBe(true);
    expect(getRun(run.id)?.harness_session_id).toBe(state.data.sessionId);
  }, 30_000);
});

describe("cuddy __tool-call", () => {
  const toolCall = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["run", ENTRY, "__tool-call", ...args], { encoding: "utf8", env: { ...process.env, ...env } });

  test("one JSON line on stdout, the tool's answer as cuddy mcp gives it", () => {
    const t = createTicket({ project: "app", title: "Over the command" });
    const r = toolCall([ws.root, "ticket_view", JSON.stringify({ slug: t.slug })]);
    expect(r.status).toBe(0);
    const lines = r.stdout.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    const answer = JSON.parse(lines[0]!);
    expect(answer.isError).toBe(false);
    expect(answer.result).toMatchObject({ ok: true, ticket: { slug: t.slug } });
  });

  test("a call it can't make is an answer too: an unknown tool, arguments that aren't JSON or aren't an object", () => {
    for (const [args, says] of [
      [[ws.root, "nope", "{}"], "Unknown tool: nope"],
      [[ws.root, "ticket_list", "{not json"], "The tool's arguments aren't JSON."],
      [[ws.root, "ticket_list", "[1]"], "ticket_list's arguments are an object."],
    ] as const) {
      const r = toolCall([...args]);
      expect([says, r.status, JSON.parse(r.stdout)]).toEqual([says, 0, { result: { ok: false, error: { code: "TOOL_CALL", message: says } }, isError: true }]);
    }
  });

  test("a usage it can't read is refused on stderr, with nothing on stdout", () => {
    const r = toolCall([]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("cuddy __tool-call <workspace folder> <tool> <json arguments>");
  });
});

describe("a harness started outside a run (runless.ts)", () => {
  function workspaceAt(dir: string) {
    mkdirSync(dir, { recursive: true });
    registerWorkspace("app", "/repo/app", { dir, branch: `b-${Math.random().toString(36).slice(2)}`, index: 1, created_at: "2026-01-01T00:00:00.000Z" });
  }

  test("in a workspace here (or a folder inside one): wired, on its own command line, with no launch id and no line typed", async () => {
    workspaceAt(ws.root);
    const inside = join(ws.root, "app");
    mkdirSync(inside);
    for (const id of ["claude", "codex", "pi", "agy"] as const) {
      const { launch, workspace } = await runlessLaunch(HARNESS[id], inside);
      expect(workspace?.dir).toBe(ws.root);
      expect(launch).toEqual(HARNESS[id].sessionArgv({ workspace: ws, launchId: null, trust: "ask", kickoff: false }));
      expect(launch.env).toEqual({});
      expect(launch.unset).toContain("CUDDY_LAUNCH_ID");
    }
    expect(existsSync(join(ws.root, ".cuddy", "claude-settings.json"))).toBe(true);
    expect(existsSync(join(ws.root, ".cuddy", PI_EXTENSION_FILE))).toBe(true);
    expect(existsSync(plugin("plugin.json"))).toBe(true);
  });

  test("agy launched inside a nested <workspace>/<repo>/.git checkout also mirrors its plugin at the repo root, pointing cuddy mcp at ws.root", async () => {
    workspaceAt(ws.root);
    const repo = join(ws.root, "app");
    const sub = join(repo, "src");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    const { launch } = await runlessLaunch(HARNESS.agy, sub);
    expect(launch.unset).toContain("CUDDY_LAUNCH_ID");
    const nestedPlugin = join(repo, AGY_PLUGIN_DIR);
    expect(existsSync(join(nestedPlugin, "plugin.json"))).toBe(true);
    expect(existsSync(join(nestedPlugin, ".gitignore"))).toBe(true);
    const mcp = JSON.parse(readFileSync(join(nestedPlugin, "mcp_config.json"), "utf8")) as { mcpServers: { cuddy: { args: string[] } } };
    expect(mcp.mcpServers.cuddy.args.at(-1)).toBe(ws.root);
  });

  test("anywhere else here: its tools for this process alone, nothing written in the folder, CUDDY_LAUNCH_ID still cleared; with no folder, the bare binary", async () => {
    const elsewhere = tmpDir();
    const { launch, workspace, wiring } = await runlessLaunch(HARNESS.claude, elsewhere);
    // draft-tickets-mcp.test.ts holds each harness's runtime wiring; here, only that the folder is left as it was.
    expect([launch.argv.slice(0, 2), launch.env, workspace, wiring?.wrote]).toEqual([["claude", "--mcp-config"], {}, null, [launch.argv[2]]]);
    expect(launch.unset).toContain("CUDDY_LAUNCH_ID");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect((await runlessLaunch(HARNESS.agy, null)).launch.argv).toEqual(["agy"]);
    expect((await runlessLaunch(HARNESS.claude, null)).launch.argv).toEqual(["claude"]);
  });

  test("the cuddy it calls back is this one", () => {
    expect(mcpServer(ws).command).toBe(cuddyArgv()[0]!);
  });
});
