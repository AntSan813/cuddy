/**
 * A live session as the Side Panel lists it: its name and where it sits in
 * Herdr, whether cuddy's own tools are wired into it, what the Now strip
 * shows of it, and which session an MCP caller is. Agent sessions come from
 * sessions.ts; unclaimed attachable terminals become plain shells here, so
 * Canvas lists them without the Deck's sessionsOf() ever seeing one.
 *
 * Names and caller matching are pure. A summary is not, through its tool
 * readiness: that reads `/proc` and the disk for cuddy's MCP wiring, bounded
 * and fail-open, because it runs on every `sessions.updated` and must never
 * throw or stall one.
 */
import { existsSync, readdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join, resolve } from "path";
import {
  HOST_AUTH_ROLE,
  isHostAuthTerminal,
  isOrchestratorTerminal,
  orchestratorProjectOf,
  PROJECT_LABEL,
  type Terminal,
  type TerminalBackendId,
  type TerminalFacts,
} from "./agents/terminal";
import { hcAddress } from "./agents/terminal-hc";
import {
  resolveHarnessFeatures,
  type ChromeHarnessStatus,
  type ChromeSessionSummary,
  type ChromeToolReadiness,
  type TranscriptTodo,
} from "./chrome-protocol";
import type { HarnessId } from "./harness-id";
import type { Run } from "./ledger/runs";
import { sessionLineageFields, type TicketLineage } from "./lineage";
import { orchestratorDisplayName } from "./orchestrator";
import { holdOf, isRawCommandTitle, sessionBackend, type Session } from "./sessions";
import type { Todo, TodoItem } from "./transcripts/reader";
import { workspaceHolding } from "./workspaces";

const GENERIC_TERMINAL_TITLES = new Set([
  "agy",
  "antigravity",
  "claude",
  "claude-code",
  "codex",
  "pi",
  "zsh",
  "bash",
  "sh",
  "fish",
  "node",
  "bun",
  "vim",
  "nvim",
]);

function cleanSessionTitle(
  raw: string | null | undefined,
  opts?: { checkRawCommand?: boolean; fgArgv?: readonly string[] | null },
): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^(?:[\u2700-\u27bf\u2800-\u28ff●○•·✦✧✳✴✶✷✸✹✺✻✼✽✾✿]+)\s+/, "")
    .trim();
  if (!cleaned) return null;
  if (/^(?:\/|~\/|~\\)/.test(cleaned)) return null;
  if (/^[\w.-]+@[\w.-]+:/.test(cleaned)) return null;
  if (GENERIC_TERMINAL_TITLES.has(cleaned.toLowerCase())) return null;
  if (opts?.checkRawCommand && isRawCommandTitle(cleaned, opts.fgArgv)) return null;
  return cleaned;
}

function normalizeNameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isGenericTabName(tab: string): boolean {
  return /^(?:tab\s*\d+|\d+|main|shell|terminal)$/i.test(tab.trim());
}

function isGenericSpaceName(space: string): boolean {
  return /^(?:~|main|shells?|sessions?|host auth|default)$/i.test(space.trim());
}

/** Resolve a clear human-readable session name and Herdr space/tab location (`labels.where`). */
export function resolveSessionName(s: Session): { name: string | null; where: string | null } {
  const where = s.terminal?.labels.where?.trim() || null;
  if (isOrchestratorTerminal(s.terminal)) {
    const proj = orchestratorProjectOf(s.terminal);
    return { name: proj ? orchestratorDisplayName(proj) : "Orchestrator", where };
  }

  let rawTab: string | null = null;
  if (where) {
    const slash = where.indexOf(" / ");
    rawTab = slash !== -1 ? where.slice(slash + 3).trim() : where;
  }
  const tab = rawTab && !isGenericTabName(rawTab) ? rawTab : null;
  const explicit = s.terminal?.name?.trim() || null;
  const title =
    cleanSessionTitle(s.terminal?.title, { checkRawCommand: true, fgArgv: s.terminal?.foreground?.argv }) ??
    cleanSessionTitle(s.chat?.title);

  if (explicit) {
    if (title) {
      const nTitle = normalizeNameKey(title);
      const nExp = normalizeNameKey(explicit);
      if (nExp && nTitle.includes(nExp)) return { name: title, where };
    }
    return { name: explicit, where };
  }

  if (tab && title) {
    const nTab = normalizeNameKey(tab);
    const nTitle = normalizeNameKey(title);
    if (nTitle === nTab) return { name: tab, where };
    if (nTab && nTitle.includes(nTab)) return { name: title, where };
    return { name: `${tab} — ${title}`, where };
  }

  // Keep ticket slugs out of the session's own name — the Side Panel shows `ticketSlug` as a dedicated badge.
  const ticketFallback = s.ticket?.title?.trim() || null;
  return { name: tab ?? title ?? ticketFallback ?? rawTab ?? null, where };
}

