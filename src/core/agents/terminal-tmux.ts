/**
 * The reduced tmux backend of the Terminal contract, for a
 * machine without hc. It is v1's topology over v1's helpers (core/tmux.ts):
 * each run owns the session `cuddy-<id>` and runs in its window `<id>`.
 *
 * What it can't do: report status (it's always "unknown"; under tmux, status
 * comes from harness hooks), reach another machine, or stream events.
 *
 * The program is typed into the window's shell as `exec env -u <name>… --
 * <argv> || exit`, so it gets the person's own shell environment (as v1
 * launched agents), less what the launch unsets, and then *is* the pane's
 * process. Each word is quoted, and env
 * runs the first as the program after `--`, where neither env nor the
 * shell's exec can read it as an option (bash's exec would take `-c`). A
 * program env can't find ends the pane with 127; and since an interactive
 * shell outlives an exec that failed, `|| exit` ends it with exec's status
 * rather than leave a live shell no program runs in. With remain-on-exit
 * on, the pane outlives the program, dead and holding its exit status and
 * screen, which is how a run reads finished. The run's labels and launch
 * folder live in the window's `@cuddy` option.
 */
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "fs";
import { basename, join } from "path";
import { CuddyError } from "../../ui";
import { envAssignments, shellQuote } from "../shell-line";
import {
  allPanes,
  capturePaneByTarget,
  defaultRunner,
  ensureSession,
  isTmuxInstalled,
  killPane,
  killSession,
  newWindow,
  sendKeys,
  sessionExists,
  setPaneOption,
  setWindowOption,
  ticketSession,
  type TmuxRunner,
} from "../tmux";
import {
  carriesLabels,
  onMachine,
  PROJECT_LABEL,
  requireProgram,
  terminalGone,
  type Machine,
  type RunSpec,
  type Terminal,
  type TerminalFacts,
  type TerminalRef,
} from "./terminal";

export interface TmuxTerminalOptions {
  /** Runs tmux (default: `tmux` on PATH). */
  runner?: TmuxRunner;
  /** How long kill waits after its SIGHUP, and again after its SIGTERM, before a stronger signal (default 2 s). */
  killGraceMs?: number;
  /** Optional foreground-process inspector seam for tests; defaults to `/proc` on Linux and `ps` on macOS/other POSIX. */
  inspectForeground?: (panePid: number, paneTty: string | null) => PaneForeground | null;
}

/** Foreground process facts read from Linux `/proc` or macOS `ps` for a tmux pane. */
export interface PaneForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string | null;
}

/** What cuddy keeps on a run's pane (or legacy window). */
interface RunMeta {
  cwd: string;
  labels: Record<string, string>;
  paneId?: string;
}

interface PaneEntry {
  facts: TerminalFacts;
  paneId: string;
  session: string;
  window: string;
  isCuddyRun: boolean;
  rawLabelsJson: string;
}

const META_OPTION = "@cuddy";
const PROJECT_OPTION = "@cuddy_project";
const LABELS_OPTION = "@cuddy_labels";

const KILL_GRACE_MS = 2_000;
// After SIGKILL, only the kernel is left to finish: a process past this is stuck, not slow.
const KILLED_WAIT_MS = 2_000;
const POLL_MS = 25;

const PANE_FIELDS = [
  "#{pane_id}",
  "#{session_name}",
  "#{window_name}",
  "#{pane_pid}",
  "#{pane_dead}",
  "#{pane_dead_status}",
  "#{pane_current_path}",
  "#{pane_current_command}",
  "#{pane_tty}",
  `#{${META_OPTION}}`,
  `#{${PROJECT_OPTION}}`,
  `#{${LABELS_OPTION}}`,
  "#{pane_title}",
];

const TMUX_PANE_ID = /^%\d+$/;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "env", "login"]);

const isPaneId = (id: string): boolean => TMUX_PANE_ID.test(id);

// ── Pure ────────────────────────────────────────────────────────────────────

/** A run's id: its name (or a fresh one) in the characters a tmux target can hold. */
export function runId(name: string | undefined): string {
  return (name ?? `run-${randomUUID().slice(0, 8)}`).replace(/[^a-zA-Z0-9_-]/g, "-");
}

