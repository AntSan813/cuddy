#!/usr/bin/env bun
/**
 * `bun run dev:ext`: rebuild the Chrome extension (extension/build.ts, into
 * extension/dist) a moment after the files under extension/src stop
 * changing. With --serve, it also runs a staging `cuddy serve` on --port
 * (default 30000) with a CUDDY_HOME of its own (--home, default
 * ~/.cuddy-staging), so a branch's server never reads or writes his real
 * data, and restarts it a moment after src/ stops changing. Ctrl-C stops
 * everything it started.
 *
 * A build or restart asked for while one runs waits for it, then runs once
 * for everything asked meanwhile. A build that fails says so, and the watch
 * goes on. Nothing but Bun and node's fs.
 */
import { existsSync, mkdirSync, watch, type FSWatcher } from "fs";
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";
import type { Subprocess } from "bun";
import { parseArgs } from "../src/core/args";
import { CuddyError } from "../src/ui";

export const DEFAULT_STAGING_PORT = 30000;
/** How long the files must stay still before a build, and before a restart (a save often touches several). */
const BUILD_SETTLE_MS = 150;
const RESTART_SETTLE_MS = 300;
/** How long a staging server has to exit on SIGTERM before it is killed. */
const STOP_GRACE_MS = 5000;

export const USAGE = `Usage: bun run dev:ext [--serve [--port <n>] [--home <dir>]]

  Rebuilds the Chrome extension into extension/dist whenever extension/src changes.
  --serve also runs a staging cuddy serve on --port (default ${DEFAULT_STAGING_PORT}), with
  CUDDY_HOME at --home (default ~/.cuddy-staging), restarted whenever src/ changes.`;

export interface DevExtOptions {
  serve: boolean;
  port: number;
  home: string;
}

const usage = (message: string): never => {
  throw new CuddyError(`${message}\n\n${USAGE}`, "USAGE");
};

/** The command line's options, `defaultHome` the staging CUDDY_HOME when --home doesn't say. */
export function parseDevExtArgs(argv: readonly string[], defaultHome: string): DevExtOptions {
  const { flags } = parseArgs(argv, { serve: "boolean", port: "string", home: "string" }, USAGE, 0);
  if (!flags.serve && (flags.port !== undefined || flags.home !== undefined)) usage("--port and --home are the staging server's: give them with --serve.");
  const port = flags.port === undefined ? DEFAULT_STAGING_PORT : Number(flags.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) usage(`--port is a whole number from 1 to 65535, not "${flags.port}".`);
  const home = flags.home ?? defaultHome;
  // cuddy refuses a relative CUDDY_HOME (paths.ts homeDir): say so here, not from inside the server.
  if (!isAbsolute(home)) usage(`--home is an absolute path, not "${home}".`);
  return { serve: flags.serve === true, port, home };
}

/** An editor's scratch file (vim's swap files and 4913 probe, emacs' lock and backup files): a save under way, not a change. */
export function isEditorScratch(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? path;
  return /\.sw[a-px]$|~$|^\.#|^#.*#$|^4913$/.test(name);
}

export interface Coalesced {
  /** Ask for a run: it starts once `delayMs` pass with no other ask, or after the run under way. */
  trigger(): void;
  /** Resolves once no run is waiting or under way. */
  idle(): Promise<void>;
  /** Drop a run that hasn't started. */
  cancel(): void;
}

/** `task`, run once for each burst of asks, never two at once. `task` reports its own failures: one that throws is only logged. */
export function coalesce(task: () => Promise<void>, delayMs: number): Coalesced {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let asked = false;
  const drain = async () => {
    while (asked) {
      asked = false;
      await task().catch((err: unknown) => console.error(err));
    }
  };
  const fire = () => {
    timer = null;
    asked = true;
    running ??= drain().finally(() => {
      running = null;
    });
  };
  return {
    trigger() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, delayMs);
    },
    async idle() {
      while (timer || running) await (running ?? new Promise((r) => setTimeout(r, delayMs)));
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      asked = false;
    },
  };
}

/** Watch `dir` and everything under it, calling `onChange` for any change that isn't an editor's scratch file. */
function watchTree(dir: string, onChange: (relPath: string | null) => void): FSWatcher {
  return watch(dir, { recursive: true }, (_event, name) => {
    const rel = name === null ? null : String(name);
    if (rel === null || !isEditorScratch(rel)) onChange(rel);
  });
}