const GENERIC_SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "csh", "tcsh"]);

function cleanShellTitle(raw: string | null | undefined, fgArgv?: readonly string[] | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^(?:[\u2700-\u27bf\u2800-\u28ff●○•·✦✧✳✴✶✷✸✹✺✻✼✽✾✿]+)\s+/, "")
    .trim();
  if (!cleaned) return null;
  if (/^(?:\/|~\/|~\\)/.test(cleaned)) return null;
  if (/^[\w.-]+@[\w.-]+:/.test(cleaned)) return null;
  if (GENERIC_SHELL_NAMES.has(cleaned.toLowerCase())) return null;
  if (isRawCommandTitle(cleaned, fgArgv)) return null;
  return cleaned;
}

/** Resolve a readable title and space/tab location for a plain shell terminal. */
export function resolvePlainShellName(t: TerminalFacts): { name: string; where: string | null } {
  const where = t.labels.where?.trim() || null;
  let rawSpace: string | null = null;
  let rawTab: string | null = null;
  if (where) {
    const slash = where.indexOf(" / ");
    if (slash !== -1) {
      rawSpace = where.slice(0, slash).trim() || null;
      rawTab = where.slice(slash + 3).trim() || null;
    } else {
      rawTab = where;
    }
  }
  const space = rawSpace && !isGenericSpaceName(rawSpace) ? rawSpace : null;
  const tab = rawTab && !isGenericTabName(rawTab) ? rawTab : null;
  const explicit = t.name?.trim() || null;
  const title = cleanShellTitle(t.title, t.foreground?.argv);
  const fg = t.foreground?.name?.trim() || null;

  if (isHostAuthTerminal(t)) {
    return { name: tab ?? explicit ?? title ?? "Host login", where };
  }
  if (explicit) {
    return { name: explicit, where };
  }
  if (tab && title) {
    const nTab = normalizeNameKey(tab);
    const nTitle = normalizeNameKey(title);
    if (nTitle === nTab) return { name: tab, where };
    if (nTab && nTitle.includes(nTab)) return { name: title, where };
    return { name: `${tab} — ${title}`, where };
  }
  if (tab) return { name: tab, where };
  if (title) return { name: title, where };
  if (space) return { name: space, where };
  return { name: fg ?? "shell", where };
}

/** Map an unclaimed live attachable terminal to a Canvas plain-shell summary (never included in Deck's `sessionsOf()`). */
export function summarizePlainShell(
  t: TerminalFacts,
  backendId: TerminalBackendId,
  machineLabel: string,
  backend?: Terminal,
): ChromeSessionSummary {
  const addr = hcAddress(t.ref);
  const canAttach = backend ? Boolean(backend.can.attach && backend.attach) : false;
  const controllable = t.state === "live" && canAttach;
  const terminalAddress = canAttach || (backendId === "tmux" && t.state === "live") ? addr : null;
  const { name, where } = resolvePlainShellName(t);
  return {
    key: `${backendId}:${addr}`,
    target: addr,
    backend: backendId,
    kind: "shell",
    isHome: t.ref.machine === null,
    terminalAddress,
    hcAddress: backendId === "hc" ? terminalAddress : null,
    name,
    where,
    role: isHostAuthTerminal(t) ? HOST_AUTH_ROLE : null,
    project: t.labels[PROJECT_LABEL]?.trim() || null,
    harness: "shell",
    machine: machineLabel,
    folder: t.cwd,
    ticketSlug: null,
    ticketTitle: null,
    status: t.status,
    blockedKind: t.blockedKind,
    message: t.message,
    controllable,
    reachable: true,
    harnessStatus: "off",
    toolReadiness: "shell",
    ...liveStatusOf(t, null),
  };
}

