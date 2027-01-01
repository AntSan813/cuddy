import { spawnSync, type SpawnSyncReturns } from "child_process";
import { randomUUID } from "crypto";
import { CuddyError } from "../ui";

/**
 * Thin, pure wrapper over tmux. Every function takes a `runner` so tests can
 * inject a fake exec — no real `tmux` calls in the test suite.
 *
 * Naming convention used by cuddy (per-ticket sessions):
 *   session  = `cuddy-<ticket-slug>`               (one per TAR)
 *   window   = `<ticket-slug>`                     (the agent's window)
 *
 * Window names stay short (just the ticket slug) so the tmux status bar
 * doesn't truncate.
 */

export interface TmuxRunner {
  /** Run an argv against /usr/bin/tmux (or whatever's on PATH), optionally piping `opts.input` on stdin. */
  (args: string[], opts?: { input?: string }): SpawnSyncReturns<string>;
}

// env: process.env so a PATH set at runtime is honoured (the test suite puts
// its stand-in tmux there, tests/setup.ts): bun otherwise gives a child the
// environment this process started with.
export const defaultRunner: TmuxRunner = (args, opts) =>
  spawnSync("tmux", args, { encoding: "utf8", env: process.env, ...(opts?.input !== undefined ? { input: opts.input } : {}) });

export function isTmuxInstalled(runner: TmuxRunner = defaultRunner): boolean {
  try {
    const r = runner(["-V"]);
    return r.status === 0;
  } catch {
    return false;
  }
}

export function ticketSession(ticketSlug: string): string {
  // tmux disallows ":", ".", whitespace in session names; we strip aggressively.
  const safe = ticketSlug.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `cuddy-${safe}`;
}

/**
 * The window a pane (`$TMUX_PANE`, `%3`) is in, when it is one cuddy made:
 * window `<id>` in session `cuddy-<id>`, the id a tmux run's terminal is
 * kept by. Null for any other pane, and when tmux can't say.
 */
export function cuddyWindowOfPane(pane: string, runner: TmuxRunner = defaultRunner): string | null {
  try {
    const r = runner(["display-message", "-p", "-t", pane, "#{session_name}\t#{window_name}"]);
    if (r.status !== 0) return null;
    const [session, window] = String(r.stdout ?? "").trim().split("\t");
    return window && session === ticketSession(window) ? window : null;
  } catch {
    return null;
  }
}

export function sessionExists(
  session: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  const r = runner(["has-session", "-t", `=${session}`]);
  return r.status === 0;
}

/**
 * Create a detached session if it doesn't exist. The first window is named
 * `_cuddy` and is a placeholder shell so the session has somewhere to live
 * even after every agent window is closed.
 */
export function ensureSession(
  session: string,
  runner: TmuxRunner = defaultRunner,
): void {
  if (sessionExists(session, runner)) return;
  const r = runner([
    "new-session",
    "-d",
    "-s",
    session,
    "-n",
    "_cuddy",
  ]);
  if (r.status !== 0) {
    throw new CuddyError(
      `Failed to create tmux session "${session}": ${stderrOrUnknown(r)}`,
      "TMUX_NEW_SESSION_FAILED",
    );
  }
}

/** Every session and window on the tmux server, read in one call. */
export interface TmuxSnapshot {
  sessions: ReadonlySet<string>;
  /** windowKey(session, window) for each window. */
  windows: ReadonlySet<string>;
}

/** Session names can't hold ":", so this pair is unambiguous. */
export function windowKey(session: string, windowName: string): string {
  return `${session}:${windowName}`;
}

/**
 * Whether tmux's complaint says positively that there is nothing to find:
 * no server behind its socket ("no server running on …", tmux 3.6a's word
 * for a stale socket), no socket at all ("error connecting to … (No such
 * file or directory)"), no such session, or a server with no session at all
 * ("no current target": every command says it then, since tmux finds its
 * current session before its target, and there is none). That last is the
 * moment between a server's last session ending and the server exiting, or
 * a server kept with none (`exit-empty off`). Any other failure, a socket it
 * may not open or a tmux that couldn't be started included, is no answer.
 */