/** Whether a changed path under `src/` can affect the bundled Chrome extension. */
export function isSharedExtensionInput(relSrcPath: string | null): boolean {
  if (relSrcPath === null) return true;
  const norm = relSrcPath.replace(/\\/g, "/");
  return norm.startsWith("core/") || norm === "web/assets/mark.png";
}

export interface DevExt {
  /** Stop watching, and stop the build and the staging server it started. */
  stop(): Promise<void>;
}

/** Start the watch in the cuddy checkout at `root`: a first build, then one per change, and with `serve` the staging server. */
export async function startDevExt(opts: DevExtOptions, o: { root: string; log?: (line: string) => void; signal?: AbortSignal }): Promise<DevExt> {
  const log = o.log ?? ((line: string) => console.error(`[dev:ext] ${line}`));
  const run = (argv: string[], env: NodeJS.ProcessEnv = process.env): Subprocess =>
    Bun.spawn(argv, { cwd: o.root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });

  let building: Subprocess | null = null;
  let stopped = false;
  const builds = coalesce(async () => {
    if (stopped) return;
    const began = performance.now();
    building = run([process.execPath, join(o.root, "extension", "build.ts")]);
    const code = await building.exited;
    building = null;
    if (!stopped) log(code === 0 ? `built extension/dist in ${Math.round(performance.now() - began)} ms` : `the build failed (exit ${code}); still watching`);
  }, BUILD_SETTLE_MS);

  let server: Subprocess | null = null;
  const startServer = () => {
    if (stopped) return;
    mkdirSync(opts.home, { recursive: true });
    const started = run([process.execPath, "run", join(o.root, "src", "index.ts"), "serve", "--port", String(opts.port)], { ...process.env, CUDDY_HOME: opts.home });
    server = started;
    log(`staging cuddy serve on port ${opts.port}, CUDDY_HOME=${opts.home} (pid ${started.pid})`);
    void started.exited.then((code) => {
      if (server === started && !stopped) log(`the staging server exited (${code}); it starts again on the next change under src/`);
    });
  };
  const stopServer = async () => {
    const was = server;
    server = null;
    if (!was || was.exitCode !== null || was.signalCode !== null) return;
    was.kill("SIGTERM");
    const exited = await Promise.race([was.exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), STOP_GRACE_MS))]);
    if (!exited) {
      was.kill("SIGKILL");
      await was.exited;
    }
  };
  const restarts = coalesce(async () => {
    if (stopped) return;
    await stopServer();
    if (!stopped) startServer();
  }, RESTART_SETTLE_MS);

  const watchers: FSWatcher[] = [];
  const manifestPath = join(o.root, "extension", "manifest.json");
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const w of watchers) w.close();
    builds.cancel();
    restarts.cancel();
    building?.kill("SIGTERM");
    await Promise.all([builds.idle(), restarts.idle()]);
    await stopServer();
  };

  if (o.signal?.aborted) {
    stopped = true;
    return { stop };
  }
  const onAbort = () => {
    void stop();
  };
  o.signal?.addEventListener("abort", onAbort, { once: true });

  watchers.push(watchTree(join(o.root, "extension", "src"), () => builds.trigger()));
  if (existsSync(manifestPath)) {
    watchers.push(watch(manifestPath, () => builds.trigger()));
  }
  if (existsSync(join(o.root, "src"))) {
    watchers.push(
      watchTree(join(o.root, "src"), (rel) => {
        if (isSharedExtensionInput(rel)) builds.trigger();
        if (opts.serve) restarts.trigger();
      }),
    );
  }
  if (opts.serve) startServer();
  builds.trigger();
  await builds.idle();
  if (stopped) {
    await stopServer();
    return { stop };
  }
  log(`watching extension/src, manifest.json, and shared src/ inputs${opts.serve ? " (+ staging serve)" : ""}; Ctrl-C stops`);

  return {
    async stop() {
      o.signal?.removeEventListener("abort", onAbort);
      await stop();
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  let opts: DevExtOptions;
  try {
    opts = parseDevExtArgs(argv, join(homedir(), ".cuddy-staging"));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  // Install shutdown handlers BEFORE spawning any build or staging server so SIGTERM during startup never orphans children.
  const shutdown = new AbortController();
  let dev: DevExt | null = null;
  let stopping = false;
  const finish = () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    if (dev) void dev.stop().then(() => process.exit(0));
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, finish);

  dev = await startDevExt(opts, { root: resolve(import.meta.dir, ".."), signal: shutdown.signal });
  if (stopping) {
    await dev.stop();
    process.exit(0);
  }
}
