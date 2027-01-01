/**
 * Localhost HTTP client for calling `cuddy serve`'s `/chrome/rpc` endpoint,
 * shared by `cuddy mcp` (`browser_tabs`, `browser_connect`, `browser_snapshot`,
 * the page actions, `browser_console`, `browser_network`, ...) and
 * `cuddy chrome tabs|connect|snapshot|click|console|...` (for harnesses
 * without MCP tools).
 */
import type { BrowserActionMethod } from "./chrome-actions";
import type { DiagnosticsMethod } from "./chrome-diagnostics";
import { readChromeToken } from "./chrome-token";
import { readServeInfo } from "./serve-info";
import type { ToolResult } from "./service-tools";
import { agentHere, callerEnvOf } from "./ticket-filing";
import { CuddyError } from "../ui";

export type ChromeRpcMethod =
  | "browser_tabs"
  | "browser_connect"
  | "browser_snapshot"
  | BrowserActionMethod
  | DiagnosticsMethod
  | "browser_threads"
  | "browser_thread_create"
  | "browser_reply"
  | "browser_link"
  | "browser_resolve"
  | "browser_done"
  | "threads.ticket_done";

export interface ChromeCallerIdentity {
  sessionKey?: string | null;
  runId: number | null;
  hcTerminalId: string | null;
  folder: string;
  actor?: "you" | "agent";
}

/**
 * Who calls, as the one seam every surface uses finds it (ticket-filing.ts
 * agentHere): its run, read afresh, where it runs, and whether the caller is
 * an agent (`CUDDY_LAUNCH_ID`, `CUDDY_ORCHESTRATOR_PROJECT`, a live run's own
 * terminal, or explicit `opts.actor: "agent"` from MCP) vs a human shell
 * (`actor: "you"`).
 */
export function resolveChromeCaller(
  wsDir: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { actor?: "you" | "agent" },
): ChromeCallerIdentity {
  const caller = callerEnvOf(env);
  let runId: number | null = null;
  let terminalHasLiveRun = false;
  try {
    if (caller.terminal && !caller.launchId) {
      terminalHasLiveRun =
        agentHere({
          launchId: null,
          folder: null,
          terminal: caller.terminal,
          orchestratorProject: caller.orchestratorProject ?? null,
        }).run !== null;
    }
    runId =
      agentHere({
        launchId: caller.launchId,
        folder: wsDir,
        terminal: caller.terminal,
        orchestratorProject: caller.orchestratorProject ?? null,
      }).run?.id ?? null;
  } catch {
    // Allow resolving by HC_TERMINAL_ID, tmux pane, or folder even if ledger isn't ready.
  }
  const actor: "you" | "agent" =
    opts?.actor ?? (caller.launchId || caller.orchestratorProject || terminalHasLiveRun ? "agent" : "you");
  const sessionKey = caller.terminal?.backend === "tmux" ? `tmux:${caller.terminal.ref.id}` : undefined;
  return {
    ...(sessionKey ? { sessionKey } : {}),
    runId,
    // Only hc's own: an id without its socket beside it is stale or another's, and would bind another session's tab.
    hcTerminalId: caller.terminal?.backend === "hc" ? caller.terminal.ref.id : null,
    folder: wsDir,
    actor,
  };
}

export async function callChromeRpc(
  method: ChromeRpcMethod,
  caller: ChromeCallerIdentity,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ToolResult> {
  const serve = readServeInfo(env);
  if (!serve) {
    throw new CuddyError("cuddy serve isn't running on localhost.", "SERVE_NOT_RUNNING", {
      hint: "Start `cuddy serve` so the Chrome extension can connect.",
    });
  }
  const token = readChromeToken();
  if (!token) {
    throw new CuddyError("cuddy Chrome token hasn't been initialized yet.", "CHROME_TOKEN_MISSING", {
      hint: "Run `cuddy chrome token` or start `cuddy serve`.",
    });
  }

  let res: Response;
  try {
    res = await fetch(`http://${serve.host}:${serve.port}/chrome/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ method, caller, args }),
    });
  } catch (err) {
    throw new CuddyError(
      `Couldn't reach cuddy serve on http://${serve.host}:${serve.port}: ${err instanceof Error ? err.message : String(err)}`,
      "SERVE_UNREACHABLE",
      { hint: "Check that `cuddy serve` is running." },
    );
  }

  const payload = (await res.json().catch(() => null)) as ToolResult | null;
  if (!payload || typeof payload !== "object") {
    throw new CuddyError(`cuddy serve returned an invalid Chrome RPC response (HTTP ${res.status}).`, "CHROME_RPC_INVALID");
  }
  return payload;
}