/** The line typed into the run's window: its program replaces the shell, with its environment; if it can't, the shell ends. */
export function execLine(spec: Pick<RunSpec, "argv" | "env" | "unset">): string {
  const unset = (spec.unset ?? []).map((name) => `-u ${shellQuote(name)} `).join("");
  const env = spec.env && Object.keys(spec.env).length ? `${envAssignments(spec.env)} ` : "";
  return `exec env ${unset}-- ${env}${spec.argv.map(shellQuote).join(" ")} || exit`;
}

/** Map a label key (`cuddy.project`, `where`, ...) to a valid tmux user option without colliding with `@cuddy_labels`. */
export function tmuxLabelOption(key: string): string {
  if (key === PROJECT_LABEL) return PROJECT_OPTION;
  const bare = key.replace(/^cuddy\./, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `@cuddy_lbl_${bare || "label"}`;
}

function parseLabelsJson(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** One `list-windows` row (FIELDS) as a run's facts, or null for a window cuddy didn't start. */
export function factsFromWindow([session, window, pid, dead, deadStatus, meta]: string[]): TerminalFacts | null {
  if (session !== ticketSession(window) || !meta) return null;
  let run: RunMeta;
  try {
    run = JSON.parse(meta) as RunMeta;
  } catch {
    return null;
  }
  const finished = dead === "1";
  return {
    ref: { machine: null, id: window },
    state: finished ? "finished" : "live",
    status: "unknown",
    blockedKind: null,
    message: null,
    statusAt: null,
    app: null,
    turn: 0,
    pid: !finished && pid ? Number(pid) : null,
    foregroundPid: null,
    foreground: null,
    startedAt: null,
    cwd: run.cwd,
    labels: run.labels,
    // Empty when a signal ended it.
    exitCode: finished && deadStatus !== "" ? Number(deadStatus) : null,
    // tmux keeps an exit status but not why, nor which signal, nor when.
    exitReason: null,
    exitSignal: null,
    finishedAt: null,
  };
}

/** One `list-panes` row (PANE_FIELDS) as a pane entry (cuddy run pane OR discovered user pane), or null when skipped. */
export function factsFromPane(
  row: readonly string[],
  inspect?: (panePid: number, paneTty: string | null) => PaneForeground | null,
  opts?: { cuddyClaimed?: boolean },
): PaneEntry | null {
  const [paneId = "", session = "", window = "", rawPid = "", dead = "", deadStatus = "", panePath = "", paneCommand = "", paneTty = "", meta = "", projectOpt = "", labelsJson = "", paneTitle = ""] = row;
  const finished = dead === "1";
  const pid = !finished && rawPid && /^\d+$/.test(rawPid) ? Number(rawPid) : null;
  const extraLabels = parseLabelsJson(labelsJson);
  const projectLabel = projectOpt.trim();

  const inspectLive = (): PaneForeground | null => {
    if (finished || pid === null) return null;
    try {
      return inspect?.(pid, paneTty || null) ?? null;
    } catch {
      return null;
    }
  };

  if (session === ticketSession(window) && meta) {
    let run: RunMeta;
    try {
      run = JSON.parse(meta) as RunMeta;
    } catch {
      return null;
    }
    // Only the pane that owns the run (by explicit paneId, or first pane for legacy window-scoped @cuddy) is the cuddy run;
    // any split sibling pane in the same window falls through as a normal `%id` user pane.
    const ownsRun = run.paneId ? run.paneId === paneId : !opts?.cuddyClaimed;
    if (ownsRun) {
      const labels: Record<string, string> = { ...run.labels, ...extraLabels };
      if (projectLabel) labels[PROJECT_LABEL] = projectLabel;
      const fg = inspectLive();
      const fallbackFg = !fg && !finished && paneCommand.trim() ? { name: paneCommand.trim(), argv: [paneCommand.trim()] } : null;
      return {
        paneId,
        session,
        window,
        isCuddyRun: true,
        rawLabelsJson: labelsJson,
        facts: {
          ref: { machine: null, id: window },
          state: finished ? "finished" : "live",
          status: "unknown",
          blockedKind: null,
          message: null,
          statusAt: null,
          app: null,
          turn: 0,
          pid,
          foregroundPid: fg?.pid ?? null,
          foreground: fg ? { name: fg.name, argv: fg.argv } : fallbackFg,
          startedAt: null,
          cwd: run.cwd,
          labels,
          exitCode: finished && deadStatus !== "" ? Number(deadStatus) : null,
          exitReason: null,
          exitSignal: null,
          finishedAt: null,
        },
      };
    }
  }

  // Skip cuddy's internal placeholder window and dead non-cuddy panes.
  if (session.startsWith("cuddy-") && window === "_cuddy") return null;
  if (finished || !isPaneId(paneId)) return null;

  const fg = inspectLive();
  const cmd = paneCommand.trim();
  const foreground = fg ? { name: fg.name, argv: fg.argv } : cmd ? { name: cmd, argv: [cmd] } : null;
  const labels: Record<string, string> = { ...extraLabels };
  if (projectLabel) labels[PROJECT_LABEL] = projectLabel;
  if (!labels.where && (session || window)) labels.where = session && window ? `${session} / ${window}` : session || window;
  const title = paneTitle.trim() || undefined;
  return {
    paneId,
    session,
    window,
    isCuddyRun: false,
    rawLabelsJson: labelsJson,
    facts: {
      ref: { machine: null, id: paneId },
      state: "live",
      status: "unknown",
      blockedKind: null,
      message: null,
      statusAt: null,
      app: null,
      turn: 0,
      pid,
      foregroundPid: fg?.pid ?? null,
      foreground,
      startedAt: null,
      cwd: fg?.cwd || panePath || "",
      labels,
      ...(title ? { title } : {}),
      exitCode: null,
      exitReason: null,
      exitSignal: null,
      finishedAt: null,
    },
  };
}

/** A /proc/<pid>/stat line's state, process group and session. Its command name, in parentheses, may hold anything, so it is read past the last ")". */
export function statFields(stat: string): { state: string; pgid: number; sid: number } | null {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  // state ppid pgrp session …
  const [state, , pgrp, session] = stat.slice(close + 2).split(" ");
  return state && pgrp && session ? { state, pgid: Number(pgrp), sid: Number(session) } : null;
}

/** Full /proc/<pid>/stat fields needed for foreground process-group inspection on Linux. */
export function parseProcStat(
  stat: string,
): { pid: number; comm: string; state: string; ppid: number; pgid: number; sid: number; tpgid: number } | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open === -1 || close <= open) return null;
  const pid = Number(stat.slice(0, open).trim());
  const comm = stat.slice(open + 1, close);
  const rest = stat.slice(close + 2).split(" ");
  // state ppid pgrp session tty_nr tpgid …
  const [state, ppid, pgrp, session, , tpgid] = rest;
  if (!Number.isSafeInteger(pid) || !state || !ppid || !pgrp || !session || tpgid === undefined) return null;
  return {
    pid,
    comm,
    state,
    ppid: Number(ppid),
    pgid: Number(pgrp),
    sid: Number(session),
    tpgid: Number(tpgid),
  };
}

