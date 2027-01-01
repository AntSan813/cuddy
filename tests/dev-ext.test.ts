/**
 * scripts/dev-ext.ts: its options, what it takes for a change, how it
 * coalesces a burst of them, and the whole watch run in a scratch checkout
 * whose extension build and `cuddy serve` are stand-ins that only record
 * that they ran. Never the real extension/: its build writes extension/dist.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { coalesce, DEFAULT_STAGING_PORT, isEditorScratch, isSharedExtensionInput, parseDevExtArgs, startDevExt, type DevExt } from "../scripts/dev-ext";
import { CuddyError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually } from "./standins";

afterEach(() => cleanupTmpDirs());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parseDevExtArgs", () => {
  test("watches the extension alone by default; --serve adds the staging server, on --port and --home or their defaults", () => {
    expect(parseDevExtArgs([], "/h/.cuddy-staging")).toEqual({ serve: false, port: DEFAULT_STAGING_PORT, home: "/h/.cuddy-staging" });
    expect(parseDevExtArgs(["--serve"], "/h/s")).toEqual({ serve: true, port: 30000, home: "/h/s" });
    expect(parseDevExtArgs(["--serve", "--port", "31234", "--home=/tmp/stage"], "/h/s")).toEqual({ serve: true, port: 31234, home: "/tmp/stage" });
  });

  test("refuses, never ignores: a bad port, a relative home, the server's flags without --serve, any other flag or word", () => {
    const refusal = (argv: string[]) => {
      try {
        parseDevExtArgs(argv, "/h/s");
      } catch (err) {
        expect(err).toBeInstanceOf(CuddyError);
        return (err as CuddyError).message.split("\n")[0];
      }
      throw new Error(`${argv.join(" ")} was taken`);
    };
    expect(refusal(["--serve", "--port", "0"])).toBe('--port is a whole number from 1 to 65535, not "0".');
    expect(refusal(["--serve", "--port", "http"])).toBe('--port is a whole number from 1 to 65535, not "http".');
    expect(refusal(["--serve", "--home", "staging"])).toBe('--home is an absolute path, not "staging".');
    expect(refusal(["--port", "31000"])).toBe("--port and --home are the staging server's: give them with --serve.");
    expect(refusal(["--watch"])).toContain("--watch");
    expect(refusal(["now"])).toContain("now");
  });
});

test("isEditorScratch: an editor's swap, lock, backup and probe files are no change to build", () => {
  for (const scratch of ["src/.sidepanel.ts.swp", ".sidepanel.ts.swx", "a/.#content.ts", "#content.ts#", "content.ts~", "4913"]) expect([scratch, isEditorScratch(scratch)]).toEqual([scratch, true]);
  for (const real of ["src/sidepanel.ts", "sea-view.css", "sidepanel.html", "sw.ts", "panel/4913.ts"]) expect([real, isEditorScratch(real)]).toEqual([real, false]);
});

describe("coalesce", () => {
  test("a burst of asks is one run; an ask while it runs is one more after it, never two at once", async () => {
    let runs = 0;
    let concurrent = 0;
    let most = 0;
    let release = () => {};
    const c = coalesce(async () => {
      runs++;
      most = Math.max(most, ++concurrent);
      await new Promise<void>((r) => (release = r));
      concurrent--;
    }, 20);
    for (let i = 0; i < 5; i++) c.trigger();
    expect(await eventually(() => runs === 1, 2000)).toBe(true);
    // Asked three times while the first runs: once more, after it.
    for (let i = 0; i < 3; i++) c.trigger();
    await sleep(80);
    expect(runs).toBe(1);
    release();
    expect(await eventually(() => runs === 2, 2000)).toBe(true);
    release();
    await c.idle();
    expect([runs, most]).toEqual([2, 1]);
  });

  test("cancel drops a run that hasn't started; a task that throws is logged, and the next ask still runs", async () => {
    let runs = 0;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const c = coalesce(async () => {
        runs++;
        if (runs === 1) throw new Error("build broke");
      }, 20);
      c.trigger();
      c.cancel();
      await sleep(60);
      expect(runs).toBe(0);
      c.trigger();
      await c.idle();
      c.trigger();
      await c.idle();
      expect(runs).toBe(2);
      expect(logged.mock.calls.map(([err]) => (err as Error).message)).toEqual(["build broke"]);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("startDevExt, in a scratch checkout", () => {
  /** A checkout whose extension build and cuddy serve record each run in builds.log and serves.log, outside what is watched. */
  function scratchCheckout() {
    const root = tmpDir();
    mkdirSync(join(root, "extension", "src"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "extension", "src", "sidepanel.ts"), "export {};\n");
    writeFileSync(join(root, "src", "server.ts"), "export {};\n");
    writeFileSync(
      join(root, "extension", "build.ts"),
      `import { appendFileSync, existsSync } from "fs";\nimport { join } from "path";\n` +
        `if (existsSync(join(import.meta.dir, "broken"))) process.exit(3);\n` +
        `appendFileSync(join(import.meta.dir, "..", "builds.log"), "built\\n");\n`,
    );
    writeFileSync(
      join(root, "src", "index.ts"),
      `import { appendFileSync } from "fs";\nimport { join } from "path";\n` +
        `appendFileSync(join(import.meta.dir, "..", "serves.log"), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), home: process.env.CUDDY_HOME }) + "\\n");\n` +
        `process.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n`,
    );
    const lines = (file: string) => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8").trim().split("\n").filter(Boolean) : []);
    return {
      root,
      builds: () => lines("builds.log").length,
      serves: () => lines("serves.log").map((l) => JSON.parse(l) as { pid: number; argv: string[]; home: string }),
    };
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  let dev: DevExt | null = null;
  afterEach(async () => {
    await dev?.stop();
    dev = null;
  });

  test(
    "builds at once, again a moment after extension/src stops changing (not for a swap file), says when a build fails and goes on; --serve restarts the staging server on src/ changes; stop ends it all",
    async () => {
      const c = scratchCheckout();
      const logs: string[] = [];
      const home = join(c.root, "staging");
      dev = await startDevExt({ serve: true, port: 31999, home }, { root: c.root, log: (l) => logs.push(l) });
      expect(c.builds()).toBe(1);
      expect(await eventually(() => c.serves().length === 1, 5000)).toBe(true);
      const [first] = c.serves();
      expect(first).toMatchObject({ argv: ["serve", "--port", "31999"], home });
      expect(existsSync(home)).toBe(true);

      // A burst of saves is one build.
      for (let i = 0; i < 3; i++) writeFileSync(join(c.root, "extension", "src", "sidepanel.ts"), `export const v = ${i};\n`);
      expect(await eventually(() => c.builds() === 2, 5000)).toBe(true);
      // An editor's swap file is no change.
      writeFileSync(join(c.root, "extension", "src", ".sidepanel.ts.swp"), "x");
      await sleep(700);
      expect(c.builds()).toBe(2);

      // A failed build is said, and the watch goes on.
      writeFileSync(join(c.root, "extension", "broken"), "");
      writeFileSync(join(c.root, "extension", "src", "sidepanel.ts"), "export const v = 9;\n");
      expect(await eventually(() => logs.some((l) => l === "the build failed (exit 3); still watching"), 5000)).toBe(true);

      // A change under src/ restarts the server: the old one is gone, a new one runs.
      writeFileSync(join(c.root, "src", "server.ts"), "export const changed = true;\n");
      expect(await eventually(() => c.serves().length === 2, 5000)).toBe(true);
      const second = c.serves()[1];
      expect(second.pid).not.toBe(first.pid);
      expect(await eventually(() => !alive(first.pid), 5000)).toBe(true);
      expect(alive(second.pid)).toBe(true);

      await dev.stop();
      dev = null;
      expect(await eventually(() => !alive(second.pid), 5000)).toBe(true);
      // Stopped: changes go unwatched.
      writeFileSync(join(c.root, "extension", "src", "sidepanel.ts"), "export const v = 10;\n");
      writeFileSync(join(c.root, "src", "server.ts"), "export const again = true;\n");
      await sleep(700);
      expect([c.builds(), c.serves().length]).toEqual([2, 2]);
    },
    30_000,
  );

  test("without --serve it watches the extension alone and starts no server, while shared src/core changes still rebuild", async () => {
    expect(isSharedExtensionInput("core/chrome-protocol.ts")).toBe(true);
    expect(isSharedExtensionInput("web/assets/mark.png")).toBe(true);
    expect(isSharedExtensionInput("server/chrome.ts")).toBe(false);
    const c = scratchCheckout();
    dev = await startDevExt({ serve: false, port: 31999, home: join(c.root, "staging") }, { root: c.root, log: () => {} });
    writeFileSync(join(c.root, "src", "server.ts"), "export const changed = true;\n");
    await sleep(700);
    expect([c.builds(), c.serves().length, existsSync(join(c.root, "staging"))]).toEqual([1, 0, false]);
  }, 15_000);
});
