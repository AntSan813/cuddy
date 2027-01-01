import { spawnSync } from "child_process";
import { refuseAgentCli } from "../cli/verbs";
import { withJsonErrors } from "../core/cli-json";
import {
  getActiveAgentForTicket,
  listAgents,
  stopAgent,
  type Agent,
  type AgentStatus,
} from "../core/agents";
import { handleHook } from "../core/agent-hook";
import { HOOK_KINDS_USAGE, hookAnswer, runAgentHook } from "../core/agents/hooks";
import { logWarn } from "../core/logger";
import { getTicketById, getTicketBySlugOrThrow } from "../core/tickets";
import { findProjectRoot, loadConfig, resetConfigCache } from "../core/config";
import { capturePane } from "../core/tmux";
import { parseArgs } from "../core/args";
import {
  bold,
  cyan,
  dim,
  green,
  header,
  info,
  log,
  nextSteps,
  red,
  success,
  table,
  timeSince,
  yellow,
  CuddyError,
} from "../ui";

const SUB_USAGE = `Usage: cuddy agent <list|status|attach|logs|stop|hook> [args]

  For the agents cuddy v1 started in tmux, which v2's pages and verbs don't
  show: one still running after the switch is seen and stopped here. An
  agent \`cuddy start\` started is on the Deck and Fleet, and \`cuddy peek\`
  and \`cuddy stop\` reach it.

  list [--project <name>] [--status <s>] [--all]
       Table of v1's agents. Default scope: current project (cwd-detected).

  status <ticket-slug>
       Show one agent's last-event details.

  attach <ticket-slug>
       Foreground tmux to the agent's window. Detach with Ctrl-b d.

  logs <ticket-slug>
       Print the most recent visible buffer of the agent's tmux pane.

  stop <ticket-slug>
       Kill the agent's tmux session and mark it stopped.

  hook <agent-id> <kind> [<exit-code>]
       Internal — what a v1 agent's Claude Code hooks run, from the
       settings.json v1 wrote for it (reads JSON from stdin), and with
       kind "exit" its pane when its program ends. It records the event
       and refuses nothing.

  hook session-start <harness>
       Internal — the hook a workspace's agent settings run: the session
       reports its id (reads the harness's JSON from stdin).

  An agent is live while its tmux session (or, for agents from before
  per-ticket sessions, its window) exists: idle at its prompt counts.`;

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub) throw new CuddyError(SUB_USAGE, "USAGE");
  const rest = args.slice(1);
  switch (sub) {
    case "stop":
      return runStop(rest);
    case "list":
    case "ls":
      return runList(rest);
    case "status":
      return runStatus(rest);
    case "attach":
      return runAttach(rest);
    case "logs":
      return runLogs(rest);
    case "hook":
      return runHook(rest);
    default:
      throw new CuddyError(`Unknown agent subcommand: ${sub}\n${SUB_USAGE}`, "USAGE");
  }
}

// ── stop ────────────────────────────────────────────────────────────────────

async function runStop(args: string[]): Promise<void> {
  await withJsonErrors(args.includes("--json"), () => refuseAgentCli("cuddy agent stop"));
  const slug = onlySlug(args, "Usage: cuddy agent stop <ticket-slug>");
  const result = stopAgent(liveAgentOf(slug));
  if (result.sessionKilled) {
    success(`Stopped ${bold(slug)} — tmux session killed`);
  } else {
    success(`Stopped ${bold(slug)} ${dim("(session was already gone)")}`);
  }
}

// ── list ────────────────────────────────────────────────────────────────────