/** Parse a Linux `/proc/<pid>/cmdline` buffer (NUL-separated argv). */
export function parseProcCmdline(raw: string): string[] {
  if (!raw) return [];
  const parts = raw.split("\0");
  while (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return parts;
}

const isLiveState = (state: string): boolean => state !== "Z" && state !== "X";
const baseCommand = (word: string): string => basename(word).replace(/^-/, "");

/** Per-pass cache for fallback `/proc` scans inside `makeForegroundInspector()`. */
export interface ProcScanCache {
  allStats: ReturnType<typeof parseProcStat>[] | null;
}

/**
 * Linux `/proc` foreground process inspection for a tmux pane pid:
 * reads `tpgid` from `/proc/<panePid>/stat`, inspects the foreground process
 * group leader's `/proc/<fg>/cmdline` + `/proc/<fg>/cwd`, stepping past shell
 * wrappers (`sh`/`bash`/`zsh`/`env`) only into children in the same foreground
 * process group so a harness's own child MCP servers are never mistaken for the
 * foreground program. Fails open (returns null) if `/proc` is unavailable.
 */
export function inspectProcForeground(
  panePid: number,
  procRoot = "/proc",
  cache: ProcScanCache = { allStats: null },
): PaneForeground | null {
  const readStat = (pid: number) => {
    try {
      return parseProcStat(readFileSync(join(procRoot, String(pid), "stat"), "utf8"));
    } catch {
      return null;
    }
  };
  const readCmdline = (pid: number): string[] => {
    try {
      return parseProcCmdline(readFileSync(join(procRoot, String(pid), "cmdline"), "utf8"));
    } catch {
      return [];
    }
  };
  const readCwd = (pid: number): string | null => {
    try {
      return readlinkSync(join(procRoot, String(pid), "cwd"));
    } catch {
      return null;
    }
  };

  const scanAll = () => {
    if (cache.allStats !== null) return cache.allStats;
    try {
      cache.allStats = readdirSync(procRoot)
        .filter((e) => /^\d+$/.test(e))
        .map((e) => readStat(Number(e)));
    } catch {
      cache.allStats = [];
    }
    return cache.allStats;
  };

  const childrenOf = (pid: number): number[] => {
    const taskDir = join(procRoot, String(pid), "task");
    try {
      const tids = readdirSync(taskDir);
      const kids = new Set<number>();
      let readAny = false;
      for (const tid of tids) {
        if (!/^\d+$/.test(tid)) continue;
        try {
          const raw = readFileSync(join(taskDir, tid, "children"), "utf8").trim();
          readAny = true;
          if (!raw) continue;
          for (const token of raw.split(/\s+/)) {
            const n = Number(token);
            if (Number.isSafeInteger(n)) kids.add(n);
          }
        } catch {
          // Thread may have exited or kernel lacks CONFIG_PROC_CHILDREN.
        }
      }
      // Return immediately (including [] for an idle shell) once children files were readable;
      // only fall back to scanning all of procRoot when `children` is unavailable.
      if (readAny) return [...kids];
    } catch {
      // Fall back to scanning procRoot when task/<tid>/children isn't readable.
    }
    return scanAll()
      .filter((s): s is NonNullable<typeof s> => s !== null && s.ppid === pid && isLiveState(s.state))
      .map((s) => s.pid);
  };

  const pane = readStat(panePid);
  if (!pane || !isLiveState(pane.state)) return null;

  let fgPid = panePid;
  if (pane.tpgid > 0) {
    const leader = readStat(pane.tpgid);
    if (leader && isLiveState(leader.state)) {
      fgPid = leader.pid;
    } else {
      const members = scanAll()
        .filter((s): s is NonNullable<typeof s> => s !== null && s.pgid === pane.tpgid && isLiveState(s.state))
        .sort((a, b) => a.pid - b.pid);
      if (members.length > 0) fgPid = members[0]!.pid;
    }
  }

  for (let depth = 0; depth < 4; depth++) {
    const cur = readStat(fgPid);
    if (!cur || !isLiveState(cur.state)) break;
    const curArgv = readCmdline(fgPid);
    const curName = curArgv[0] ? baseCommand(curArgv[0]) : cur.comm;
    if (!SHELL_WRAPPERS.has(curName)) break;
    const kids = childrenOf(fgPid)
      .map(readStat)
      .filter((s): s is NonNullable<typeof s> => s !== null && isLiveState(s.state) && (pane.tpgid <= 0 || s.pgid === pane.tpgid));
    if (kids.length === 0) break;
    const nonShell = kids.find((k) => {
      const a = readCmdline(k.pid);
      return !SHELL_WRAPPERS.has(a[0] ? baseCommand(a[0]) : k.comm);
    });
    fgPid = (nonShell ?? kids[0]!).pid;
  }

  const finalStat = readStat(fgPid);
  const argv = readCmdline(fgPid);
  const name = (argv[0] ? baseCommand(argv[0]) : null) || finalStat?.comm || "";
  if (!name) return null;
  return {
    pid: fgPid,
    name,
    argv: argv.length > 0 ? argv : [name],
    cwd: readCwd(fgPid),
  };
}

/** One process row parsed from `ps -axww -o pid=,ppid=,pgid=,tpgid=,tty=,stat=,args=` (macOS / POSIX fallback). */
export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  tty: string;
  stat: string;
  args: string;
}

