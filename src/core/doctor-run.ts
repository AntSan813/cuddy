/**
 * Bounded subprocess runner for `cuddy doctor --json`, shared by the web
 * server's Settings › Doctor tab and ChromeBridge's on-demand
 * `settings.doctor.run` RPC.
 *
 * Doctor runs login shells, probes Caddy, and checks harness readiness
 * synchronously, so running it in its own process keeps `cuddy serve`'s event
 * loop responsive and lets a hard timeout terminate hung probes cleanly.
 */
import { resolve } from "path";
import type { CheckResult, CheckState } from "./doctor";
import { runBounded } from "./run-bounded";
import { CuddyError } from "../ui";

/** How long a cached Doctor snapshot remains fresh before re-running. */
export const DOCTOR_TTL_MS = 10 * 60_000;
export const DEFAULT_DOCTOR_TIMEOUT_MS = 45_000;
export const MAX_DOCTOR_STDOUT_BYTES = 2 * 1024 * 1024;
export const MAX_DOCTOR_STDERR_BYTES = 64 * 1024;
const DEFAULT_DOCTOR_ENTRY = resolve(import.meta.dir, "../index.ts");
const VALID_CHECK_STATES: ReadonlySet<string> = new Set<CheckState>(["passed", "failed", "unknown"]);

export interface DoctorRunOptions {
  timeoutMs?: number;
  entry?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function isCheckResult(item: unknown): item is CheckResult {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const raw = item as Record<string, unknown>;
  return (
    typeof raw.name === "string" &&
    typeof raw.detail === "string" &&
    typeof raw.state === "string" &&
    VALID_CHECK_STATES.has(raw.state) &&
    (raw.fix === undefined || typeof raw.fix === "string")
  );
}

/**
 * Parse `cuddy doctor --json` stdout into validated CheckResult[].
 * Returns null if stdout contains no valid `{ checks: [...] }` JSON object.
 */
export function parseDoctorOutput(stdout: string): CheckResult[] | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const jsonLines = trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"));
  for (let i = jsonLines.length - 1; i >= 0; i--) {
    const line = jsonLines[i]!;
    if (line !== trimmed) candidates.push(line);
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as { checks?: unknown };
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.checks)) continue;
      if (!parsed.checks.every(isCheckResult)) continue;
      return parsed.checks.map((c) =>
        c.fix !== undefined
          ? { name: c.name, state: c.state, detail: c.detail, fix: c.fix }
          : { name: c.name, state: c.state, detail: c.detail },
      );
    } catch {
      // Try next candidate line.
    }
  }
  return null;
}

/**
 * Run `cuddy doctor --json` in a child Bun process with a hard timeout.
 *
 * Exit-code contract: `cuddy doctor --json` prints `{"ok":false,"checks":[...]}`
 * to stdout and exits 1 whenever any check fails. Exit code 1 with valid JSON
 * checks is therefore a valid Doctor snapshot, not an execution error.
 */
export async function runDoctorSubprocess(opts: DoctorRunOptions = {}): Promise<CheckResult[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DOCTOR_TIMEOUT_MS;
  const entry = opts.entry ?? DEFAULT_DOCTOR_ENTRY;
  const result = await runBounded([process.execPath, "run", entry, "doctor", "--json"], {
    env: opts.env ?? process.env,
    timeoutMs,
    signal: opts.signal,
    maxStdoutBytes: MAX_DOCTOR_STDOUT_BYTES,
    maxStderrBytes: MAX_DOCTOR_STDERR_BYTES,
  });

  if (result.stopped === "timeout") {
    throw new CuddyError(
      `cuddy doctor timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`,
      "DOCTOR_TIMEOUT",
    );
  }
  if (result.stopped === "aborted") {
    throw new CuddyError("cuddy doctor was cancelled because cuddy serve is stopping.", "DOCTOR_ABORTED");
  }

  const checks = parseDoctorOutput(result.stdout);
  if (checks !== null) return checks;
  const firstErr = result.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "");
  throw new CuddyError(
    firstErr
      ? `cuddy doctor failed (exit ${result.exitCode}): ${firstErr.slice(0, 512)}`
      : `cuddy doctor produced no readable JSON checks (exit ${result.exitCode}).`,
    "DOCTOR_FAILED",
  );
}
