import { lstatSync, readFileSync, realpathSync } from "fs";
import { homedir, userInfo } from "os";
import path, { basename, isAbsolute, join, resolve } from "path";

/**
 * The home folder cuddy works under: `$CUDDY_HOME` when set, else the user's.
 *
 * CUDDY_HOME is how a command cuddy hands to a session (an agent's hooks,
 * its MCP server) reaches the ledger that launched it. A session gets its
 * terminal's environment (the tmux server's, or Herdr's core's), not
 * cuddy's, so under a scratch HOME the session's HOME is still the real
 * one, and a hook would otherwise open and write the real ~/.cuddy. cuddy
 * writes CUDDY_HOME=<this home> into every such command
 * (agents/harness/shared.ts homePin), and it wins over HOME here.
 *
 * Otherwise `os.homedir()` rather than `process.env.HOME`: where HOME is
 * unset (native Windows, some service managers) it falls back to the
 * account's real home, where `HOME || "~"` used to send cuddy's data into a
 * literal `./~/` folder. Under bun it reads HOME once, when the process
 * starts, so a temp HOME has to be set on the command or child process (as
 * the tests and `dev` do), not by assigning `process.env.HOME` at runtime.
 *
 * Under `bun test` this user's own home is refused (underBunTest): a test
 * that gets here without the suite's home would write his data.
 */
export function homeDir(): string {
  const pinned = process.env.CUDDY_HOME;
  // A relative value would put cuddy's data wherever the command happens to
  // run; refuse it rather than guess, or fall back to the real home.
  if (pinned && !isAbsolute(pinned)) {
    throw new Error(`CUDDY_HOME must be an absolute path, not "${pinned}".`);
  }
  const home = pinned || homedir();
  if (underBunTest() && realHomes().some((real) => sameFolder(real, home))) {
    throw new Error(
      `A test resolved cuddy's home to ${home}, this user's own, so its data folder there (${DATA_DIR_NAME}) would be read and written. ` +
        "The suite gives a run a home of its own in tests/home.ts, which bunfig.toml preloads; bun reads bunfig.toml only from the folder it starts in, " +
        "so run bun test from the checkout (or pass --preload ./tests/home.ts).",
    );
  }
  return home;
}

let _underBunTest: boolean | undefined;

/**
 * Whether this process is bun's test runner, where homeDir refuses this
 * user's own home: a test that reaches it was started without the suite's
 * preload, and would write his ~/.cuddy. Two signs, either enough. On Linux
 * the process's own command line, which bun leaves as it was started
 * (`bun test …`; process.argv it rewrites to the test file), names `test` as
 * bun's command, the first word after the program that isn't a flag.
 * Anywhere, Bun.main is the test file being run, named as bun finds test
 * files (x.test.ts, x_spec.js). A command line of `bun run … test` has `run`
 * as its command, and a process a test spawns runs its own entry point, so
 * neither counts: such a child is told its home by the test.
 */
function underBunTest(): boolean {
  if (_underBunTest !== undefined) return _underBunTest;
  let argv: string[] = [];
  try {
    argv = readFileSync("/proc/self/cmdline", "utf8").split("\0").filter(Boolean);
  } catch {
    // Not Linux: Bun.main alone says.
  }
  const command = argv.slice(1).find((word) => !word.startsWith("-"));
  const bunsOwn = /^bun(?:-debug|-profile)?$/.test(basename(argv[0] ?? "")) && command === "test";
  const main = typeof Bun === "undefined" ? "" : Bun.main;
  _underBunTest = bunsOwn || /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(main);
  return _underBunTest;
}

let _realHomes: string[] | undefined;

/** This user's own home: his account's (whatever HOME says), and the HOME the process started with (os.homedir under bun). */
function realHomes(): string[] {
  if (_realHomes) return _realHomes;
  const homes = [homedir()];
  try {
    homes.push(userInfo().homedir);
  } catch {
    // No account entry (a container's uid): HOME at start is all there is.
  }
  _realHomes = homes.filter(Boolean);
  return _realHomes;
}

/** `path` with every link followed, or just resolved when it can't be (it doesn't exist, or a link in it is broken). */
export const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Whether two paths name one folder: equal once resolved, or once links are followed. */
function sameFolder(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** The data folder's name in a home folder. */
export const DATA_DIR_NAME = ".cuddy";

/** The data folder under `home`: `<home>/.cuddy`. */
export const dataDirOf = (home: string): string => join(home, DATA_DIR_NAME);

/** cuddy's own data folder, `~/.cuddy`. */
export function cuddyDir(): string {
  return dataDirOf(homeDir());
}

/** Expand a leading `~` (alone, or before a path separator) to the home folder. */
export function expandHome(path: string): string {
  return /^~(?=$|[\\/])/.test(path) ? homeDir() + path.slice(1) : path;
}

/**
 * `from` and every folder above it, nearest first, ending at the filesystem
 * root. The root is wherever `dirname` stops changing the path, so a Windows
 * drive root (`C:\`) ends the walk as `/` does. `paths` is the platform's
 * path module; tests pass `path.win32` to walk Windows paths on Linux.
 */
export function ancestors(
  from: string,
  paths: Pick<typeof path, "resolve" | "dirname"> = path,
): string[] {
  const dirs: string[] = [];
  let dir = paths.resolve(from);
  for (;;) {
    dirs.push(dir);
    const parent = paths.dirname(dir);
    if (parent === dir) return dirs;
    dir = parent;
  }
}

/** Whether anything is at `path`, a dangling symlink included (existsSync follows it, so says no). */
export function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