const PS_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(.*)$/;

/** Parse `ps -axww -o pid=,ppid=,pgid=,tpgid=,tty=,stat=,args=` output into structured rows. */
export function parsePsTable(stdout: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = PS_ROW_RE.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      tpgid: Number(m[4]),
      tty: m[5]!,
      stat: m[6]!,
      args: m[7]!.trim(),
    });
  }
  return rows;
}

const ttyMatches = (psTty: string, paneTty: string): boolean => {
  const bare = paneTty.replace(/^\/dev\//, "");
  return psTty === bare || `tty${psTty}` === bare;
};

const isPsLive = (row: PsRow): boolean => !row.stat.includes("Z") && !row.stat.includes("X");

/** Select a tmux pane's foreground process from a `ps` snapshot (works on macOS and Linux alike). */
export function selectPsForeground(rows: readonly PsRow[], panePid: number | null, paneTty: string | null): PaneForeground | null {
  const paneRow = panePid !== null ? (rows.find((r) => r.pid === panePid) ?? null) : null;
  const tpgid = paneRow && paneRow.tpgid > 0 ? paneRow.tpgid : null;
  let fg: PsRow | null = null;
  if (tpgid !== null) {
    fg = rows.find((r) => r.pid === tpgid && isPsLive(r)) ?? rows.find((r) => r.pgid === tpgid && isPsLive(r)) ?? paneRow;
  } else if (paneTty) {
    fg = rows.find((r) => ttyMatches(r.tty, paneTty) && r.stat.includes("+") && isPsLive(r)) ?? paneRow;
  } else {
    fg = paneRow;
  }
  if (!fg || !isPsLive(fg)) return null;

  for (let depth = 0; depth < 4; depth++) {
    const argv = fg.args.split(/\s+/).filter(Boolean);
    const curName = argv[0] ? baseCommand(argv[0]) : "";
    if (!SHELL_WRAPPERS.has(curName)) break;
    const kids = rows.filter(
      (r) =>
        r.ppid === fg!.pid &&
        isPsLive(r) &&
        (tpgid !== null ? r.pgid === tpgid : paneTty ? ttyMatches(r.tty, paneTty) && r.stat.includes("+") : true),
    );
    if (kids.length === 0) break;
    const nonShell = kids.find((k) => {
      const a = k.args.split(/\s+/).filter(Boolean);
      return !SHELL_WRAPPERS.has(a[0] ? baseCommand(a[0]) : "");
    });
    fg = nonShell ?? kids[0]!;
  }

  const argv = fg.args.split(/\s+/).filter(Boolean);
  const name = argv[0] ? baseCommand(argv[0]) : "";
  if (!name) return null;
  return { pid: fg.pid, name, argv, cwd: null };
}

function readPsSnapshot(): PsRow[] | null {
  try {
    const r = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,pgid=,tpgid=,tty=,stat=,args="], { encoding: "utf8", timeout: 2_000 });
    return !r.error && r.status === 0 ? parsePsTable(r.stdout) : null;
  } catch {
    return null;
  }
}

/** Build a foreground inspector for one `list()`/`get()` pass: Linux `/proc` fast path, macOS/POSIX single-`ps` fallback. */
function makeForegroundInspector(
  custom?: (panePid: number, paneTty: string | null) => PaneForeground | null,
): (panePid: number, paneTty: string | null) => PaneForeground | null {
  if (custom) return custom;
  const hasProc = process.platform === "linux" && existsSync("/proc");
  if (hasProc) {
    const procCache: ProcScanCache = { allStats: null };
    return (pid) => inspectProcForeground(pid, "/proc", procCache);
  }
  let cachedPs: PsRow[] | null | undefined;
  return (pid, tty) => {
    if (cachedPs === undefined) cachedPs = readPsSnapshot();
    return cachedPs ? selectPsForeground(cachedPs, pid, tty) : null;
  };
}

// ── Ending a pane's tree (edges: /proc and signals) ─────────────────────────

/**
 * The process groups with a member still running in session `sid`, from
 * /proc; null where there is no /proc to read (not Linux).
 */
function sessionGroups(sid: number): number[] | null {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return null;
  }
  const groups = new Set<number>();
  for (const pid of pids) {
    let stat: string;
    try {
      stat = readFileSync(join("/proc", pid, "stat"), "utf8");
    } catch {
      continue; // It ended while we looked.
    }
    const f = statFields(stat);
    // A zombie has ended; it waits only for its parent to reap it.
    if (f && f.sid === sid && f.state !== "Z" && f.state !== "X") groups.add(f.pgid);
  }
  return [...groups];
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // It ended first.
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(POLL_MS);
  }
}