/** Whether a run is untracked ("off"), adopted ad-hoc ("adopted"), or workspace-managed ("workspace"). */
export function harnessStatusOf(run: Pick<Run, "workspace_uid"> | null | undefined): ChromeHarnessStatus {
  if (!run) return "off";
  return run.workspace_uid !== null ? "workspace" : "adopted";
}

const namesUs = (s: string): boolean => s.includes("cuddy");

/** True when `argv` looks like a `cuddy mcp` server invocation. */
export function isCuddyMcpArgv(argv: readonly string[]): boolean {
  const mcpIdx = argv.indexOf("mcp");
  if (mcpIdx <= 0) return false;
  return argv.slice(0, mcpIdx).some((part) => {
    const base = basename(part);
    return base === "cuddy" || base === "cuddy.js" || (namesUs(part) && (base === "index.ts" || base === "index.js"));
  });
}

const isPiCuddyExtension = (s: string): boolean =>
  namesUs(s) || s.includes("pi-extension") || s.includes("pi-ext-") || s.includes("/runtime/pi-");

/** True when a harness command line carries explicit cuddy MCP or extension wiring flags. */
export function argvHasCuddyWiring(argv: readonly string[] | undefined): boolean {
  if (!argv || argv.length === 0) return false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === "--mcp-config" && typeof next === "string" && (namesUs(next) || next.includes("/runtime/mcp-"))) return true;
    if (arg.startsWith("--mcp-config=") && (namesUs(arg) || arg.includes("/runtime/mcp-"))) return true;
    if (arg.startsWith("mcp_servers.cuddy=")) return true;
    if ((arg === "-e" || arg === "--extension") && typeof next === "string" && isPiCuddyExtension(next)) return true;
    if (arg.startsWith("--extension=") && isPiCuddyExtension(arg)) return true;
  }
  return isCuddyMcpArgv(argv);
}

const MAX_PROC_THREADS = 128;
const MAX_PROC_VISITED = 64;

/** Fast, fail-open Linux `/proc` check for a `cuddy mcp` descendant under `rootPid` across all threads (bounded BFS, no subprocesses). */
export function hasCuddyMcpChildProc(rootPid: number, procRoot = "/proc"): boolean {
  if ((procRoot === "/proc" && process.platform !== "linux") || !Number.isInteger(rootPid) || rootPid <= 1) return false;
  try {
    const visited = new Set<number>([rootPid]);
    const queue: { pid: number; depth: number }[] = [{ pid: rootPid, depth: 0 }];
    while (queue.length > 0 && visited.size <= MAX_PROC_VISITED) {
      const current = queue.shift()!;
      if (current.depth >= 2) continue;
      let tids: string[];
      try {
        tids = readdirSync(join(procRoot, String(current.pid), "task"))
          .filter((t) => /^\d+$/.test(t))
          .slice(0, MAX_PROC_THREADS);
      } catch {
        continue;
      }
      for (const tid of tids) {
        if (visited.size > MAX_PROC_VISITED) break;
        let raw: string;
        try {
          raw = readFileSync(join(procRoot, String(current.pid), "task", tid, "children"), "utf8").trim();
        } catch {
          continue;
        }
        if (!raw) continue;
        for (const token of raw.split(/\s+/)) {
          if (visited.size > MAX_PROC_VISITED) break;
          const child = Number(token);
          if (!Number.isInteger(child) || child <= 1 || visited.has(child)) continue;
          visited.add(child);
          try {
            const cmd = readFileSync(join(procRoot, String(child), "cmdline"), "utf8").split("\0").filter(Boolean);
            if (isCuddyMcpArgv(cmd)) return true;
          } catch {
            // Process may have exited between reads.
          }
          queue.push({ pid: child, depth: current.depth + 1 });
        }
      }
    }
  } catch {
    // Fail open: readiness inspection must never throw or block sessions.updated.
  }
  return false;
}

