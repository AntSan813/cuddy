/**
 * The first preload (bunfig.toml), before any of cuddy's modules is loaded:
 * the run gets a home of its own, a fresh temporary folder, as both HOME and
 * CUDDY_HOME. So no test can open the home the suite was started under: not
 * its ledger, its logs, its config, locks or caches (each path is worked out
 * from CUDDY_HOME when used), and not those of a real home that a tmux
 * pane's CUDDY_HOME names.
 *
 * bun reads bunfig.toml, and so this preload, only from the folder it is
 * started in. A test run from anywhere else would have the invoking home, so
 * under bun test core/paths.ts homeDir refuses this user's own home outright.
 *
 * Its `.gitconfig` gives git an identity and a default branch, since the
 * tests' repos commit under this HOME and the invoking home's settings are
 * no longer read.
 *
 * A new HOME isn't enough on its own: a variable can point a reader at the
 * invoking home whatever HOME says, and fuel's readers and git follow them.
 * So the run drops each: Claude Code's config folder, Codex's home, the XDG
 * folders (git reads a config from XDG_CONFIG_HOME's), git's global config, and
 * what names the session the suite was started from (INVOKING_SESSION). A
 * test that wants one gives it to the reader or child it is for (usage.ts's
 * `env`, a spawn's), never to the whole run.
 *
 * A child spawned with `env: { ...process.env, … }` inherits this home, and
 * since bun 1.4 so does one child_process spawns without `env`. One that
 * sets a HOME of its own sets CUDDY_HOME with it, or this home's CUDDY_HOME
 * wins. Bun.spawn and Bun.spawnSync give a child spawned without `env` the
 * environment the run started with, and `os.homedir()` stays the home it
 * started with too: neither can be changed from here.
 */
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Variables that name a repository for every git a test runs. Started under
 * one (from a git hook, or set by hand to reach an extracted tree's
 * objects), the fixtures' `git init --bare`, commits and resets act on that
 * repository instead of their own: one such run set `core.bare` on cuddy's
 * shared repo and committed onto a branch. Dropping them here can't help,
 * since Bun.spawn gives a child spawned without `env` the environment the
 * run started with, so the run refuses to start.
 */
const REPO_POINTERS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"];
const pointed = REPO_POINTERS.filter((v) => process.env[v] !== undefined);
if (pointed.length > 0) {
  process.stderr.write(
    `cuddy's tests won't run with ${pointed.join(", ")} set: every git the fixtures run would act on that repository. ` +
      "Unset it; to test an older commit, check it out in a worktree of its own (git worktree add --detach <dir> <commit>).\n",
  );
  process.exit(2);
}

/**
 * What says which session the suite was started from: the launch id of an
 * agent cuddy started (a run in another ledger), which cuddy ticket file
 * and note read to know their caller, each harness's own session id, and
 * the hc terminal it runs in. None of them is the test's own.
 */
const INVOKING_SESSION = [
  "CUDDY_LAUNCH_ID",
  "CUDDY_ORCHESTRATOR_PROJECT",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "PI_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "HC_SCOPE",
];

const home = mkdtempSync(join(tmpdir(), "cuddy-test-home-"));
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = cuddy tests\n\temail = tests@cuddy.invalid\n[init]\n\tdefaultBranch = main\n");
process.env.HOME = home;
process.env.CUDDY_HOME = home;
for (const pointer of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GIT_CONFIG_GLOBAL", ...INVOKING_SESSION]) {
  delete process.env[pointer];
}
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