/**
 * End the tree of a live pane whose process is `leader`. tmux starts each
 * pane's process as a session leader, so the tree is that session: the
 * program, what it started, and jobs a shell put in groups of their own,
 * which closing the pane doesn't reach (a hangup goes to the foreground
 * group only). Each group gets SIGHUP, then SIGTERM, then SIGKILL, each once
 * and a grace apart, until none is left; true once the tree is gone.
 * Without /proc, only the leader's own group can be seen. A process that
 * left the session (setsid, a daemon) is out of reach, as under hc.
 */
async function endTree(leader: number, graceMs: number): Promise<boolean> {
  const left = () => sessionGroups(leader) ?? (groupExists(leader) ? [leader] : []);
  for (const [signal, waitMs] of [["SIGHUP", graceMs], ["SIGTERM", graceMs], ["SIGKILL", KILLED_WAIT_MS]] as const) {
    const sent = new Set<number>();
    const gone = await waitFor(() => {
      const groups = left();
      for (const g of groups.filter((g) => !sent.has(g))) {
        sent.add(g);
        signalGroup(g, signal);
      }
      return groups.length === 0;
    }, waitMs);
    if (gone) return true;
  }
  return false;
}

function requireHome(machine: Machine): void {
  if (machine !== null) {
    throw new CuddyError(`tmux can't reach ${machine}: it runs agents only on this machine.`, "TERMINAL_NO_MACHINES", {
      hint: "Install Herdr to run agents on other machines.",
    });
  }
}