const AGY_PLUGIN_MCP_REL = join(".agents", "plugins", "cuddy", "mcp_config.json");

function hasAgyCuddyPlugin(folder: string, checkExists: (path: string) => boolean): boolean {
  const start = resolve(folder);
  const home = resolve(homedir());
  const pluginIn = (dir: string): boolean => checkExists(join(dir, AGY_PLUGIN_MCP_REL));
  let cur = start;
  for (let depth = 0; depth < 32; depth++) {
    if (cur === home && start !== home) break;
    if (pluginIn(cur)) return true;
    if (checkExists(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    const wsDir = workspaceHolding(folder)?.dir;
    if (wsDir && pluginIn(wsDir)) return true;
  } catch {
    // Fail open when cuddy.db is unavailable in pure unit tests or before init.
  }
  return false;
}

export interface ToolReadinessInput {
  kind: "agent" | "shell";
  harness?: HarnessId | "shell";
  run?: Pick<Run, "launch_id" | "workspace_uid"> | null;
  terminal?: Pick<TerminalFacts, "foreground" | "labels" | "cwd" | "ref" | "pid" | "foregroundPid"> | null;
  folder?: string | null;
}

export interface ToolReadinessProbes {
  exists?: (path: string) => boolean;
  hasCuddyMcpChild?: (pid: number) => boolean;
}

/**
 * Inspect whether a session is a plain shell ("shell"), has native cuddy
 * MCP/extension tools wired ("native"), or falls back to CLI ("cli").
 * Pure, fast, and fail-open: never throws or blocks `sessions.updated`.
 */
export function inspectToolReadiness(input: ToolReadinessInput, probes: ToolReadinessProbes = {}): ChromeToolReadiness {
  try {
    if (input.kind === "shell" || input.harness === "shell") return "shell";
    if (input.run?.launch_id != null) return "native";
    if (isOrchestratorTerminal(input.terminal as TerminalFacts | null)) return "native";
    if (argvHasCuddyWiring(input.terminal?.foreground?.argv)) return "native";
    const isHome = input.terminal ? input.terminal.ref.machine === null : true;
    const folder = input.folder ?? input.terminal?.cwd ?? null;
    if (isHome && input.harness === "agy" && folder) {
      const checkExists = probes.exists ?? existsSync;
      if (hasAgyCuddyPlugin(folder, checkExists)) return "native";
    }
    const pid = input.terminal?.foregroundPid ?? input.terminal?.pid ?? null;
    if (isHome && pid !== null) {
      const checkChild = probes.hasCuddyMcpChild ?? hasCuddyMcpChildProc;
      if (checkChild(pid)) return "native";
    }
    return "cli";
  } catch {
    return input.kind === "shell" || input.harness === "shell" ? "shell" : "cli";
  }
}

const TODO_STATUS: Readonly<Record<TodoItem["state"], TranscriptTodo["status"]>> = { done: "completed", current: "in_progress", waiting: "pending" };

/**
 * What the Now strip shows of a session beyond its state: when that last
 * changed, what it is doing (hc's message, else its to-do list's current
 * step), its turns, and its own to-do list, from its terminal and transcript.
 */
function liveStatusOf(
  t: TerminalFacts | null,
  todo: Todo | null,
): Pick<ChromeSessionSummary, "statusAt" | "statusMessage" | "turnCount" | "transcriptTodos"> {
  const items = todo?.items ?? [];
  return {
    statusAt: t?.statusAt ?? null,
    statusMessage: t?.message?.trim() || todo?.current?.trim() || null,
    turnCount: t ? t.turn : null,
    ...(items.length > 0 ? { transcriptTodos: items.map((i) => ({ content: i.text, status: TODO_STATUS[i.state] })) } : {}),
  };
}

/** Map a cuddy Session to the compact summary shown in the Chrome Side Panel. */
export function summarizeSession(
  s: Session,
  machineLabel: string,
  backends?: Partial<Record<TerminalBackendId, Terminal>>,
  lineage?: TicketLineage | null,
): ChromeSessionSummary {
  const backendId: TerminalBackendId = sessionBackend(s);
  const backend = backends?.[backendId];
  const hasLiveTerminal = Boolean(s.terminal && s.terminal.state === "live" && s.reach !== "out-of-reach");
  const canAttach = backend ? Boolean(backend.can.attach && backend.attach) : holdOf(s) === "herdr";
  const controllable = hasLiveTerminal && canAttach;
  const terminalAddress = s.terminal && (canAttach || (backendId === "tmux" && hasLiveTerminal)) ? hcAddress(s.terminal.ref) : null;
  const addr = backendId === "hc" ? terminalAddress : null;
  // Prefer the unique terminal address when controllable so two sessions on one ticket never collide on `/chrome/terminal/<target>`.
  const target = terminalAddress ?? (s.run ? String(s.run.id) : s.ticket?.slug ?? s.key);
  const { name, where } = resolveSessionName(s);
  const role = isOrchestratorTerminal(s.terminal) ? "orchestrator" : null;
  const project = orchestratorProjectOf(s.terminal) ?? s.project ?? s.ticket?.project ?? null;
  return {
    key: s.key,
    target,
    backend: backendId,
    kind: "agent",
    isHome: s.machine === null,
    terminalAddress,
    hcAddress: addr,
    name,
    where,
    role,
    project,
    harness: s.harness,
    machine: machineLabel,
    folder: s.folder,
    ticketSlug: s.ticket?.slug ?? null,
    ticketTitle: s.ticket?.title ?? null,
    status: s.terminal?.status ?? "unknown",
    blockedKind: s.terminal?.blockedKind ?? null,
    message: s.terminal?.message ?? null,
    controllable,
    reachable: s.reach === "reachable",
    harnessStatus: harnessStatusOf(s.run),
    ...(s.run !== null ? { features: resolveHarnessFeatures(s.run.features_json, { isDraft: Boolean(s.ticket?.draft) }) } : {}),
    toolReadiness: inspectToolReadiness({ kind: "agent", harness: s.harness, run: s.run, terminal: s.terminal, folder: s.folder }),
    ...liveStatusOf(s.terminal, s.chat?.todo ?? null),
    ...sessionLineageFields(lineage ?? null),
  };
}

/** Match an MCP caller (`runId`, `hcAddress`, or `folder`) to a live session key. */
export function matchCallerSession(
  sessions: readonly ChromeSessionSummary[],
  caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
): ChromeSessionSummary | null {
  if (!caller || typeof caller !== "object") return null;
  const sessionKey = typeof caller.sessionKey === "string" ? caller.sessionKey : null;
  const runId = typeof caller.runId === "number" && Number.isSafeInteger(caller.runId) ? caller.runId : null;
  const hcTerminalId = typeof caller.hcTerminalId === "string" ? caller.hcTerminalId : null;
  const folder = typeof caller.folder === "string" ? caller.folder : null;
  if (sessionKey) {
    const exact = sessions.find(
      (s) =>
        s.key === sessionKey ||
        s.target === sessionKey ||
        (s.hcAddress !== null && (s.hcAddress === sessionKey || `hc:${s.hcAddress}` === sessionKey)) ||
        (s.terminalAddress !== null && (s.terminalAddress === sessionKey || `${s.backend}:${s.terminalAddress}` === sessionKey)),
    );
    if (exact) return exact;
  }
  if (runId !== null) {
    const byRun = sessions.find((s) => s.key === `run:${runId}`);
    if (byRun) return byRun;
  }
  if (hcTerminalId) {
    const byHc = sessions.find((s) => s.hcAddress === hcTerminalId || s.key === `hc:${hcTerminalId}`);
    if (byHc) return byHc;
  }
  if (folder) {
    const inFolder = sessions.filter((s) => s.folder === folder && s.controllable);
    if (inFolder.length === 1) return inFolder[0];
  }
  return null;
}

/** How an agent's pointer, notes and replies name the session they came from. */
export function sessionAgentLabel(session: ChromeSessionSummary): string {
  return session.role === "orchestrator" && session.project
    ? orchestratorDisplayName(session.project)
    : session.ticketSlug
      ? `${session.harness} · ${session.ticketSlug}`
      : session.hcAddress
        ? `${session.harness} · ${session.hcAddress}`
        : session.harness;
}