async function runList(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    { project: "string", status: "string", all: "boolean" },
    "Usage: cuddy agent list [--project <name>] [--status <s>] [--all]",
  );
  const { all, status, project: projectFlag } = flags;

  let project: string | undefined;
  if (projectFlag) project = projectFlag;
  else if (!all) {
    const detected = detectProject();
    project = detected ?? undefined;
    if (!project) {
      info("No project context. Listing all agents.");
      log();
    }
  }

  const agents = listAgents({
    project,
    status: status as AgentStatus | undefined,
  });

  if (agents.length === 0) {
    info("No agents.");
    if (project) log(dim(`  (filtered to project "${project}", status "${status ?? "any"}")`));
    log();
    return;
  }

  const scope = project ? project : "all projects";
  header(`${bold("agents")} ${dim(`— ${scope}${status ? `, status=${status}` : ""}`)}`);

  const rows = agents.map((a) => {
    const t = getTicketById(a.ticket_id);
    return [
      bold(t?.slug ?? `#${a.ticket_id}`),
      statusPill(a),
      project ? "" : dim(a.project),
      `${a.tmux_session}:${a.tmux_window}`,
      a.last_event_kind ? `${a.last_event_kind}` : dim("—"),
      dim(timeSince(new Date(a.last_event_at ?? a.started_at).getTime())),
    ];
  });
  const headers = project
    ? ["ticket", "status", "", "tmux", "last event", "updated"]
    : ["ticket", "status", "project", "tmux", "last event", "updated"];
  table(rows, headers);
  log();
}

// ── status ──────────────────────────────────────────────────────────────────

async function runStatus(args: string[]): Promise<void> {
  const slug = onlySlug(args, "Usage: cuddy agent status <ticket-slug>");
  const ticket = getTicketBySlugOrThrow(slug);
  const agent = getActiveAgentForTicket(ticket.id);

  if (!agent) {
    info(notRunning(bold(slug)));
    log(dim(`  ${notRunningHint(slug)}`));
    return;
  }

  header(`${bold("agent")} ${dim("—")} ${ticket.title}`);
  log(`  ${dim("ticket: ")} ${bold(ticket.slug)}`);
  log(`  ${dim("status: ")} ${statusPill(agent)}`);
  log(`  ${dim("project:")} ${agent.project}`);
  log(`  ${dim("tmux:   ")} ${agent.tmux_session}:${agent.tmux_window}`);
  log(`  ${dim("session:")} ${agent.claude_session}`);
  log(`  ${dim("cwd:    ")} ${cyan(agent.workspace_dir)}`);
  log(`  ${dim("started:")} ${new Date(agent.started_at).toISOString()}`);
  if (agent.last_event_at) {
    log(
      `  ${dim("event:  ")} ${agent.last_event_kind ?? "?"} ${dim(`(${timeSince(new Date(agent.last_event_at).getTime())})`)}`,
    );
    if (agent.last_event_text) {
      log(`  ${dim("note:   ")} ${agent.last_event_text}`);
    }
  }
  log();
  nextSteps([
    [`cuddy agent attach ${slug}`, "watch live"],
    [`cuddy agent logs ${slug}`, "show last visible output"],
    [`cuddy agent stop ${slug}`, "stop the agent"],
  ]);
}

// ── attach ──────────────────────────────────────────────────────────────────

async function runAttach(args: string[]): Promise<void> {
  const slug = onlySlug(args, "Usage: cuddy agent attach <ticket-slug>");
  const agent = liveAgentOf(slug);

  // Hand off to tmux. We attach the user to the project session and select
  // their window. Detach with Ctrl-b d. Inheriting stdio gives a real TTY.
  const result = spawnSync(
    "tmux",
    [
      "attach-session",
      "-t",
      `=${agent.tmux_session}`,
      ";",
      "select-window",
      "-t",
      `=${agent.tmux_session}:=${agent.tmux_window}`,
    ],
    // env: process.env, as in core/tmux.ts, so a PATH set at runtime counts.
    { stdio: "inherit", env: process.env },
  );
  if (result.error) {
    throw new CuddyError(
      `Failed to attach: ${result.error.message}.`,
      "TMUX_ATTACH_FAILED",
      { hint: "Make sure tmux is installed and on PATH (apt/brew install tmux), then re-run 'cuddy agent attach'." },
    );
  }
  process.exit(result.status ?? 0);
}

// ── logs ────────────────────────────────────────────────────────────────────

async function runLogs(args: string[]): Promise<void> {
  const slug = onlySlug(args, "Usage: cuddy agent logs <ticket-slug>");
  const agent = liveAgentOf(slug);
  const buf = capturePane(agent.tmux_session, agent.tmux_window);
  if (!buf.trim()) {
    info("(empty pane — agent may not have started yet)");
    return;
  }
  log(buf);
}