// ── The backend ─────────────────────────────────────────────────────────────

export function tmuxTerminal(o: TmuxTerminalOptions = {}): Terminal {
  const runner = o.runner ?? defaultRunner;
  const graceMs = o.killGraceMs ?? KILL_GRACE_MS;
  const at = (id: string) => ({ session: ticketSession(id), windowName: id });
  const target = (id: string) => `=${ticketSession(id)}:=${id}`;
  const listEntries = (): PaneEntry[] => {
    const inspect = makeForegroundInspector(o.inspectForeground);
    const claimedCuddyWindows = new Set<string>();
    return allPanes(PANE_FIELDS, runner).flatMap((row) => {
      const winKey = `${row[1] ?? ""}:${row[2] ?? ""}`;
      const entry = factsFromPane(row, inspect, { cuddyClaimed: claimedCuddyWindows.has(winKey) });
      if (entry?.isCuddyRun) claimedCuddyWindows.add(winKey);
      return entry ? [entry] : [];
    });
  };
  const findEntry = (ref: TerminalRef): PaneEntry | null => {
    requireHome(ref.machine);
    return listEntries().find((e) => e.facts.ref.id === ref.id || (isPaneId(ref.id) && e.paneId === ref.id)) ?? null;
  };
  const paneTargetOf = (entry: PaneEntry): string => (entry.paneId && isPaneId(entry.paneId) ? entry.paneId : target(entry.facts.ref.id));

  async function get(ref: TerminalRef): Promise<TerminalFacts | null> {
    return findEntry(ref)?.facts ?? null;
  }

  return {
    id: "tmux",
    label: "tmux",
    can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },

    async run(spec) {
      requireProgram(spec);
      requireHome(spec.machine);
      if (!isTmuxInstalled(runner)) {
        throw new CuddyError("tmux isn't on the PATH, and Herdr's command hc isn't either.", "TMUX_NOT_INSTALLED", {
          hint: "Install Herdr (or tmux) to run agents.",
        });
      }
      const id = runId(spec.name);
      const { session, windowName } = at(id);
      // A session cuddy didn't just make may hold someone's work, and kill closes the whole session.
      if (sessionExists(session, runner)) {
        throw new CuddyError(`A tmux session ${session} already exists.`, "TMUX_WINDOW_EXISTS", {
          hint: `Look at it with 'tmux attach -t =${session}'; close it yourself if it's finished, or run under another name.`,
        });
      }
      ensureSession(session, runner);
      try {
        newWindow({ session, windowName, cwd: spec.cwd }, runner);
        setWindowOption({ session, windowName, option: "remain-on-exit", value: "on" }, runner);
        const meta: RunMeta = { cwd: spec.cwd, labels: spec.labels };
        // Pane-scoped `-p` keeps `@cuddy` on the agent's pane alone so split sibling panes never inherit it.
        setPaneOption({ target: target(id), option: META_OPTION, value: JSON.stringify(meta) }, runner);
        sendKeys({ session, windowName, line: execLine(spec) }, runner);
      } catch (err) {
        killSession(session, runner);
        throw err;
      }
      return { machine: null, id };
    },

    get,

    async list(q) {
      if (q.machine !== undefined && q.machine !== "*") requireHome(q.machine);
      return listEntries()
        .map((e) => e.facts)
        .filter((t) => onMachine(t.ref.machine, q.machine) && carriesLabels(t.labels, q.labels));
    },

    async setLabel(ref, key, value) {
      const trimmedKey = key.trim();
      if (!trimmedKey || /[\x00-\x1f\x7f]/.test(trimmedKey)) {
        throw new CuddyError(`Invalid tmux label key ${JSON.stringify(key)}.`, "INVALID_LABEL");
      }
      if (value !== null && /[\t\r\n\x00]/.test(value)) {
        throw new CuddyError("tmux label values cannot contain tabs, newlines, or NUL characters.", "INVALID_LABEL");
      }
      const entry = findEntry(ref);
      if (!entry) throw terminalGone(ref, "tmux");
      const paneTarget = paneTargetOf(entry);
      const optName = tmuxLabelOption(trimmedKey);
      setPaneOption({ target: paneTarget, option: optName, value }, runner);
      const map = parseLabelsJson(entry.rawLabelsJson);
      if (value === null) delete map[trimmedKey];
      else map[trimmedKey] = value;
      setPaneOption({ target: paneTarget, option: LABELS_OPTION, value: Object.keys(map).length > 0 ? JSON.stringify(map) : null }, runner);
    },

    async read(ref, opts = {}) {
      const entry = findEntry(ref);
      if (!entry) throw terminalGone(ref, "tmux");
      return { text: capturePaneByTarget({ target: paneTargetOf(entry), lines: opts.lines }, runner), complete: true };
    },

    /**
     * Ends the pane's tree (endTree), then closes its session (for a cuddy run
     * window) or just that pane (for a user-started pane, preserving sibling
     * windows/panes). A pane that is already dead is only closed: its pid may
     * be another's by now.
     */
    async kill(ref) {
      const entry = findEntry(ref);
      if (!entry) return;
      const what = entry.isCuddyRun ? ticketSession(entry.facts.ref.id) : entry.paneId;
      if (entry.facts.pid !== null && !(await endTree(entry.facts.pid, graceMs))) {
        throw new CuddyError(`${what}'s program and what it started are still running after SIGKILL.`, "TMUX_KILL_FAILED", {
          hint: `See what is left with 'ps -s ${entry.facts.pid}'.`,
        });
      }
      if (entry.isCuddyRun) killSession(ticketSession(entry.facts.ref.id), runner);
      else killPane(paneTargetOf(entry), runner);
      if (await get(ref)) throw new CuddyError(`tmux didn't close ${what}.`, "TMUX_KILL_FAILED");
    },

    attachArgv(ref) {
      if (isPaneId(ref.id)) return ["tmux", "attach-session", "-t", ref.id];
      const session = ticketSession(ref.id);
      return ["tmux", "attach-session", "-t", `=${session}`, ";", "select-window", "-t", target(ref.id)];
    },

    /** Called only by explicit user Send. tmux can't tell a prompt is waiting, so never "blocked". */
    async send(ref, text) {
      const entry = findEntry(ref);
      if (!entry || entry.facts.state === "finished") return "gone";
      sendKeys({ target: paneTargetOf(entry), line: text, literal: true }, runner);
      return "sent";
    },

    /** v2.x only: no caller in v2.0. */
    async interrupt(ref) {
      const entry = findEntry(ref);
      if (!entry || entry.facts.state === "finished") return;
      const paneTarget = paneTargetOf(entry);
      const r = runner(["send-keys", "-t", paneTarget, "C-c"]);
      if (r.status !== 0) throw new CuddyError(`tmux send-keys C-c to ${paneTarget} failed: ${(r.stderr ?? "").trim() || `exit ${r.status}`}`, "TMUX_SEND_KEYS_FAILED");
    },
  };
}
