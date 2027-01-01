/**
 * readiness.ts: whether each harness's sessions get the cuddy tools, for
 * real: its wiring written into a scratch folder and read back, cuddy's MCP
 * server spoken to over stdio as the wiring starts it, and pi's extension
 * loaded and one of its tools answered by `cuddy __tool-call`. Then
 * doctor.ts's judgement of it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { HARNESS, type Harness } from "../src/core/agents/harness";
import { probeReadiness, type Readiness } from "../src/core/agents/harness/readiness";
import { checkReadiness } from "../src/core/doctor";
import { HARNESSES } from "../src/core/harness-id";
import { serverFor } from "../src/mcp/tools";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(cleanupTmpDirs);

/** A harness as this machine would have it installed and logged in: only its binary step is a stand-in's. */
const installed = (h: Harness): Harness => ({ ...h, available: async () => ({ ok: true }) });

const toolCount = serverFor(tmpDir(), {}).tools.length;

describe("probeReadiness", () => {
  test.each([...HARNESSES])("%s: its wiring read back, and every cuddy tool reached through it", async (id) => {
    const tmp = tmpDir();
    const r = await probeReadiness(installed(HARNESS[id]), { tmp });
    expect(r.harness).toBe(id);
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([
      ["binary", true],
      ["wiring", true],
      ["tools", true],
    ]);
    const tools = r.steps.find((s) => s.step === "tools")!.detail;
    expect(tools).toContain(`all ${toolCount} cuddy tools`);
    if (id === "pi") expect(tools).toContain("answered through cuddy __tool-call");
    // Its scratch folder is gone.
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("a binary that isn't there is said, and the rest still checked", async () => {
    const r = await probeReadiness({ ...HARNESS.agy, available: async () => ({ ok: false, why: "agy isn't on the login PATH on box" }) }, { tmp: tmpDir() });
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([
      ["binary", false],
      ["wiring", true],
      ["tools", true],
    ]);
  });

  test("an MCP server that never answers, one that lists the wrong tools, and wiring that names none", async () => {
    const dir = tmpDir();
    const script = (name: string, body: string) => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    // It closes its input at once, as a server that dies on start does: the probe's write may find no reader.
    const silent = script("silent", "exec 0<&-; echo 'broken' >&2; exit 3");
    const short = script(
      "short",
      `read a; read b; read c
echo '{"jsonrpc":"2.0","id":"cuddy-readiness-init","result":{"serverInfo":{"name":"cuddy"}}}'
echo '{"jsonrpc":"2.0","id":"cuddy-readiness-list","result":{"tools":[{"name":"ticket_view"},{"name":"made_up"}]}}'`,
    );
    const as = (wired: ReturnType<Harness["wiredTools"]>): Harness => ({ ...installed(HARNESS.claude), wiredTools: () => wired });
    // Run through sh, not exec'd: a script just written can be "busy" to exec while other tests fork.
    const viaSh = (path: string) => ({ kind: "mcp" as const, command: "sh", args: [path], env: {} });

    const dead = await probeReadiness(as(viaSh(silent)), { tmp: tmpDir() });
    expect(dead.steps.at(-1)).toEqual({ step: "tools", ok: false, detail: "its MCP server didn't answer initialize: broken" });

    const missing = await probeReadiness(as({ kind: "mcp", command: join(dir, "no-such-server"), args: [], env: {} }), { tmp: tmpDir() });
    expect(missing.steps.at(-1)!.ok).toBe(false);
    expect(missing.steps.at(-1)!.detail).toContain("no-such-server didn't start");

    const wrong = await probeReadiness(as(viaSh(short)), { tmp: tmpDir() });
    expect(wrong.steps.at(-1)!.ok).toBe(false);
    expect(wrong.steps.at(-1)!.detail).toContain(`lists 2 tools, not cuddy's ${toolCount}`);
    expect(wrong.steps.at(-1)!.detail).toContain("unknown made_up");
    expect(wrong.steps.at(-1)!.detail).toContain("missing ticket_list");

    const none = await probeReadiness(as(null), { tmp: tmpDir() });
    expect(none.steps.at(-1)).toEqual({ step: "wiring", ok: false, detail: "its wiring names no cuddy tools" });
  });

  test("a server that hangs is killed at the time limit", async () => {
    const dir = tmpDir();
    const hang = join(dir, "hang");
    writeFileSync(hang, "exec sleep 30\n");
    const r = await probeReadiness({ ...installed(HARNESS.claude), wiredTools: () => ({ kind: "mcp", command: "sh", args: [hang], env: {} }) }, { tmp: tmpDir(), timeoutMs: 300 });
    expect(r.steps.at(-1)).toEqual({ step: "tools", ok: false, detail: "its MCP server didn't answer within 0.3 s" });
  });

  test("pi's extension that registers no tools fails, naming what is missing", async () => {
    const dir = tmpDir();
    const empty = join(dir, "empty-extension.ts");
    writeFileSync(empty, "export default function () {}\n");
    const r = await probeReadiness({ ...installed(HARNESS.pi), wiredTools: () => ({ kind: "extension", file: empty }) }, { tmp: tmpDir() });
    expect(r.steps.at(-1)!.ok).toBe(false);
    expect(r.steps.at(-1)!.detail).toContain(`its extension registers 0 tools, not cuddy's ${toolCount}`);
    expect(existsSync(empty)).toBe(true);
  });
});

describe("doctor's judgement (checkReadiness)", () => {
  const steps = (binary: boolean | null, wiring: boolean, tools?: boolean): Readiness["steps"] => [
    { step: "binary", ok: binary, detail: "b" },
    { step: "wiring", ok: wiring, detail: "w" },
    ...(tools === undefined ? [] : [{ step: "tools" as const, ok: tools, detail: "t" }]),
  ];

  test("passed when all three hold; unknown when only the binary is missing; failed when wiring or tools are", () => {
    expect(checkReadiness({ harness: "pi", steps: steps(true, true, true) })).toEqual({ name: "pi tools", state: "passed", detail: "binary: b\nwiring: w\ntools: t" });
    expect(checkReadiness({ harness: "pi", steps: steps(false, true, true) }).state).toBe("unknown");
    expect(checkReadiness({ harness: "pi", steps: steps(null, true, true) }).state).toBe("unknown");
    for (const s of [steps(true, true, false), steps(true, false), steps(false, false)]) {
      const c = checkReadiness({ harness: "agy", steps: s });
      expect(c.state).toBe("failed");
      expect(c.fix).toContain('cuddy mcp "$PWD" < /dev/null');
    }
  });
});
