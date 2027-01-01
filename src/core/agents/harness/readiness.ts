/**
 * Whether a harness's sessions get the cuddy tools, checked end to end on
 * this machine without starting one: its binary (Harness.available); the
 * files `wire` writes, in a scratch workspace folder, read back as the
 * harness reads them (Harness.wiredTools); and the tools themselves,
 * reached the way the harness reaches them. For an MCP harness that is
 * the server its wiring names, spoken to over stdio: `initialize`, then
 * `tools/list`, which must list every tool `cuddy mcp` serves. For pi it
 * is its extension file, loaded with a stand-in of pi's API, every tool
 * registered, and one called through `cuddy __tool-call`.
 *
 * The call is one cuddy refuses before it reads anything (an argument
 * ticket_view doesn't take), so a round trip never opens the ledger: a
 * check that creates or migrates a database is no check.
 *
 * `cuddy doctor` runs it (doctor-facts.ts gatherReadiness, judged by
 * doctor.ts checkReadiness). `cuddy start` doesn't:
 * each check spawns cuddy, seconds a start shouldn't spend, and a stand-in
 * binary in a test would have to be a real one.
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { serverFor } from "../../../mcp/tools";
import type { HarnessId } from "../../harness-id";
import type { Harness, WiredTools } from "../harness";

export interface ReadinessStep {
  step: "binary" | "wiring" | "tools";
  /** null: it couldn't be told (the check itself didn't run). */
  ok: boolean | null;
  detail: string;
}

export interface Readiness {
  harness: HarnessId;
  steps: ReadinessStep[];
}

