/**
 * `cuddy orchestrator`: manage per-project Neon XHigh orchestrator agents in Herdr.
 *
 *   cuddy orchestrator start <project> [--model <id>] [--json]
 *   cuddy orchestrator list [--json]
 *   cuddy orchestrator stop <project> [--json]
 */
import { refuseAgentCli } from "../cli/verbs";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import {
  listOrchestrators,
  ORCHESTRATOR_MODEL,
  startOrchestrator,
  stopOrchestrator,
} from "../core/orchestrator";
import { bold, cyan, CuddyError, dim, info, keyValue, log, success } from "../ui";

const USAGE = `Usage: cuddy orchestrator <subcommand> [options]

  Manage per-project Neon XHigh (${ORCHESTRATOR_MODEL}) orchestrator agents in Herdr.

Subcommands:
  start <project> [--model <id>] [--json]  Start (or reuse) a project's live orchestrator
  list [--json]                            List live per-project orchestrators
  stop <project> [--json]                  Stop a project's live orchestrator`;

export async function run(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h") {
    log(USAGE);
    return;
  }
  if (sub === "start") {
    await runStart(rest);
    return;
  }
  if (sub === "list" || sub === "ls") {
    await runList(rest);
    return;
  }
  if (sub === "stop") {
    await runStop(rest);
    return;
  }
  throw new CuddyError(`Unknown orchestrator subcommand: ${sub}`, "USAGE", { hint: USAGE });
}

async function runStart(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    if (args.includes("--help") || args.includes("-h")) {
      log(USAGE);
      return;
    }
    refuseAgentCli("cuddy orchestrator start");
    const { flags, positionals } = parseArgs(
      args,
      {
        model: { kind: "string" },
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      1,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const project = positionals[0]?.trim();
    if (!project) {
      throw new CuddyError("Usage: cuddy orchestrator start <project> [--model <id>] [--json]", "USAGE", {
        field: "project",
      });
    }
    const res = await startOrchestrator({ project, model: flags.model });
    if (flags.json) {
      log(
        JSON.stringify({
          ok: true,
          created: res.created,
          project: res.project,
          repoPath: res.repoPath,
          terminal: res.terminal,
          name: res.name,
          terminalName: res.terminalName,
          status: res.status,
          attach: res.attach,
        }),
      );
      return;
    }
    if (res.created) {
      success(`Started ${bold(res.name)} in ${cyan(res.terminal)}.`);
    } else {
      info(`${bold(res.name)} is already live in ${cyan(res.terminal)} (reused).`);
    }
    keyValue([
      ["Project", bold(res.project)],
      ["Repo", dim(res.repoPath)],
      ["Terminal", cyan(res.terminal)],
      ["Attach", dim(res.attach.join(" "))],
    ]);
  });
}

async function runList(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    const { flags } = parseArgs(
      args,
      {
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      0,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const items = await listOrchestrators();
    if (flags.json) {
      log(
        JSON.stringify({
          ok: true,
          orchestrators: items.map((o) => ({
            project: o.project,
            repoPath: o.repoPath,
            terminal: o.terminal,
            name: o.name,
            terminalName: o.terminalName,
            status: o.status,
            cwd: o.cwd,
            attach: o.attach,
          })),
        }),
      );
      return;
    }
    if (items.length === 0) {
      info("No live project orchestrators. Start one with `cuddy orchestrator start <project>`.");
      return;
    }
    for (const o of items) {
      log(`  ${bold(o.project)}  ${cyan(o.terminal)}  [${o.status}]  ${dim(o.repoPath ?? o.cwd)}`);
    }
  });
}

async function runStop(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    if (args.includes("--help") || args.includes("-h")) {
      log(USAGE);
      return;
    }
    refuseAgentCli("cuddy orchestrator stop");
    const { flags, positionals } = parseArgs(
      args,
      {
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      1,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const project = positionals[0]?.trim();
    if (!project) {
      throw new CuddyError("Usage: cuddy orchestrator stop <project> [--json]", "USAGE", {
        field: "project",
      });
    }
    const res = await stopOrchestrator({ project });
    if (flags.json) {
      log(JSON.stringify({ ok: true, ...res }));
      return;
    }
    if (res.stopped) {
      success(`Stopped ${bold(project)} Orchestrator (${res.killed.join(", ")}).`);
    } else {
      info(`No live orchestrator running for ${bold(project)}.`);
    }
  });
}