// ── hook (internal) ─────────────────────────────────────────────────────────────

const HOOK_USAGE = `Usage: cuddy agent hook <agent-id> <kind> [<exit-code>]  (internal: a v1 agent's hooks and pane)
       ${HOOK_KINDS_USAGE.split("\n").join("\n       ")}  (internal: the hooks wire writes)`;

/** No hook stops its caller (Claude, or git's pre-commit): a call it can read exits 0, saying nothing. */
async function runHook(args: string[]): Promise<void> {
  const positionals = parseArgs(args, {}, HOOK_USAGE).positionals;
  await (/^\d+$/.test(positionals[0] ?? "") ? v1Hook(positionals) : v2Hook(positionals));
  process.exit(0);
}

async function v1Hook([idStr, kind, codeStr]: string[]): Promise<void> {
  if (!idStr || !kind) throw new CuddyError(HOOK_USAGE, "USAGE");
  const agentId = parseInt(idStr, 10);
  if (!Number.isFinite(agentId) || agentId <= 0) {
    throw new CuddyError(`Invalid agent-id: ${idStr}`, "USAGE");
  }
  // The shell's `$?`; a shell that doesn't expand it passes it through as text.
  const exitCode = codeStr !== undefined && /^\d+$/.test(codeStr) ? Number(codeStr) : null;
  handleHook({ agentId, kind, stdin: await readStdinAll(), exitCode });
}

/**
 * A hook wire wrote. Only a call it can't read fails; anything else that
 * goes wrong lets the session carry on, with the answer its harness reads
 * as "nothing to change" (hookAnswer).
 */
async function v2Hook(positionals: string[]): Promise<void> {
  const stdin = await readStdinAll();
  try {
    await runAgentHook(positionals, stdin, process.env);
  } catch (err) {
    if (err instanceof CuddyError && err.code === "USAGE") throw new CuddyError(HOOK_USAGE, "USAGE");
    logWarn("agent", "hook_failed", { kind: positionals[0] ?? null, error: (err as Error).message });
  }
  const answer = hookAnswer(positionals);
  // Flushed before runHook's exit, which would otherwise cut a pipe's write short.
  if (answer) await new Promise<void>((done) => process.stdout.write(answer, () => done()));
}

async function readStdinAll(): Promise<string> {
  if (process.stdin.isTTY) return "";
  return await new Response(process.stdin as unknown as ReadableStream).text();
}

// ── helpers ──────────────────────────────────────────────────────────────────

const notRunning = (slug: string) => `No v1 agent is running on ${slug}.`;
const notRunningHint = (slug: string) => `'cuddy agent list' lists v1's agents. An agent cuddy start started: cuddy peek ${slug}, cuddy stop ${slug}.`;

/** The ticket's live v1 agent, for attach, logs and stop; refused, saying where else to look, when it has none. */
function liveAgentOf(slug: string): Agent {
  const agent = getActiveAgentForTicket(getTicketBySlugOrThrow(slug).id);
  if (!agent) throw new CuddyError(notRunning(slug), "AGENT_NOT_RUNNING", { hint: notRunningHint(slug) });
  return agent;
}

/** The ticket slug of a subcommand that takes nothing else. */
function onlySlug(args: string[], usage: string): string {
  const slug = parseArgs(args, {}, usage).positionals[0];
  if (!slug) throw new CuddyError(usage, "USAGE");
  return slug;
}

const STATUS_COLORS: Record<AgentStatus, (s: string) => string> = {
  running: green,
  stopped: dim,
  completed: cyan,
  needs_attention: yellow,
  failed: red,
};

/** The status, except that a running agent whose last word was Stop shows as idle. */
function statusPill(a: Agent): string {
  return a.status === "running" && a.last_event_kind === "stop" ? cyan("idle") : STATUS_COLORS[a.status](a.status);
}

function detectProject(from: string = process.cwd()): string | null {
  try {
    resetConfigCache();
    const root = findProjectRoot(from);
    return loadConfig(root).config.project.name;
  } catch {
    return null;
  }
}