export function saysNothingThere(stderr: string | undefined): boolean {
  return /^(no server running on |error connecting to .* \(No such file or directory\)$|can't find session|no current target$)/m.test(stderr ?? "");
}

/** How many times allWindows asks again a server that went while it answered, and how long it waits before each. */
const ASK_GONE_AGAIN = { times: 5, waitMs: 10 };

/** tmux's words when its server goes while answering: as it exits once its last session has ended, or as it dies. */
const wentWhileAnswering = (r: SpawnSyncReturns<string>): boolean =>
  !r.error && r.status !== 0 && /^server exited unexpectedly$/m.test(r.stderr ?? "");

function listTable(cmd: "list-windows" | "list-panes", fields: string[], runner: TmuxRunner): string[][] {
  const args = [cmd, "-a", "-F", fields.join("\t")];
  let r = runner(args);
  for (let again = 0; again < ASK_GONE_AGAIN.times && wentWhileAnswering(r); again++) {
    Bun.sleepSync(ASK_GONE_AGAIN.waitMs);
    r = runner(args);
  }
  if (r.error || r.status !== 0) {
    if (!r.error && saysNothingThere(r.stderr)) return [];
    throw new CuddyError(`tmux ${cmd} failed: ${r.error?.message ?? stderrOrUnknown(r)}`, "TMUX_LIST_FAILED");
  }
  return r.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parts = line.split("\t");
      return [...parts.slice(0, fields.length - 1), parts.slice(fields.length - 1).join("\t")];
    });
}

/**
 * Every window on the tmux server, each as the values of `fields` (tmux
 * formats such as `#{window_name}`); the last field takes the rest of its
 * line. Only tmux saying nothing is there (saysNothingThere) means no
 * windows; any other failure throws, since "couldn't tell" is not "gone".
 * A server asked as it exits (its last session just ended) may go while
 * it answers, which says nothing either way, so it is asked again, and the
 * answer that comes once it has gone decides.
 */
export function allWindows(fields: string[], runner: TmuxRunner = defaultRunner): string[][] {
  return listTable("list-windows", fields, runner);
}

/** Every pane on the tmux server, each as the values of `fields` (see allWindows for absence vs failure). */
export function allPanes(fields: string[], runner: TmuxRunner = defaultRunner): string[][] {
  return listTable("list-panes", fields, runner);
}

/** What exists on the tmux server right now (see allWindows for when that's nothing). */
export function tmuxSnapshot(runner: TmuxRunner = defaultRunner): TmuxSnapshot {
  const sessions = new Set<string>();
  const windows = new Set<string>();
  for (const [session, window] of allWindows(["#{session_name}", "#{window_name}"], runner)) {
    sessions.add(session);
    windows.add(windowKey(session, window));
  }
  return { sessions, windows };
}

export function windowExists(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!sessionExists(session, runner)) return false;
  const r = runner([
    "list-windows",
    "-t",
    `=${session}`,
    "-F",
    "#W",
  ]);
  if (r.status !== 0) return false;
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .includes(windowName);
}

/**
 * Create a new window in `session` named `windowName`, with cwd=`cwd`. The
 * window starts with the user's default shell and `command` is sent as a
 * separate `send-keys` so we get the user's full shell environment.
 *
 * If a window with the same name already exists this throws — caller decides
 * whether to kill-and-recreate or pick a different name.
 */
export function newWindow(
  opts: { session: string; windowName: string; cwd: string },
  runner: TmuxRunner = defaultRunner,
): void {
  if (windowExists(opts.session, opts.windowName, runner)) {
    throw new CuddyError(
      `tmux window "${opts.windowName}" already exists in session "${opts.session}"`,
      "TMUX_WINDOW_EXISTS",
    );
  }
  const r = runner([
    "new-window",
    "-t",
    `=${opts.session}`,
    "-n",
    opts.windowName,
    "-c",
    opts.cwd,
  ]);
  if (r.status !== 0) {
    throw new CuddyError(
      `Failed to create tmux window "${opts.windowName}": ${stderrOrUnknown(r)}`,
      "TMUX_NEW_WINDOW_FAILED",
    );
  }
}

/**
 * Send a command line + Enter to the named window or pane target. When
 * `literal` is true, normalizes line endings to `\n`, delivers non-empty text
 * via a private named tmux buffer with bracketed paste (`load-buffer` +
 * `paste-buffer -p -d`) so multi-line text stays one submission and key names
 * inside user text are never interpreted, then presses `Enter` unless
 * `enter === false`.
 */
export function sendKeys(
  opts: ({ session: string; windowName: string } | { target: string }) & { line: string; literal?: boolean; enter?: boolean },
  runner: TmuxRunner = defaultRunner,
): void {
  const target = "target" in opts ? opts.target : `=${opts.session}:=${opts.windowName}`;
  const label = "target" in opts ? opts.target : `${opts.session}:${opts.windowName}`;
  const pressEnter = opts.enter !== false;
  const runSendStep = (step: string[]) => {
    const r = runner([
      "send-keys",
      ...step,
    ]);
    if (r.status !== 0) {
      throw new CuddyError(
        `tmux send-keys to ${label} failed: ${stderrOrUnknown(r)}`,
        "TMUX_SEND_KEYS_FAILED",
      );
    }
  };
  if (opts.literal) {
    const normalized = opts.line.replace(/\r\n?/g, "\n");
    if (normalized.length > 0) {
      const bufferName = `cuddy-${randomUUID().slice(0, 12)}`;
      const loaded = runner(["load-buffer", "-b", bufferName, "-"], { input: normalized });
      if (loaded.status !== 0) {
        throw new CuddyError(
          `tmux load-buffer for ${label} failed: ${stderrOrUnknown(loaded)}`,
          "TMUX_SEND_KEYS_FAILED",
        );
      }
      const pasted = runner(["paste-buffer", "-p", "-d", "-b", bufferName, "-t", target]);
      if (pasted.status !== 0) {
        runner(["delete-buffer", "-b", bufferName]);
        throw new CuddyError(
          `tmux paste-buffer to ${label} failed: ${stderrOrUnknown(pasted)}`,
          "TMUX_SEND_KEYS_FAILED",
        );
      }
    }
    if (pressEnter) runSendStep(["-t", target, "Enter"]);
    return;
  }
  runSendStep(pressEnter ? ["-t", target, opts.line, "Enter"] : ["-t", target, opts.line]);
}

