/**
 * A command the watcher runs (git, gh) that can't hold it up: it has a time
 * limit, and it is stopped when the limit passes or `signal` stops it (the
 * watcher stopping). Stopped means its whole process group killed, so a
 * hook it started (a stalled core.fsmonitor, a credential helper waiting on
 * a prompt) goes too and can't keep its output open after it; output that
 * something outside the group still holds open is given up a moment later.
 * A stopped command never reads as one that succeeded, whatever it exited
 * with.
 */

export interface BoundedResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Why it was stopped before it ended by itself; null when it did. */
  stopped: "timeout" | "aborted" | null;
}

export interface BoundedOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Wall-clock limit in ms; omit for an unbounded run stopped only by `signal`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Cap retained stdout bytes (excess is drained and discarded to prevent OOM). */
  maxStdoutBytes?: number;
  /** Cap retained stderr bytes (excess is drained and discarded to prevent OOM). */
  maxStderrBytes?: number;
}

/** The exit code a command stopped by its time limit is given, as timeout(1) gives one. */
export const TIMED_OUT = 124;

/** The exit code a command `signal` stopped is given, as a shell gives one stopped by Ctrl-C: never 0, even when it had exited 0 with its output still held open. */
const STOPPED = 130;

/** How long output still held open is waited for once the command was stopped. */
const GRACE_MS = 1_000;

interface BoundedReader {
  promise: Promise<string>;
  cancel(): void;
}

/** Read a pipe stream into UTF-8 text while retaining at most `maxBytes` bytes in memory. */
function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes?: number): BoundedReader {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;

  const promise = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (maxBytes === undefined) {
          chunks.push(value);
          kept += value.byteLength;
        } else if (kept < maxBytes) {
          const remaining = maxBytes - kept;
          const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
          chunks.push(slice);
          kept += slice.byteLength;
        }
        // Past the cap, keep draining without retaining chunks so memory stays bounded.
      }
    } catch {
      // Stream cancelled or errored after kill/abort; return whatever was captured.
    } finally {
      reader.releaseLock();
    }
    if (kept === 0) return "";
    const out = new Uint8Array(kept);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(out);
  })();

  return {
    promise,
    cancel: () => {
      void reader.cancel().catch(() => {});
    },
  };
}

export async function runBounded(argv: readonly string[], o: BoundedOptions): Promise<BoundedResult> {
  if (o.signal?.aborted) return { exitCode: STOPPED, stdout: "", stderr: `${argv[0]} wasn't run: cuddy is stopping`, stopped: "aborted" };
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    // Its own process group, so one kill reaches everything it started.
    proc = Bun.spawn([...argv], { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (err) {
    // Not there to run, as a shell would say.
    return { exitCode: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err), stopped: null };
  }
  const stdoutReader = readStreamBounded(proc.stdout, o.maxStdoutBytes);
  const stderrReader = readStreamBounded(proc.stderr, o.maxStderrBytes);
  let stopped: BoundedResult["stopped"] = null;
  let given: () => void = () => {};
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const givenUp = new Promise<void>((resolve) => (given = resolve));
  const stop = (why: "timeout" | "aborted") => {
    if (stopped !== null) return;
    stopped = why;
    try {
      // The group, even once its leader has ended: a hook left in it may still hold the output open.
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // No one left in it.
    }
    graceTimer = setTimeout(() => {
      stdoutReader.cancel();
      stderrReader.cancel();
      given();
    }, GRACE_MS);
  };
  const timer = o.timeoutMs !== undefined ? setTimeout(() => stop("timeout"), o.timeoutMs) : null;
  const onAbort = () => stop("aborted");
  o.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const read = Promise.all([stdoutReader.promise, stderrReader.promise, proc.exited]);
    void read.catch(() => {});
    const [stdout, stderr, exitCode] = await Promise.race([read, givenUp.then(async () => ["", "", await proc.exited] as const)]);
    if (stopped === "timeout") {
      return { exitCode: TIMED_OUT, stdout, stderr: `${argv[0]} didn't answer within ${Math.max(1, Math.round((o.timeoutMs ?? 0) / 1000))} s, so it was stopped`, stopped };
    }
    if (stopped === "aborted") return { exitCode: STOPPED, stdout, stderr: `${argv[0]} was stopped: cuddy is stopping`, stopped };
    return { exitCode, stdout, stderr, stopped };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (graceTimer !== null) clearTimeout(graceTimer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}