export interface ReadinessOptions {
  /** The scratch folder's parent (default: the OS's temp folder). */
  tmp?: string;
  /** How long one round trip may take (default 20 s: bun starting cuddy, cold). */
  timeoutMs?: number;
  /** The environment the tools' processes run with, before the wiring's own (default: this process's). */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** The probe's own request ids. */
const INIT_ID = "cuddy-readiness-init";
const LIST_ID = "cuddy-readiness-list";

/** A refusal cuddy gives before reading anything: ticket_view takes no such argument. */
export const PROBE_CALL = { tool: "ticket_view", args: { cuddy_readiness_probe: true } } as const;

/** Run argv with `input` on stdin, to its end or the time limit (when it is killed). One that can't start says why, as its stderr. */
async function runWith(argv: string[], input: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  let proc;
  try {
    proc = Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    return { stdout: "", stderr: `${argv[0]} didn't start: ${(err as Error).message}`, code: null, timedOut: false };
  }
  try {
    proc.stdin.write(input);
    await proc.stdin.end();
  } catch {
    // It ended before reading: what it said on its way out, and its exit, are the answer.
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

const lastLine = (s: string): string => s.trim().split("\n").at(-1) ?? "";

/** Each JSON-RPC message in an MCP server's stdout, by its id. */
function repliesById(stdout: string): Map<unknown, Record<string, unknown>> {
  const out = new Map<unknown, Record<string, unknown>>();
  for (const line of stdout.split("\n")) {
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg && typeof msg === "object" && "id" in msg) out.set(msg.id, msg);
    } catch {
      // Not protocol: a server that prints anything else on stdout fails below, by what it didn't answer.
    }
  }
  return out;
}

/**
 * The MCP server the wiring names, spoken to as a harness does: initialize,
 * the initialized notification, tools/list. Its stdin closes after them,
 * which ends it once it has answered.
 */
async function mcpRoundTrip(server: Extract<WiredTools, { kind: "mcp" }>, expected: readonly string[], o: Required<ReadinessOptions>): Promise<ReadinessStep> {
  const lines = [
    { jsonrpc: "2.0", id: INIT_ID, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cuddy-readiness", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: LIST_ID, method: "tools/list" },
  ];
  const input = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  const r = await runWith([server.command, ...server.args], input, { ...o.env, ...server.env }, o.timeoutMs);
  if (r.timedOut) return { step: "tools", ok: false, detail: `its MCP server didn't answer within ${o.timeoutMs / 1000} s` };
  const replies = repliesById(r.stdout);
  const init = replies.get(INIT_ID)?.result as { serverInfo?: { name?: unknown } } | undefined;
  if (!init) return { step: "tools", ok: false, detail: `its MCP server didn't answer initialize${r.stderr.trim() ? `: ${lastLine(r.stderr)}` : ` (exit ${r.code})`}` };
  const listed = (replies.get(LIST_ID)?.result as { tools?: { name?: unknown }[] } | undefined)?.tools;
  if (!Array.isArray(listed)) return { step: "tools", ok: false, detail: "its MCP server answered initialize but not tools/list" };
  return toolsAgree(listed.map((t) => String(t.name)), expected, `its MCP server (${String(init.serverInfo?.name)}) lists`);
}

/** A tool list against the one `cuddy mcp` serves: the same names, in the same order. */
function toolsAgree(got: readonly string[], expected: readonly string[], says: string): ReadinessStep {
  const missing = expected.filter((n) => !got.includes(n));
  const extra = got.filter((n) => !expected.includes(n));
  if (missing.length === 0 && extra.length === 0) return { step: "tools", ok: true, detail: `${says} all ${expected.length} cuddy tools` };
  const parts = [missing.length > 0 ? `missing ${missing.join(", ")}` : "", extra.length > 0 ? `unknown ${extra.join(", ")}` : ""].filter(Boolean);
  return { step: "tools", ok: false, detail: `${says} ${got.length} tools, not cuddy's ${expected.length}: ${parts.join("; ")}` };
}

/**
 * pi's extension, loaded in a bun of its own with a stand-in of pi's API:
 * `registerTool` collects, `on` takes the handlers, and `exec` runs a
 * command as pi's does (its stdout, stderr and code). Then one tool's
 * `execute` runs, which is a real `cuddy __tool-call`.
 */
const EXTENSION_PROBE = `
import { spawnSync } from "child_process";
const [file, tool, args] = process.argv.slice(-3);
const tools = [];
const events = [];
const pi = {
  registerTool: (t) => tools.push(t),
  on: (event) => events.push(event),
  exec: async (command, argv, options = {}) => {
    const r = spawnSync(command, argv, { cwd: options.cwd, encoding: "utf8", timeout: options.timeout });
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? 1, killed: r.signal !== null };
  },
};
const mod = await import(file);
await mod.default(pi);
let call;
try {
  const found = tools.find((t) => t.name === tool);
  call = found ? { answered: await found.execute("readiness", JSON.parse(args), undefined) } : { missing: true };
} catch (err) {
  call = { refused: String(err && err.message ? err.message : err) };
}
console.log(JSON.stringify({ tools: tools.map((t) => t.name), events, call }));
`;

async function extensionRoundTrip(file: string, expected: readonly string[], o: Required<ReadinessOptions>): Promise<ReadinessStep> {
  const argv = [process.execPath, "-e", EXTENSION_PROBE, file, PROBE_CALL.tool, JSON.stringify(PROBE_CALL.args)];
  const r = await runWith(argv, "", o.env, o.timeoutMs);
  if (r.timedOut) return { step: "tools", ok: false, detail: `its extension didn't load and answer within ${o.timeoutMs / 1000} s` };
  let probe: { tools: string[]; events: string[]; call: { answered?: unknown; refused?: string; missing?: true } };
  try {
    probe = JSON.parse(lastLine(r.stdout));
  } catch {
    return { step: "tools", ok: false, detail: `its extension didn't load: ${lastLine(r.stderr) || `exit ${r.code}`}` };
  }
  const listed = toolsAgree(probe.tools, expected, "its extension registers");
  if (!listed.ok) return listed;
  if (!probe.events.includes("session_start")) return { step: "tools", ok: false, detail: "its extension registers no session_start handler, so pi's session id is never recorded" };
  // The probe's call is one cuddy refuses: an answer is a refusal naming the argument, thrown as pi marks an error.
  const refused = probe.call.refused ?? "";
  if (!refused.includes("cuddy_readiness_probe")) {
    return { step: "tools", ok: false, detail: `its ${PROBE_CALL.tool} didn't get cuddy's answer through cuddy __tool-call: ${refused || JSON.stringify(probe.call)}` };
  }
  return { step: "tools", ok: true, detail: `${listed.detail}, and one answered through cuddy __tool-call` };
}

/** One harness, checked: its binary, its wiring in a scratch folder, and its tools reached through that wiring. */
export async function probeReadiness(harness: Harness, opts: ReadinessOptions = {}): Promise<Readiness> {
  const o: Required<ReadinessOptions> = { tmp: opts.tmp ?? tmpdir(), timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, env: opts.env ?? process.env };
  const steps: ReadinessStep[] = [];
  const available = await harness.available(null);
  steps.push({ step: "binary", ok: available.unchecked ? null : available.ok, detail: available.ok ? `${harness.binary} is available` : (available.why ?? `${harness.binary} isn't available`) });

  const root = mkdtempSync(join(o.tmp, `cuddy-readiness-${harness.id}-`));
  try {
    const ws = { root, machine: null };
    const wiring = await harness.wire(ws);
    if (wiring.skipped.length > 0) {
      steps.push({ step: "wiring", ok: false, detail: `wire left files as they were: ${wiring.skipped.join("; ")}` });
      return { harness: harness.id, steps };
    }
    let tools: WiredTools | null;
    try {
      tools = harness.wiredTools(ws);
    } catch (err) {
      steps.push({ step: "wiring", ok: false, detail: `its wiring can't be read back: ${(err as Error).message}` });
      return { harness: harness.id, steps };
    }
    if (tools === null) {
      steps.push({ step: "wiring", ok: false, detail: "its wiring names no cuddy tools" });
      return { harness: harness.id, steps };
    }
    steps.push({ step: "wiring", ok: true, detail: tools.kind === "mcp" ? `names the cuddy MCP server (${[tools.command, ...tools.args].join(" ")})` : `loads ${tools.file}` });
    const expected = serverFor(root, {}).tools.map((t) => t.name);
    steps.push(tools.kind === "mcp" ? await mcpRoundTrip(tools, expected, o) : await extensionRoundTrip(tools.file, expected, o));
    return { harness: harness.id, steps };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
