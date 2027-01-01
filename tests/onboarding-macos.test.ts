import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { install, status, uninstall } from "../src/commands/watch-unit";
import {
  LAUNCH_AGENT_BOOTOUT_LINE,
  LAUNCH_AGENT_ENABLE_LINE,
  LAUNCH_AGENT_LABEL,
  LAUNCH_AGENT_STATUS_LINE,
  launchAgentBootstrapLine,
  launchAgentLogPath,
  launchAgentPath,
  launchAgentReloadLine,
  lingers,
  renderLaunchAgent,
  unitPath,
  unitState,
  unitValues,
} from "../src/daemon/unit";
import { stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const ROOT = resolve(import.meta.dir, "..");
const INSTALL_SCRIPT = join(ROOT, "install.sh");
const UNINSTALL_SCRIPT = join(ROOT, "uninstall.sh");
const BIN_SRC = join(ROOT, "bin", "cuddy");

afterEach(cleanupTmpDirs);

/** Capture console.log + console.error while running an async command function. */
async function captureConsole(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { stdout: out.join("\n"), stderr: err.join("\n") };
}

/**
 * Build a hermetic PATH directory containing only the requested host utilities
 * plus custom stub scripts, so real host binaries (caddy, systemctl, hc, tmux,
 * apt-get, brew, gh) never leak into installer tests.
 */
function makeIsolatedBin(opts: {
  stubs?: Record<string, string>;
  includeReal?: string[];
  realBunShim?: boolean;
} = {}): string {
  const dir = tmpDir();
  const essentials = [
    "awk",
    "bash",
    "cat",
    "chmod",
    "dirname",
    "env",
    "git",
    "grep",
    "head",
    "id",
    "ln",
    "ls",
    "mkdir",
    "mktemp",
    "mv",
    "printf",
    // Where there is no /proc (macOS), cuddy reads a process through ps, and saving a setting needs that.
    "ps",
    "pwd",
    "readlink",
    "rm",
    "sed",
    "sh",
    "sleep",
    "tr",
    "uname",
    ...(opts.includeReal ?? []),
  ];
  for (const name of essentials) {
    if (opts.stubs && name in opts.stubs) continue;
    const found = Bun.which(name);
    if (found) symlinkSync(found, join(dir, name));
  }
  if (opts.realBunShim) {
    writeFileSync(
      join(dir, "bun"),
      `#!/bin/sh
if [ "$1" = "install" ] && [ "$2" = "--silent" ]; then exit 0; fi
if [ "$1" = "extension/build.ts" ]; then exit 0; fi
exec "${process.execPath}" "$@"
`,
    );
    chmodSync(join(dir, "bun"), 0o755);
  }
  for (const [name, content] of Object.entries(opts.stubs ?? {})) {
    const file = join(dir, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  }
  return dir;
}

describe("macOS launchd LaunchAgent support", () => {
  test("renderLaunchAgent produces valid XML plist with strict XML escaping for all paths", () => {
    const values = {
      cuddy: `/Users/a&b/<c>"d's/cuddy/bin/cuddy`,
      path: `/opt/a&b/bin:/usr/bin:/bin`,
      home: `/Users/o'neil/<dev>&"home"`,
    };
    const xml = renderLaunchAgent(values);

    expect(xml).toContain(`<?xml version="1.0" encoding="UTF-8"?>`);
    expect(xml).toContain(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"`);
    expect(xml).toContain(`<key>Label</key>\n  <string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain(
      `<key>ProgramArguments</key>\n  <array>\n    <string>/Users/a&amp;b/&lt;c&gt;&quot;d&apos;s/cuddy/bin/cuddy</string>\n    <string>serve</string>\n  </array>`,
    );
    expect(xml).toContain(
      `<key>PATH</key>\n    <string>/opt/a&amp;b/bin:/usr/bin:/bin</string>`,
    );
    expect(xml).toContain(
      `<key>CUDDY_HOME</key>\n    <string>/Users/o&apos;neil/&lt;dev&gt;&amp;&quot;home&quot;</string>`,
    );
    expect(xml).toContain(`<key>RunAtLoad</key>\n  <true/>`);
    expect(xml).toContain(`<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>`);

    const expectedLogEscaped = `/Users/o&apos;neil/&lt;dev&gt;&amp;&quot;home&quot;/.cuddy/logs/serve.log`;
    expect(xml).toContain(`<key>StandardOutPath</key>\n  <string>${expectedLogEscaped}</string>`);
    expect(xml).toContain(`<key>StandardErrorPath</key>\n  <string>${expectedLogEscaped}</string>`);

    // No raw unescaped characters inside any <string>...</string> element.
    for (const match of xml.matchAll(/<string>([\s\S]*?)<\/string>/g)) {
      const inner = match[1];
      expect(inner).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
      expect(inner).not.toContain("<");
      expect(inner).not.toContain(">");
      expect(inner).not.toContain('"');
      expect(inner).not.toContain("'");
    }
  });

  test("darwin install, status, and uninstall manage the LaunchAgent plist without invoking launchctl", async () => {
    const home = tmpDir();
    const plist = launchAgentPath(home);
    const logPath = launchAgentLogPath(home);
    expect(unitPath(home, "darwin")).toBe(plist);
    expect(plist).toBe(join(home, "Library", "LaunchAgents", "com.cuddy.serve.plist"));
    expect(lingers("anyone", "darwin")).toBeNull();
    expect(unitValues(home, "darwin").values.path.split(":")).toContain("/opt/homebrew/bin");

    // Trap launchctl on PATH to guarantee we never invoke it.
    const trapDir = tmpDir();
    const trapMark = join(trapDir, "launchctl-ran");
    writeFileSync(join(trapDir, "launchctl"), `#!/bin/sh\necho "$@" >> "${trapMark}"\n`);
    chmodSync(join(trapDir, "launchctl"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${trapDir}:${prevPath ?? ""}`;

    try {
      // Status before install.
      const before = await captureConsole(() => status(["--json"], { platform: "darwin", home }));
      expect(JSON.parse(before.stdout)).toEqual({
        ok: true,
        unit: { path: plist, installed: false, current: false, enabled: false },
        cursor: null,
        statusCommand: LAUNCH_AGENT_STATUS_LINE,
      });

      // Install writes plist with safe 0644 permissions (no group/world write), creates logs dir, and prints enable + bootstrap line.
      const installed = await captureConsole(() => install(["--json"], { platform: "darwin", home }));
      expect(JSON.parse(installed.stdout)).toMatchObject({
        ok: true,
        path: plist,
        change: "written",
        run: `${LAUNCH_AGENT_ENABLE_LINE} && ${launchAgentBootstrapLine(plist)}`,
        lingers: null,
      });
      expect(existsSync(plist)).toBe(true);
      expect(lstatSync(plist).mode & 0o777).toBe(0o644);
      expect(existsSync(dirname(logPath))).toBe(true);
      const writtenText = readFileSync(plist, "utf8");
      expect(writtenText).toContain(`<string>${BIN_SRC}</string>`);
      expect(writtenText).toContain(`<string>${home}</string>`);
      expect(writtenText).toContain(`<string>${logPath}</string>`);

      // Second install repairs overly permissive modes (e.g. 0664) back to 0644 and prints bootstrap command.
      chmodSync(plist, 0o664);
      const unchanged = await captureConsole(() => install([], { platform: "darwin", home }));
      expect(lstatSync(plist).mode & 0o777).toBe(0o644);
      expect(stripAnsi(unchanged.stdout)).toContain(`Already current: ${plist}`);
      expect(stripAnsi(unchanged.stdout)).toContain(launchAgentBootstrapLine(plist));

      // Status reports installed, current, enabled, and launchctl print command.
      const statusJson = await captureConsole(() => status(["--json"], { platform: "darwin", home }));
      expect(JSON.parse(statusJson.stdout)).toEqual({
        ok: true,
        unit: { path: plist, installed: true, current: true, enabled: true },
        cursor: null,
        statusCommand: LAUNCH_AGENT_STATUS_LINE,
      });
      const statusHuman = await captureConsole(() => status([], { platform: "darwin", home }));
      expect(stripAnsi(statusHuman.stdout)).toContain(LAUNCH_AGENT_STATUS_LINE);

      // Drift triggers update with full bootout/enable/bootstrap reload sequence (never kickstart, which keeps stale plist).
      writeFileSync(plist, writtenText.replace("<false/>", "<true/>"));
      expect(unitState(writtenText, home, "darwin").current).toBe(false);
      const updated = await captureConsole(() => install(["--json"], { platform: "darwin", home }));
      expect(JSON.parse(updated.stdout)).toMatchObject({
        ok: true,
        path: plist,
        change: "updated",
        run: launchAgentReloadLine(plist),
      });
      expect(readFileSync(plist, "utf8")).toBe(writtenText);

      // Uninstall removes plist cleanly and prints bootout note.
      const removed = await captureConsole(() => uninstall(["--json"], { platform: "darwin", home }));
      expect(JSON.parse(removed.stdout)).toEqual({
        ok: true,
        path: plist,
        removed: true,
        run: LAUNCH_AGENT_BOOTOUT_LINE,
      });
      expect(existsSync(plist)).toBe(false);

      const removedAgain = await captureConsole(() => uninstall([], { platform: "darwin", home }));
      expect(stripAnsi(removedAgain.stdout)).toContain("nothing to remove");
      expect(stripAnsi(removedAgain.stdout)).toContain(LAUNCH_AGENT_BOOTOUT_LINE);

      expect(existsSync(trapMark)).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe("install.sh and uninstall.sh onboarding flows", () => {
  test("install.sh --yes succeeds without Caddy, creates ~/.zshrc, symlinks cuddy, prints Chrome steps; uninstall.sh --yes cleans up cleanly", () => {
    const home = tmpDir();
    const scratchHome = join(home, "alt");
    const fakeBin = makeIsolatedBin({
      stubs: {
        bun: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n`,
      },
    });

    const installRes = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: {
        HOME: home,
        CUDDY_HOME: scratchHome,
        SHELL: "/bin/zsh",
        PATH: fakeBin,
      },
      encoding: "utf8",
    });
    expect(installRes.status).toBe(0);
    const out = stripAnsi(installRes.stdout);
    expect(out).toContain("caddy not found");
    expect(out).toContain("Workspaces and the Chrome extension still work");
    expect(out).toContain("chrome://extensions");
    expect(out).toContain(join(ROOT, "extension", "dist"));
    expect(out).toContain("cuddy chrome token");
    expect(out).toContain("Saved Hubs");

    // ~/.local/bin/cuddy symlinked to repo bin/cuddy.
    const binLink = join(home, ".local", "bin", "cuddy");
    expect(lstatSync(binLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(binLink)).toBe(BIN_SRC);

    // ~/.zshrc was created with the managed block (including ~/.local/bin and ~/.bun/bin guard).
    const zshrc = join(home, ".zshrc");
    expect(existsSync(zshrc)).toBe(true);
    const rcText = readFileSync(zshrc, "utf8");
    expect(rcText).toContain("# >>> cuddy managed >>>");
    expect(rcText).toContain("$HOME/.local/bin");
    expect(rcText).toContain("$HOME/.bun/bin");
    expect(rcText).toContain('eval "$(cuddy completion zsh)"');
    expect(rcText).toContain("# <<< cuddy managed <<<");

    // Uninstall removes symlink and strips ~/.zshrc managed block cleanly with zero errors.
    const uninstallRes = spawnSync("bash", [UNINSTALL_SCRIPT, "--yes"], {
      env: {
        HOME: home,
        CUDDY_HOME: scratchHome,
        SHELL: "/bin/zsh",
        PATH: fakeBin,
      },
      encoding: "utf8",
    });
    expect(uninstallRes.status).toBe(0);
    expect(uninstallRes.stderr).toBe("");
    expect(existsSync(binLink)).toBe(false);
    expect(readFileSync(zshrc, "utf8")).toBe("");
  });

  test("an rc file whose cuddy markers aren't one begin before one end is left untouched, by install and uninstall", () => {
    const home = tmpDir();
    const zshrc = join(home, ".zshrc");
    const text = 'a\n# >>> cuddy managed >>>\nx\n# <<< cuddy managed <<<\nb\n# >>> cuddy managed >>>\nkept after\n';
    writeFileSync(zshrc, text);
    const fakeBin = makeIsolatedBin({ stubs: { bun: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n` } });
    const env = { HOME: home, SHELL: "/bin/zsh", PATH: fakeBin };
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], { env, encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(stripAnsi(res.stdout)).toContain("already has cuddy block");
    expect(readFileSync(zshrc, "utf8")).toBe(text);
    const un = spawnSync("bash", [UNINSTALL_SCRIPT, "--yes"], { env, encoding: "utf8" });
    expect(un.status).toBe(0);
    expect(stripAnsi(un.stdout)).toContain("remove the block by hand");
    expect(readFileSync(zshrc, "utf8")).toBe(text);
  });

  test("install.sh --yes warns clearly when Bun is older than 1.4.3 instead of staying silent", () => {
    const home = tmpDir();
    const fakeBin = makeIsolatedBin({
      stubs: {
        bun: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.3.9"; fi\nexit 0\n`,
      },
    });
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: join(home, "alt"), SHELL: "/bin/zsh", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(stripAnsi(res.stdout)).toContain("older than 1.4.3");
  });

  test("interactive install.sh on Linux configures tmux, custom org, and serve_host while preserving comments and skipping declined Caddy", () => {
    const home = tmpDir();
    const cuddyDir = join(home, ".cuddy");
    mkdirSync(cuddyDir, { recursive: true });
    const configPath = join(cuddyDir, "config.yaml");
    writeFileSync(configPath, "# keep this comment\nquiet_nudges: true\n");

    const aptMark = join(home, "apt-called");
    const fakeBin = makeIsolatedBin({
      realBunShim: true,
      stubs: {
        uname: `#!/bin/sh\necho "Linux"\n`,
        tmux: `#!/bin/sh\necho "tmux 3.4"\n`,
        "apt-get": `#!/bin/sh\necho "$@" >> "${aptMark}"\nexit 99\n`,
      },
    });

    // Interactive prompt sequence:
    // 1. Terminal multiplexer (hc or tmux) [tmux]: tmux
    // 2. Install optional Caddy via Cloudsmith apt repo? [y/N]: n
    // 3. Install optional GitHub CLI via apt-get? [y/N]: n
    // 4. Create ~/.zshrc and add cuddy shell wrapper? [y/N]: y
    // 5. Ticket slug prefix (org) [cuddy]: testorg
    // 6. Allow LAN access (serve_host: 0.0.0.0)? [y/N]: y
    const answers = ["tmux", "n", "n", "y", "testorg", "y"].join("\n") + "\n";

    const res = spawnSync("bash", [INSTALL_SCRIPT], {
      input: answers,
      env: {
        HOME: home,
        CUDDY_HOME: home,
        SHELL: "/bin/zsh",
        PATH: fakeBin,
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(existsSync(aptMark)).toBe(false);

    const cfg = readFileSync(configPath, "utf8");
    expect(cfg).toContain("# keep this comment");
    expect(cfg).toContain("quiet_nudges: true");
    expect(cfg).toContain("terminal_backend: tmux");
    expect(cfg).toContain("org: testorg");
    expect(cfg).toContain("serve_host: 0.0.0.0");

    expect(existsSync(join(home, ".zshrc"))).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain('eval "$(cuddy completion zsh)"');
  });

  test("install.sh --yes sets terminal_backend=tmux when tmux is present without hc, and never overwrites an existing terminal_backend", () => {
    const home = tmpDir();
    const fakeBin = makeIsolatedBin({
      realBunShim: true,
      stubs: {
        tmux: `#!/bin/sh\necho "tmux 3.4"\n`,
      },
    });

    const first = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/bash", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(first.status).toBe(0);
    expect(readFileSync(join(home, ".cuddy", "config.yaml"), "utf8")).toContain("terminal_backend: tmux");
    expect(existsSync(join(home, ".bashrc"))).toBe(true);

    // Existing explicit terminal_backend (including quoted YAML keys like "terminal_backend": hc) is preserved by --yes even when only tmux is on PATH.
    const home2 = tmpDir();
    mkdirSync(join(home2, ".cuddy"), { recursive: true });
    writeFileSync(join(home2, ".cuddy", "config.yaml"), '"terminal_backend": hc\n');

    const second = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home2, CUDDY_HOME: home2, SHELL: "/bin/zsh", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(second.status).toBe(0);
    expect(readFileSync(join(home2, ".cuddy", "config.yaml"), "utf8")).toBe('"terminal_backend": hc\n');

    // Interactive mode also respects quoted YAML values (terminal_backend: "tmux") as the default.
    const home3 = tmpDir();
    mkdirSync(join(home3, ".cuddy"), { recursive: true });
    writeFileSync(join(home3, ".cuddy", "config.yaml"), 'terminal_backend: "tmux"\n');
    const fakeBinBoth = makeIsolatedBin({
      realBunShim: true,
      stubs: {
        uname: `#!/bin/sh\necho "Darwin"\n`,
        hc: `#!/bin/sh\necho "hc 0.1.21"\n`,
        tmux: `#!/bin/sh\necho "tmux 3.4"\n`,
      },
    });
    // Darwin interactive prompts (no brew/launchctl):
    // 1. Install Homebrew now? [y/N]: n
    // 2. Terminal multiplexer [tmux]: (Enter keeps quoted default tmux!)
    // 3. Create ~/.zshrc? [y/N]: n
    // 4. Ticket slug prefix (org) [cuddy]: macorg
    // 5. Allow LAN access? [y/N]: y
    const darwinRes = spawnSync("bash", [INSTALL_SCRIPT], {
      input: ["n", "", "n", "macorg", "y"].join("\n") + "\n",
      env: { HOME: home3, CUDDY_HOME: home3, SHELL: "/bin/zsh", PATH: fakeBinBoth, CUDDY_BREW_PATHS: "" },
      encoding: "utf8",
    });
    expect(darwinRes.status).toBe(0);
    const darwinOut = stripAnsi(darwinRes.stdout);
    expect(darwinOut).toContain("Install Homebrew now");
    expect(darwinOut).toContain("Terminal multiplexer to configure (hc or tmux) [tmux]:");
    expect(darwinOut).toContain("LAN enabled on 0.0.0.0:8558");
    const cfg3 = readFileSync(join(home3, ".cuddy", "config.yaml"), "utf8");
    expect(cfg3).toContain("tmux");
    expect(cfg3).toContain("org: macorg");
    expect(cfg3).toContain("serve_host: 0.0.0.0");
  });

  test("macOS install.sh and uninstall.sh manage com.cuddy.serve LaunchAgent safely and preserve existing ~/.zshrc lines", () => {
    const home = tmpDir();
    const ctlLog = join(home, "launchctl.log");
    const plistFile = launchAgentPath(home);

    // Pre-existing ~/.zshrc content must survive install + uninstall intact with zero stray blank lines.
    const zshrc = join(home, ".zshrc");
    writeFileSync(zshrc, "export EDITOR=vim\n");

    // Pre-existing plist pointing at ANOTHER checkout must NOT be overwritten under --yes.
    const otherPlist = renderLaunchAgent({
      cuddy: "/other/checkout/bin/cuddy",
      path: "/usr/bin:/bin",
      home,
    });
    mkdirSync(dirname(plistFile), { recursive: true });
    writeFileSync(plistFile, otherPlist);

    const fakeBin = makeIsolatedBin({
      stubs: {
        uname: `#!/bin/sh\necho "Darwin"\n`,
        bun: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n`,
        launchctl: `#!/bin/sh\necho "$*" >> "${ctlLog}"\nexit 0\n`,
      },
    });

    const guardRes = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/zsh", PATH: fakeBin, CUDDY_BREW_PATHS: "" },
      encoding: "utf8",
    });
    expect(guardRes.status).toBe(0);
    expect(stripAnsi(guardRes.stdout)).toContain("another checkout");
    expect(readFileSync(plistFile, "utf8")).toBe(otherPlist);
    expect(existsSync(ctlLog)).toBe(false);

    // Uninstall leaves another checkout's plist alone too.
    const uninstallOther = spawnSync("bash", [UNINSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/zsh", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(uninstallOther.status).toBe(0);
    expect(readFileSync(plistFile, "utf8")).toBe(otherPlist);
    expect(readFileSync(zshrc, "utf8")).toBe("export EDITOR=vim\n");

    // Now write a plist owned by THIS repo and verify uninstall unloads + removes it.
    const ownedPlist = renderLaunchAgent({
      cuddy: BIN_SRC,
      path: "/usr/bin:/bin",
      home,
    });
    writeFileSync(plistFile, ownedPlist);
    const uninstallOwned = spawnSync("bash", [UNINSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/zsh", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(uninstallOwned.status).toBe(0);
    expect(existsSync(plistFile)).toBe(false);
    expect(readFileSync(ctlLog, "utf8")).toContain("bootout");
    expect(readFileSync(ctlLog, "utf8")).toContain(LAUNCH_AGENT_LABEL);
  });

  test("fresh macOS install creates ~/.zshrc even when SHELL=/bin/sh, detects ~/.bun/bin/bun off PATH, and retries bootstrap after async bootout", () => {
    const home = tmpDir();
    const ctlLog = join(home, "launchctl.log");
    const loadedFlag = join(home, "agent.loaded");
    const bootCountFile = join(home, "boot.count");
    const plistFile = launchAgentPath(home);

    // Pre-populate an existing owned plist + loaded agent so bootout -> wait -> retry bootstrap is exercised.
    mkdirSync(dirname(plistFile), { recursive: true });
    writeFileSync(plistFile, renderLaunchAgent({ cuddy: BIN_SRC, path: "/usr/bin:/bin", home }));
    writeFileSync(loadedFlag, "1");
    writeFileSync(bootCountFile, "0");

    // Put bun ONLY in ~/.bun/bin/bun (not in fakeBin PATH) to verify install.sh finds it without curling bun.sh.
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    writeFileSync(join(home, ".bun", "bin", "bun"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n`);
    chmodSync(join(home, ".bun", "bin", "bun"), 0o755);

    const fakeBin = makeIsolatedBin({
      stubs: {
        uname: `#!/bin/sh\necho "Darwin"\n`,
        curl: `#!/bin/sh\necho "curl should not run" >&2\nexit 99\n`,
        launchctl: `#!/bin/sh
echo "$*" >> "${ctlLog}"
case "$1" in
  print)
    [ -f "${loadedFlag}" ] && exit 0 || exit 113
    ;;
  bootout)
    rm -f "${loadedFlag}"
    exit 0
    ;;
  bootstrap)
    n=$(cat "${bootCountFile}")
    n=$((n + 1))
    printf '%s' "$n" > "${bootCountFile}"
    if [ "$n" -eq 1 ]; then
      echo "Bootstrap failed: 5: Input/output error" >&2
      exit 5
    fi
    exit 0
    ;;
esac
exit 0
`,
      },
    });

    const res = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/sh", PATH: fakeBin, CUDDY_BREW_PATHS: "" },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(existsSync(join(home, ".zshrc"))).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain('eval "$(cuddy completion zsh)"');
    const logged = readFileSync(ctlLog, "utf8");
    expect(logged).toContain(`bootout gui/`);
    expect(logged).toContain(`enable gui/`);
    expect(logged).toContain(`bootstrap gui/`);
    expect(logged).toContain(plistFile);
    expect(readFileSync(bootCountFile, "utf8")).toBe("2");
    expect(stripAnsi(res.stdout)).toContain("Hub is running");
  });

  test("macOS install.sh --yes refuses to bootout a foreign loaded LaunchAgent even when ~/Library/LaunchAgents plist is absent", () => {
    const home = tmpDir();
    const ctlLog = join(home, "launchctl.log");
    const fakeBin = makeIsolatedBin({
      stubs: {
        uname: `#!/bin/sh\necho "Darwin"\n`,
        bun: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n`,
        launchctl: `#!/bin/sh\nif [ "$1" = "print" ]; then\n  echo "  path = /other/checkout/com.cuddy.serve.plist"\n  echo "  program = /other/checkout/bin/cuddy"\n  exit 0\nfi\necho "$*" >> "${ctlLog}"\nexit 0\n`,
      },
    });
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--yes"], {
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/zsh", PATH: fakeBin, CUDDY_BREW_PATHS: "" },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(stripAnsi(res.stdout)).toContain("another checkout");
    expect(existsSync(ctlLog)).toBe(false);
  });

  test("interactive install.sh when neither hc nor tmux is installed handles hc -> switch to tmux cleanly without dying", () => {
    const home = tmpDir();
    const fakeBin = makeIsolatedBin({
      realBunShim: true,
    });

    // Prompts:
    // 1. Terminal multiplexer [hc]: hc
    // 2. hc missing -> Switch to tmux instead? [y/N]: y
    // (tmux missing, no apt-get/brew -> prints package manager hint, no prompt)
    // (caddy missing, no apt-get/brew -> warns and continues)
    // (gh missing, no apt-get/brew -> warns and continues)
    // 3. Create ~/.zshrc? [y/N]: n
    // 4. Ticket slug prefix (org) [cuddy]: (Enter keeps default)
    // 5. Allow LAN access? [y/N]: n
    const answers = ["hc", "y", "n", "", "n"].join("\n") + "\n";

    const res = spawnSync("bash", [INSTALL_SCRIPT], {
      input: answers,
      env: { HOME: home, CUDDY_HOME: home, SHELL: "/bin/zsh", PATH: fakeBin },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const out = stripAnsi(res.stdout);
    expect(out).toContain("Herdr Core (hc) is not on PATH yet");
    expect(readFileSync(join(home, ".cuddy", "config.yaml"), "utf8")).toContain("terminal_backend: tmux");
  });
});
