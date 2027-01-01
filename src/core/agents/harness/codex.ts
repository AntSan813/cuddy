/**
 * Codex as a harness: started, identified, given the cuddy tools.
 * Its blocked messages are untested under hc, so it has no describeBlocked
 * and hc's message shows verbatim. It reports no status to hc,
 * so hc names no app for it: a session is known by its program, `codex`.
 *
 * Codex has no flag that takes a settings file, and its config lives in
 * ~/.codex, which cuddy doesn't write. So everything a session needs is on
 * its command line, as `-c key=<TOML>` overrides for that session alone,
 * and `wire` writes nothing:
 * - `--no-alt-screen`, so terminals can read its screen, and `--no-daemon`,
 *   so the session is its own process tree, which a stop ends;
 * - the cuddy tools as `mcp_servers.cuddy`, pre-approved for the session;
 * - trust seeded for the workspace folder (`projects`), as a per-session
 *   override so an unattended start doesn't stop on the trust dialog without
 *   mutating `~/.codex/config.toml`;
 * - the identity hook as a `hooks.SessionStart` override, with
 *   `--dangerously-bypass-hook-trust`, since persisted hook trust is again
 *   ~/.codex's. The binary lists `session_flags` among its hook sources.
 * - trust auto as `--dangerously-bypass-approvals-and-sandbox`: no prompts,
 *   and no sandbox, which would keep it from git push and gh;
 * - resume as `codex resume <id>`.
 * The hook and the trust override are untested against the binary.
 */
import { codexReader } from "../../transcripts/readers/codex";
import type { Harness, WorkspaceInfo } from "../harness";
import { identityHookArgs } from "../hooks";
import { codexUsage } from "../usage";
import { checkAvailable, type ProbeSpec } from "./probe";
import { CALLER_ENV_VARS, hookCommand, launchEnv, launchLine, MCP_SERVER_NAME, mcpServer, stdioServerOf } from "./shared";

/** Its login is ~/.codex/auth.json, unless kept in the OS keyring: checked on Linux only. */
export const CODEX_PROBE: ProbeSpec = { binary: "codex", login: { files: [".codex/auth.json"], on: ["Linux"] } };

type TomlValue = string | number | boolean | readonly TomlValue[] | { readonly [key: string]: TomlValue };

/** A TOML basic string. Control characters as \uXXXX, which every parser reads alike (Bun's reads "\t" as a form feed). */
const tomlString = (s: string) =>
  `"${[...s]
    .map((ch) => {
      const code = ch.codePointAt(0)!;
      if (ch === '"' || ch === "\\") return `\\${ch}`;
      return code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
    })
    .join("")}"`;
const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

/** A value as inline TOML: what `-c key=<value>` parses. */
export function toml(v: TomlValue): string {
  if (typeof v === "string") return tomlString(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(toml).join(", ")}]`;
  return `{${Object.entries(v as Record<string, TomlValue>)
    .map(([k, x]) => `${tomlKey(k)} = ${toml(x)}`)
    .join(", ")}}`;
}

const commandHook = (line: string) => [{ hooks: [{ type: "command", command: line }] }];

/**
 * The cuddy tools as Codex's `mcp_servers.cuddy` override, approved. Codex
 * hands a server only a few of its own variables; `forward` names more to
 * pass on (its `env_vars`).
 */
export const codexMcpOverride = (ws: Pick<WorkspaceInfo, "root">, forward: readonly string[] = []): string =>
  `mcp_servers.${MCP_SERVER_NAME}=${toml({ ...mcpServer(ws), default_tools_approval_mode: "approve", ...(forward.length > 0 ? { env_vars: forward } : {}) })}`;

/** The `-c` overrides that wire a session: tools, trust and identity. */
export function codexOverrides(ws: WorkspaceInfo): string[] {
  return [
    codexMcpOverride(ws, CALLER_ENV_VARS),
    // The whole table, not `projects."<path>"…`: Codex splits an override's key on its dots, a path's too.
    `projects=${toml({ [ws.root]: { trust_level: "trusted" } })}`,
    `hooks.SessionStart=${toml(commandHook(hookCommand(identityHookArgs("codex"))))}`,
  ];
}

export const codexHarness: Harness = {
  id: "codex",
  binary: "codex",
  apps: [],
  can: { identity: true, tools: true, resume: true, remoteChat: false, usage: true },
  available: (machine) => checkAvailable(CODEX_PROBE, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "codex",
        "--no-alt-screen",
        "--no-daemon",
        ...codexOverrides(o.workspace).flatMap((c) => ["-c", c]),
        "--dangerously-bypass-hook-trust",
        ...(o.trust === "auto" ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["-c", `model_reasoning_effort=${toml(o.effort)}`] : []),
        ...(o.resume ? ["resume", o.resume.sessionId] : []),
        ...(line ? [line] : []),
      ],
      // An API key in his environment would bill the API instead of his ChatGPT plan.
      ...launchEnv(o, ["CODEX_API_KEY", "OPENAI_API_KEY"]),
    };
  },
  // Everything is on its command line (codexOverrides): nothing to write.
  wire: async () => ({ wrote: [], skipped: [] }),
  // Outside a workspace: the tools alone, on its command line, written nowhere. It has no run, so no workspace finds it:
  // the server is passed what says which terminal it runs in, so a chat he adopts later is known by its tools.
  runlessArgv: async (folder) => ({ argv: ["codex", "-c", codexMcpOverride({ root: folder }, CALLER_ENV_VARS)], wrote: [] }),
  wiredTools(ws) {
    // Read back as Codex reads its override: the TOML after `mcp_servers.cuddy=`.
    const key = `mcp_servers.${MCP_SERVER_NAME}=`;
    const override = codexOverrides(ws).find((c) => c.startsWith(key));
    if (override === undefined) return null;
    const { value } = Bun.TOML.parse(`value = ${override.slice(key.length)}`) as { value: unknown };
    return { kind: "mcp", ...stdioServerOf(value, `codex's ${key.slice(0, -1)} override`) };
  },
  transcripts: () => codexReader,
  usage: () => codexUsage(),
};
