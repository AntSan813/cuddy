import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "fs";
import { join } from "path";
import { cuddyDir } from "./paths";

// ── Types ────────────────────────────────────────────────────────────────────

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Coarse-grained source label so the UI viewer can group/filter:
 *   cli    — top-level command entry/exit, argv parsing
 *   ui     — dashboard HTTP requests
 *   agent  — autonomous-agent hooks (Stop / Notification / Bash)
 *   chrome — localhost Chrome bridge WebSocket/RPC events
 *   core   — anything else (registry, config, sync, services)
 */
export type LogSource = "cli" | "ui" | "agent" | "chrome" | "core";

export interface LogEntry {
  /** ISO 8601 with milliseconds. */
  ts: string;
  level: LogLevel;
  source: LogSource;
  /** Short snake_case identifier for the event class. Examples:
   *  "command_start", "command_end", "request", "error",
   *  "agent_stop_hook", "device_paired". */
  event: string;
  /** Free-form structured fields. Errors are normalized via toErrorPayload(). */
  [k: string]: unknown;
}

// ── Paths ────────────────────────────────────────────────────────────────────

/**
 * ~/.cuddy/logs, worked out when asked: never when this module loads, so a
 * log line goes to the home the process runs under when it writes (paths.ts
 * homeDir says why), and a module loaded before a test's home was set can't
 * have kept the real one.
 */
const defaultLogDir = (): string => join(cuddyDir(), "logs");

/** Where setLogPath sent log lines: undefined for the default, null for none. */
let _logDirSet: string | null | undefined;

/** Redirect log writes to `dir` (a test's tmp dir), or with null write none (before the data folder has moved: index.ts). */
export function setLogPath(dir: string | null): void {
  _logDirSet = dir;
}
export function resetLogPath(): void {
  _logDirSet = undefined;
}
export function logDir(): string {
  return _logDirSet ?? defaultLogDir();
}

/** Filename for the current day's log. Rotated daily, no compression. */
export function logFilePath(date: Date = new Date(), dir: string = logDir()): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return join(dir, `cuddy-${yyyy}-${mm}-${dd}.log`);
}

// ── Level gating ─────────────────────────────────────────────────────────────

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Per-process minimum level. Defaults to "info"; overridable via the
 * CUDDY_LOG_LEVEL env var ("debug" enables verbose tracing).
 */
function minLevel(): LogLevel {
  const env = (process.env.CUDDY_LOG_LEVEL ?? "").toLowerCase();
  if (env === "debug" || env === "info" || env === "warn" || env === "error") {
    return env;
  }
  return "info";
}

// ── Write ────────────────────────────────────────────────────────────────────

/**
 * Append a single JSONL line to today's log file. Blocking sync write —
 * we'd rather take ~1ms per call than risk losing entries on a crash.
 *
 * Failures (disk full, permissions) are swallowed to avoid taking down the
 * caller for a logging side-effect; the "log everything" guarantee is
 * best-effort.
 */
export function logEvent(
  level: LogLevel,
  source: LogSource,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  if (_logDirSet === null || LEVEL_RANK[level] < LEVEL_RANK[minLevel()]) return;
  // Outside the try below: a home that can't be used (paths.ts homeDir's refusals) is the caller's to hear of.
  const dir = logDir();

  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    source,
    event,
    ...fields,
  };
  const line = JSON.stringify(entry) + "\n";

  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(logFilePath(new Date(), dir), line, "utf8");
  } catch {
    // Logging must never throw upstream. Swallow.
  }
}

export const logDebug = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("debug", s, e, f);
export const logInfo = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("info", s, e, f);
export const logWarn = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("warn", s, e, f);
export const logError = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("error", s, e, f);

/**
 * Normalize an arbitrary thrown value into a fields-friendly shape so the
 * log entry has both message and stack searchable.
 */
export function toErrorPayload(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      error: err.message,
      stack: err.stack,
      name: err.name,
      // CuddyError carries `code`; surface it so log filters can pick it up.
      code: (err as { code?: unknown }).code,
    };
  }
  return { error: String(err) };
}

// ── Read ─────────────────────────────────────────────────────────────────────

export interface ReadOptions {
  /** Inclusive lower bound on entry.ts (ISO 8601). Default: 7 days ago. */
  since?: string;
  /** Min level — entries below this are excluded. Default: "debug" (no filter). */
  level?: LogLevel;
  /** Restrict to one source. Default: any. */
  source?: LogSource;
  /** Free-text substring match across event+stringified fields. Default: any. */
  search?: string;
  /** Cap on number of rows returned (newest-first). Default: 500. */
  limit?: number;
}

/** A day's log file. */
const LOG_FILE = /^cuddy-\d{4}-\d{2}-\d{2}\.log$/;

/**
 * Scan the per-day log files in the log folder, parse JSONL, filter, and return
 * matching entries newest-first. Swallows malformed lines so a corrupt
 * entry doesn't take out the rest of the read.
 */
export function readLogs(opts: ReadOptions = {}): LogEntry[] {
  const dir = logDir();
  if (!existsSync(dir)) return [];

  const sinceMs = opts.since
    ? Date.parse(opts.since)
    : Date.now() - 7 * 86_400 * 1_000;
  const minRank = LEVEL_RANK[opts.level ?? "debug"];
  const limit = opts.limit ?? 500;
  const search = opts.search?.toLowerCase() ?? "";

  // Read newest files first, by the date in the name.
  const files = readdirSync(dir)
    .filter((f) => LOG_FILE.test(f))
    .sort((a, b) => b.localeCompare(a));

  const matches: LogEntry[] = [];
  for (const file of files) {
    const path = join(dir, file);
    let body = "";
    try {
      body = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    // Parse newest lines first — files are append-only, so reverse the line
    // array before iterating. Slightly slower than a tail-scan, but the per-
    // day files are small enough that the simplicity wins.
    const lines = body.split("\n").reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(line) as LogEntry;
      } catch {
        continue;
      }
      const tsMs = Date.parse(entry.ts);
      if (Number.isFinite(tsMs) && tsMs < sinceMs) continue;
      if (LEVEL_RANK[entry.level] < minRank) continue;
      if (opts.source && entry.source !== opts.source) continue;
      if (search) {
        const hay = (entry.event + " " + JSON.stringify(entry)).toLowerCase();
        if (!hay.includes(search)) continue;
      }
      matches.push(entry);
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}