/** Set an option on one window: one of tmux's own, or a user option (`@name`) holding any string. */
export function setWindowOption(
  opts: { session: string; windowName: string; option: string; value: string },
  runner: TmuxRunner = defaultRunner,
): void {
  const r = runner(["set-option", "-w", "-t", `=${opts.session}:=${opts.windowName}`, opts.option, opts.value]);
  if (r.status !== 0) {
    throw new CuddyError(
      `tmux set-option ${opts.option} on ${opts.session}:${opts.windowName} failed: ${stderrOrUnknown(r)}`,
      "TMUX_SET_OPTION_FAILED",
    );
  }
}

/** Set or unset (`value: null`) a pane option (`@name`) on one tmux pane target (`%12` or `=s:=w`). */
export function setPaneOption(
  opts: { target: string; option: string; value: string | null },
  runner: TmuxRunner = defaultRunner,
): void {
  const args =
    opts.value === null
      ? ["set-option", "-p", "-u", "-t", opts.target, opts.option]
      : ["set-option", "-p", "-t", opts.target, opts.option, opts.value];
  const r = runner(args);
  if (r.status !== 0) {
    throw new CuddyError(
      `tmux set-option ${opts.option} on ${opts.target} failed: ${stderrOrUnknown(r)}`,
      "TMUX_SET_OPTION_FAILED",
    );
  }
}

/** Close a single pane (by `%id` or target) without closing sibling windows/panes in its session. */
export function killPane(
  target: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  const r = runner(["kill-pane", "-t", target]);
  return r.status === 0;
}

export function killWindow(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!windowExists(session, windowName, runner)) return false;
  const r = runner([
    "kill-window",
    "-t",
    `=${session}:=${windowName}`,
  ]);
  return r.status === 0;
}

/**
 * Kill an entire session. Used on `agent stop` now that each TAR owns its
 * session — killing just the agent window would leave the `_cuddy`
 * placeholder session behind.
 */
export function killSession(
  session: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!sessionExists(session, runner)) return false;
  const r = runner(["kill-session", "-t", `=${session}`]);
  return r.status === 0;
}

/**
 * Capture the current visible buffer of a window. Used for `cuddy agent
 * logs <slug>` to give the user a quick peek without attaching. Returns
 * empty string if the window is gone.
 */
export function capturePane(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): string {
  if (!windowExists(session, windowName, runner)) return "";
  try {
    return captureWindow({ session, windowName }, runner);
  } catch {
    return "";
  }
}

/**
 * A window's screen as text, wrapped lines joined, with `lines` of history
 * above it. Throws when tmux can't answer, rather than reading as empty.
 */
export function captureWindow(
  opts: { session: string; windowName: string; lines?: number },
  runner: TmuxRunner = defaultRunner,
): string {
  return capturePaneByTarget({ target: `=${opts.session}:=${opts.windowName}`, lines: opts.lines }, runner);
}

/** Capture a pane's screen by tmux target (`%12` or `=session:=window`), throwing on failure. */
export function capturePaneByTarget(
  opts: { target: string; lines?: number },
  runner: TmuxRunner = defaultRunner,
): string {
  const history = opts.lines ? ["-S", `-${opts.lines}`] : [];
  const r = runner(["capture-pane", "-t", opts.target, "-p", "-J", ...history]);
  if (r.status !== 0) {
    throw new CuddyError(
      `tmux capture-pane of ${opts.target} failed: ${stderrOrUnknown(r)}`,
      "TMUX_CAPTURE_FAILED",
    );
  }
  return r.stdout;
}

export function listWindows(
  session: string,
  runner: TmuxRunner = defaultRunner,
): string[] {
  if (!sessionExists(session, runner)) return [];
  const r = runner([
    "list-windows",
    "-t",
    `=${session}`,
    "-F",
    "#W",
  ]);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function stderrOrUnknown(r: SpawnSyncReturns<string>): string {
  return (r.stderr || "").trim() || `(exit ${r.status})`;
}
