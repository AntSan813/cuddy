import { describe, expect, test } from "bun:test";
import { isAbsolute, join, win32 } from "path";
import { ancestors, cuddyDir, expandHome, homeDir } from "../src/core/paths";

const PATHS_MODULE = join(import.meta.dir, "..", "src", "core", "paths.ts");

/** Run a snippet in a fresh bun with the given environment, and no CUDDY_HOME unless given one, and return its stdout. */
function runWithEnv(env: Record<string, string | undefined>, code: string): string {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, CUDDY_HOME: undefined, ...env })) {
    if (v !== undefined) childEnv[k] = v;
  }
  const r = Bun.spawnSync([process.execPath, "-e", code], { env: childEnv });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString().trim();
}

describe("homeDir", () => {
  test("follows a temp HOME set on the process, as the tests and `dev` do", () => {
    const out = runWithEnv(
      { HOME: "/tmp/cuddy-paths-test-home" },
      `import { cuddyDir, homeDir } from ${JSON.stringify(PATHS_MODULE)};
       console.log(JSON.stringify([homeDir(), cuddyDir()]));`,
    );
    expect(JSON.parse(out)).toEqual([
      "/tmp/cuddy-paths-test-home",
      "/tmp/cuddy-paths-test-home/.cuddy",
    ]);
  });

  test("never falls back to a literal ~ when HOME is unset or empty", () => {
    for (const HOME of [undefined, ""]) {
      const out = runWithEnv(
        { HOME },
        `import { cuddyDir } from ${JSON.stringify(PATHS_MODULE)};
         console.log(cuddyDir());`,
      );
      expect(isAbsolute(out)).toBe(true);
      expect(out.endsWith("/.cuddy")).toBe(true);
      expect(out).not.toContain("~");
    }
  });

  test("CUDDY_HOME wins over HOME, so a command run in a tmux pane reaches its own ledger", () => {
    const out = runWithEnv(
      { HOME: "/tmp/cuddy-paths-pane-home", CUDDY_HOME: "/tmp/cuddy-paths-launcher-home" },
      `import { cuddyDir, expandHome } from ${JSON.stringify(PATHS_MODULE)};
       console.log(JSON.stringify([cuddyDir(), expandHome("~/workspaces")]));`,
    );
    expect(JSON.parse(out)).toEqual([
      "/tmp/cuddy-paths-launcher-home/.cuddy",
      "/tmp/cuddy-paths-launcher-home/workspaces",
    ]);
  });

  test("an empty CUDDY_HOME is unset; a relative one is refused rather than guessed", () => {
    expect(runWithEnv({ HOME: "/tmp/h", CUDDY_HOME: "" }, `import { homeDir } from ${JSON.stringify(PATHS_MODULE)}; console.log(homeDir());`)).toBe("/tmp/h");
    const r = Bun.spawnSync(
      [process.execPath, "-e", `import { homeDir } from ${JSON.stringify(PATHS_MODULE)}; homeDir();`],
      { env: { PATH: process.env.PATH ?? "", HOME: "/tmp/h", CUDDY_HOME: "rel/home" } },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain(`CUDDY_HOME must be an absolute path, not "rel/home"`);
  });

  test("cuddyDir is .cuddy under the home folder", () => {
    expect(cuddyDir()).toBe(join(homeDir(), ".cuddy"));
  });
});

describe("expandHome", () => {
  test("expands a leading ~ alone or before a separator", () => {
    expect(expandHome("~")).toBe(homeDir());
    expect(expandHome("~/workspaces/app")).toBe(`${homeDir()}/workspaces/app`);
    expect(expandHome("~\\workspaces")).toBe(`${homeDir()}\\workspaces`);
  });

  test("leaves other paths alone", () => {
    expect(expandHome("/abs/~/x")).toBe("/abs/~/x");
    expect(expandHome("./worktrees")).toBe("./worktrees");
    expect(expandHome("~other/x")).toBe("~other/x");
  });
});

describe("ancestors", () => {
  test("lists the folder and each parent, nearest first, through the root", () => {
    expect(ancestors("/a/b/c")).toEqual(["/a/b/c", "/a/b", "/a", "/"]);
    expect(ancestors("/")).toEqual(["/"]);
  });

  test("resolves a relative start against the cwd", () => {
    expect(ancestors(".")[0]).toBe(process.cwd());
  });

  test("ends at a Windows drive root, where `dir !== \"/\"` never would", () => {
    expect(ancestors("C:\\Users\\me\\repo", win32)).toEqual([
      "C:\\Users\\me\\repo",
      "C:\\Users\\me",
      "C:\\Users",
      "C:\\",
    ]);
  });
});
