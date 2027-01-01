/**
 * cuddy's agent tools, for the workspace one server serves:
 *
 * - tickets: ticket_view and ticket_list read; ticket_file and ticket_note
 *   are the verbs ticket.file and ticket.note, called as the agent. None of
 *   them sets a status.
 * - tasks: task_add, task_list, task_view, task_update, task_start,
 *   task_done, task_block, task_unblock and task_reply, the task.* verbs
 *   called as the agent (core/task-verbs.ts). Closing his pin, reopening and
 *   deleting a task are his alone.
 * - annotations: annotation_list, annotation_attach and annotation_dismiss,
 *   the annotation.* verbs called as the agent (core/annotation-verbs.ts):
 *   triaging the pins he drops on its workspace's pages, with task_add's
 *   annotation_id for one that needs a task of its own.
 * - loop: loop_view, loop_start, loop_done, loop_skip and loop_add_step,
 *   the loop.* verbs called as the agent (core/loop-verbs.ts), each
 *   naming a step by `step_id`. Each answers in words (`text`), the loop as
 *   loop_view and `cuddy loop view` say it; `cuddy loop view --json` gives
 *   the loop as data. Amending the graph wholesale and attaching evidence
 *   are his and a script's (`cuddy loop amend`, `cuddy loop evidence`).
 * - env: service_status, service_wait, service_why and service_logs, as
 *   SERVICE_TOOLS has them.
 *
 * Every one is something an agent does to cuddy's ledger or services. None
 * sends anything to a session; a task's message is written to its
 * conversation, where he reads it.
 *
 * Which agent calls is read from where it runs (ticket-filing.ts
 * agentHere), afresh on every call: the run CUDDY_LAUNCH_ID names, when the
 * harness passes its environment on to the server; else the live run in
 * the terminal the server's environment names (a chat he adopted, which
 * has no launch id, even one adopted after the server started); else the
 * live run of the workspace. A session whose launch id names no live run
 * is no run's.
 */
import { existsSync } from "fs";
import { MCP_SERVER_NAME } from "../core/agents/harness/shared";
import { resolveHarnessFeatures, type HarnessFeatures } from "../core/chrome-protocol";
import { dbPath } from "../core/db";
import { defaultBackends } from "../core/facts";
import { filedByOrchestrator } from "../core/filed-by";
import { loopStanding, renderLoop } from "../core/loop";
import type { LoopSnapshot } from "../core/loop-schema";
import { answer, argsOf, SERVICE_TOOLS, type ToolResult } from "../core/service-tools";
import { recordToolCall, toolCallContextOf, UNKNOWN_TOOL } from "../core/telemetry";
import { agentHere, callerEnvOf, MAX_FILINGS_PER_RUN, runlessSession, type CallerEnv } from "../core/ticket-filing";
import { listTicketsFiltered, viewTicket } from "../core/ticket-read";
import { TICKET_STATUSES } from "../core/tickets";
import { callVerb, readArgs, verbNamed, type ArgKind, type VerbContext } from "../core/verbs";
import { CuddyError } from "../ui";
import pkg from "../../package.json";
import { browserTools } from "./browser-tools";
import type { ServerSpec, Tool, ToolAnswer } from "./protocol";

/** A refusal cuddy can name is the model's to act on; a result's own `ok: false` beside an `error` says so. */
const toAnswer = (result: ToolResult): ToolAnswer => ({ result, isError: result.ok === false && "error" in result });

/** Who calls a tool in `wsDir` now: read from the ledger on each call, by where the server's environment says it runs. */
const callerIn = (wsDir: string, caller: CallerEnv) =>
  agentHere({
    launchId: caller.launchId,
    folder: wsDir,
    terminal: caller.terminal,
    orchestratorProject: caller.orchestratorProject ?? null,
  });

/** The verb a tool projects, called as the agent in `wsDir` (callVerb), its arguments read by the verb's own spec. */
async function viaVerb(name: string, wsDir: string, caller: CallerEnv, args: Record<string, unknown>): Promise<ToolResult> {
  return answer(async () => {
    const verb = verbNamed(name);
    const here = callerIn(wsDir, caller);
    // The run found here is the run the verb acts as (ticket-filing.ts callerHere), whichever way it was found.
    const ctx: VerbContext = {
      actor: "agent",
      actorRef:
        here.run !== null
          ? String(here.run.id)
          : caller.orchestratorProject
            ? filedByOrchestrator(caller.orchestratorProject)
            : null,
      cwd: wsDir,
      launchId: caller.launchId,
      orchestratorProject: caller.orchestratorProject ?? null,
      terminal: caller.terminal,
      interactive: null,
      backends: defaultBackends(),
      transcripts: () => null,
      tidy: { doctor: () => [] },
      now: Date.now,
    };
    return { ok: true, ...(await callVerb(verb, ctx, () => readArgs(verb, args, (a) => `${name.replace(".", "_")} needs ${a.name}.`))) };
  });
}

const TEXT = (description: string) => ({ type: "string", description }) as const;

export function ticketTools(wsDir: string, caller: CallerEnv): Tool[] {
  return [
    {
      name: "ticket_view",
      description:
        "A ticket in full, read live: every field, its dependencies and what it blocks, who filed it, its pull " +
        "request and the reviews and failed checks waiting on it, and the path of each of its images, to open from disk. " +
        "With no slug, this workspace's ticket.",
      inputSchema: { type: "object", properties: { slug: TEXT("The ticket's slug, e.g. cuddy-42. Default: this workspace's.") }, additionalProperties: false },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            argsOf("ticket_view", args, { slug: "string" });
            const here = callerIn(wsDir, caller);
            const slug = (args.slug as string | undefined) ?? here.ticket?.slug;
            if (!slug) {
              throw (
                runlessSession(here, "name the ticket to view: ticket_view(slug)") ??
                new CuddyError("This workspace has no ticket, so name the one to view: ticket_view(slug).", "NO_TICKET_HERE")
              );
            }
            return { ok: true, ticket: viewTicket(slug, here.workspace) };
          }),
        ),
    },
    {
      name: "ticket_list",
      description:
        "Tickets, filtered: by default every open one (not done or archived), in every project. Never silently narrowed: " +
        "left_out says how many each filter left out, and how to see them.",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "all", ...TICKET_STATUSES], description: 'A status, "open" (the default) or "all".' },
          project: TEXT("Only this project's."),
        },
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            argsOf("ticket_list", args, { status: "string", project: "string" });
            return { ok: true, ...listTicketsFiltered(args as { status?: string; project?: string }) };
          }),
        ),
    },
    {
      name: "ticket_file",
      description:
        "File something worth doing that isn't your ticket into the developer's inbox, marked as filed by you, in your ticket's project " +
        `(with no ticket, the project whose workspace or checkout you work in). At most ${MAX_FILINGS_PER_RUN} a run: note the rest on your ticket. ` +
        "Then don't do it: carry on with your own ticket.",
      inputSchema: {
        type: "object",
        properties: {
          title: TEXT("What is worth doing, as a ticket's title."),
          description: TEXT("What it is, what you saw, where."),
          reason: TEXT("Why it is worth doing, in a sentence."),
        },
        required: ["title", "description", "reason"],
        additionalProperties: false,
      },
      call: async (args) => toAnswer(await viaVerb("ticket.file", wsDir, caller, args)),
    },
    {
      name: "ticket_note",
      description:
        "Add a note to your own ticket's technical details: a finding, a decision, a caveat. It changes nothing else of the ticket, its status least of all.",
      inputSchema: { type: "object", properties: { text: TEXT("The note.") }, required: ["text"], additionalProperties: false },
      call: async (args) => toAnswer(await viaVerb("ticket.note", wsDir, caller, args)),
    },
  ];
}

const JSON_SCHEMA_OF: Readonly<Record<ArgKind, { type?: string; items?: unknown }>> = {
  string: { type: "string" },
  number: { type: "integer" },
  boolean: { type: "boolean" },
  strings: { type: "array", items: { type: "string" } },
  json: {},
};

const usage = (message: string): never => {
  throw new CuddyError(message, "USAGE");
};

interface VerbToolSpec {
  name: string;
  verb: string;
  description: string;
  /** The verb's arguments the tool takes, each as the model is told of it. */
  props: Readonly<Record<string, string>>;
  /** What the model is answered with when the verb succeeds; default its result as it is. */
  answerWith?: (result: Record<string, unknown>) => Record<string, unknown>;
}

/** An argument's JSON schema: its kind's, a null beside it when null is a value it takes. */
function schemaOf(kind: ArgKind, nullable: boolean | undefined): Record<string, unknown> {
  const own = JSON_SCHEMA_OF[kind];
  return nullable && own.type ? { ...own, type: [own.type, "null"] } : { ...own };
}

/**
 * A verb as an agent tool, called as the agent: it takes `props` of the
 * verb's arguments, each typed, constrained and required as the verb's own
 * spec has it, and refuses any other (one the command line takes, --agent,
 * included: an agent tool is always the agent).
 */
function verbTool(spec: VerbToolSpec, wsDir: string, caller: CallerEnv): Tool {
  const args = verbNamed(spec.verb).args;
  const unknown = Object.keys(spec.props).filter((p) => !args.some((a) => a.name === p));
  if (unknown.length > 0) throw new Error(`${spec.name} names arguments ${spec.verb} doesn't take: ${unknown.join(", ")}`);
  const taken = args.filter((a) => Object.hasOwn(spec.props, a.name));
  const required = taken.filter((a) => a.required).map((a) => a.name);
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(taken.map((a) => [a.name, { ...schemaOf(a.kind, a.nullable), ...(a.oneOf ? { enum: a.oneOf } : {}), description: spec.props[a.name] }])),
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    call: async (given) => {
      const extra = Object.keys(given).find((k) => !Object.hasOwn(spec.props, k));
      if (extra !== undefined) return toAnswer(await answer(async () => usage(`${spec.name} takes no argument "${extra}".`)));
      const result = await viaVerb(spec.verb, wsDir, caller, given);
      return toAnswer(result.ok === true && spec.answerWith ? { ok: true, ...spec.answerWith(result) } : result);
    },
  };
}

const TASK_ID = "The task's id, e.g. tsk-a1b2c3, as task_list gives it.";

/** The task verbs (core/task-verbs.ts) an agent works its ticket's tasks with. Deleting one, closing his pin and reopening are his. */
const TASK_TOOLS: readonly VerbToolSpec[] = [
  {
    name: "task_add",
    verb: "task.add",
    description:
      "Add a step of your own plan to your ticket's tasks (another ticket's with ticket), last of yours. The developer's pins and tasks stay above your plan. " +
      "body is its first message, when there is more to say than its title. With annotation_id, add it for one of the developer's pending annotations " +
      "instead: the annotation is attached in the same call, and the task is the developer's, so task_done puts it in review.",
    props: {
      title: "What the step is, in a line.",
      ticket: "A ticket's slug. Default: this workspace's (the annotation's, with annotation_id).",
      body: "More about it, as its first message.",
      loop_step_id: "The loop step it belongs to, by its id as loop_view shows it. Default: the step under way; null for none.",
      annotation_id: "The pending annotation the task is for, e.g. ann-1a2b3c4d, as annotation_list gives it.",
    },
  },
  {
    name: "task_list",
    verb: "task.list",
    description:
      "Your ticket's tasks (another's with ticket, every ticket's with all): the developer's first (Chrome pins, notes and tasks they added), then your plan, " +
      "each with its status, whether it is blocked and how many messages it has. Done ones are left out unless status is \"done\" or \"all\"; done_hidden counts them.",
    props: {
      ticket: "A ticket's slug. Default: this workspace's.",
      all: "Every ticket's tasks.",
      source: '"human" for the developer alone, "agent" for your plan alone.',
      status: '"open" (the default: all but done), "all", or one status.',
    },
  },
  {
    name: "task_view",
    verb: "task.view",
    description: "A task in full: its status, its page, element and pin when it is one of the developer's pins, and its whole conversation, each message's screenshots as files to open.",
    props: { id: TASK_ID },
  },
  {
    name: "task_update",
    verb: "task.update",
    description: "Reword a task, or move it to another loop step (null: none). Its status, pin and conversation stay as they are.",
    props: {
      id: TASK_ID,
      title: "Its new title, in a line.",
      loop_step_id: "The loop step it belongs to, by its id as loop_view shows it; null takes it off its step.",
    },
  },
  {
    name: "task_start",
    verb: "task.start",
    description: "Start a task you are working on now: doing, and no longer blocked. One on no loop step goes on the step under way.",
    props: {
      id: TASK_ID,
      session: "The Chrome Canvas session key to bind it to, when you know it.",
      loop_step_id: "The loop step it belongs to, by its id as loop_view shows it; null takes it off its step.",
    },
  },
  {
    name: "task_done",
    verb: "task.done",
    description:
      "Finish a task, with a note saying what you did. A step of your plan, or a task the developer added, is done; a pin on a page goes to review instead, " +
      "for the developer to check on the page and close.",
    props: { id: TASK_ID, note: "What you did, as a message on it." },
  },
  {
    name: "task_block",
    verb: "task.block",
    description: "Mark a task blocked, saying on what. Its status stays; task_unblock clears it.",
    props: { id: TASK_ID, reason: "What it waits on." },
  },
  {
    name: "task_unblock",
    verb: "task.unblock",
    description: "Clear a task's block.",
    props: { id: TASK_ID },
  },
  {
    name: "task_reply",
    verb: "task.reply",
    description: "Add your message to a task's conversation, to answer the developer on a pin or note what you found. Its status stays.",
    props: { id: TASK_ID, message: "Your message." },
  },
];

export const taskTools = (wsDir: string, caller: CallerEnv): Tool[] => TASK_TOOLS.map((spec) => verbTool(spec, wsDir, caller));

const ANNOTATION_ID = "The annotation's id, e.g. ann-1a2b3c4d, as annotation_list gives it.";

/**
 * The annotation verbs (core/annotation-verbs.ts) an agent triages his pins
 * with: each pending one is attached to a task (annotation_attach, or
 * task_add with annotation_id) or dismissed, once.
 */
const ANNOTATION_TOOLS: readonly VerbToolSpec[] = [
  {
    name: "annotation_list",
    verb: "annotation.list",
    description:
      "The developer's annotations on your ticket (another's with ticket): pins dropped on any page and sent to you, oldest first, each with its comment, " +
      "where it is on the page, and its screenshots as files to open. Pending ones (waiting for you to triage) unless state says otherwise.",
    props: {
      ticket: 'A ticket\'s slug, "all" (every ticket plus unassigned), or "unassigned" (only those on no ticket). Default: this workspace\'s.',
      state: '"pending" (the default), "attached", "dismissed" or "all".',
    },
  },
  {
    name: "annotation_attach",
    verb: "annotation.attach",
    description:
      "Triage a pending annotation onto a task of its ticket it belongs with: its comment and screenshots become the developer's message on the task, the task " +
      "becomes the developer's (with the annotation's pin when it had none), and task_done then puts it in review. For one that needs a task of its own, " +
      "task_add with annotation_id.",
    props: { annotation_id: ANNOTATION_ID, task_id: TASK_ID },
  },
  {
    name: "annotation_dismiss",
    verb: "annotation.dismiss",
    description: "Triage a pending annotation as needing no task (a duplicate, already fixed, not a change), saying why: the developer reads the reason.",
    props: { annotation_id: ANNOTATION_ID, reason: "Why it needs no task, in one line." },
  },
];

export const annotationTools = (wsDir: string, caller: CallerEnv): Tool[] => ANNOTATION_TOOLS.map((spec) => verbTool(spec, wsDir, caller));

const STEP_ID = (what: string) => `${what}, by its id as loop_view shows it (e.g. build, verify).`;

/** A loop write's answer, in words: what it did, where the loop now stands, and every warning. */
const loopChanged = (r: Record<string, unknown>) => {
  const loop = r.loop as LoopSnapshot;
  return { text: [`${r.said as string} ${loopStanding(loop)}`, ...loop.warnings.map((w) => `⚠ ${w}`)].join("\n") };
};

/**
 * The loop verbs (core/loop-verbs.ts) an agent keeps its place in its
 * ticket's loop with, loop_view first: it is the one an arriving agent
 * calls. The write tools act on its own ticket's loop.
 */
const LOOP_TOOLS: readonly VerbToolSpec[] = [
  {
    name: "loop_view",
    verb: "loop.view",
    description:
      "Read your ticket's dev loop (another's with ticket): its steps in order (read, plan, build, verify, ship for a change; read, investigate, report " +
      "for findings; and any added since), the one under way, each step's state, evidence (the pull request, attached test runs) and linked task " +
      "counts, and warnings. Call it first: every step id the other loop tools take is here.",
    props: { ticket: "A ticket's slug. Default: this workspace's." },
    answerWith: (r) => ({ text: renderLoop(r.loop as LoopSnapshot).join("\n") }),
  },
  {
    name: "loop_start",
    verb: "loop.start",
    description:
      "Start a step: it becomes the step under way, and tasks you add now belong to it. Use it to begin a step, or to go back to one (build again " +
      "after verify found something). It never finishes anything: a step already under way is paused back to pending, and the answer says so. " +
      "Finish a step with loop_done. Starting the step already under way changes nothing.",
    props: { step_id: STEP_ID("The step to start"), note: "One line on what this pass at the step is for." },
    answerWith: loopChanged,
  },
  {
    name: "loop_done",
    verb: "loop.done",
    description:
      "Mark a step done: its work is written, committed and, where it has checks, passing. Pass next_step_id to start the next step in the same " +
      "call: the usual way to move on. A step already done stays done (and next_step_id still starts).",
    props: { step_id: STEP_ID("The step that is done"), next_step_id: STEP_ID("The step to start next"), note: "One line on how the step ended." },
    answerWith: loopChanged,
  },
  {
    name: "loop_skip",
    verb: "loop.skip",
    description: "Skip a step this work does not need (plan for a one-line fix, say), with the reason, which the developer reads.",
    props: { step_id: STEP_ID("The step to skip"), reason: "Why this work does not need it, in one line." },
    answerWith: loopChanged,
  },
  {
    name: "loop_add_step",
    verb: "loop.add-step",
    description:
      "Add a work step of your own to the loop (a migration, a data backfill, a spike) after the steps it waits on. With before, it is spliced in " +
      "ahead of those steps: each stops waiting on after and waits on the new step instead (a step between build and verify: after build, before " +
      "verify). Without it, the new step runs as a parallel branch beside what already follows after. The loop must stay acyclic; tasks link to " +
      "the step like any other's.",
    props: {
      id: "The new step's id: 1 to 48 lower-case letters, digits, _ or - (e.g. migrate).",
      label: "What the step is called where the loop is shown.",
      after: "The steps it waits on, by their ids as loop_view shows them.",
      before: "Existing steps to splice it in ahead of, by their ids as loop_view shows them.",
      reason: "Why the loop needs this step, in one line.",
    },
    answerWith: loopChanged,
  },
];

export const loopTools = (wsDir: string, caller: CallerEnv): Tool[] => LOOP_TOOLS.map((spec) => verbTool(spec, wsDir, caller));

export const envTools = (wsDir: string): Tool[] =>
  SERVICE_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    call: async (args) => toAnswer(await t.handler(wsDir, args)),
  }));

function activeInstructions(features: Pick<HarnessFeatures, "tasks" | "loop">): string {
  const parts: string[] = [
    "cuddy's tools for this workspace. ticket_view reads your ticket live, reviews waiting on its pull request included. " +
      "Something worth doing that isn't your ticket: ticket_file it, and don't do it.",
  ];
  if (features.tasks) {
    parts.push(
      "Track multi-step work on the cuddy Tasks board (task_add, task_start, task_done, task_block) instead of private/local todo tools alone so the user sees live progress in Chrome. " +
        "Your ticket's tasks are the developer's pins and tasks, then your own plan: task_list reads them, task_view one in full; " +
        "keep your plan with task_add, task_start and task_done (task_update rewords one or moves its step), answer on one with task_reply, and task_block one that waits on something. " +
        "task_done puts a pin in review, for the developer to check on the page. " +
        "A pin the developer drops on your workspace's page arrives as a pending annotation (ann-…) for you to triage, each once: annotation_list reads them; " +
        "annotation_attach one to the task it belongs with, task_add with annotation_id for one that needs its own task, or annotation_dismiss it, saying why.",
    );
  } else {
    parts.push(
      "Tasks & Pins (task_*, annotation_*, and Canvas thread tools) are currently disabled in the Harness configuration menu and will unlock immediately if the user enables them.",
    );
  }
  if (features.loop) {
    parts.push(
      "Move your ticket's dev loop (loop_start, loop_done) as stages progress: loop_view reads it; loop_start a step when you begin it, loop_done it (with next_step_id) " +
        "when it is done, loop_skip one this work does not need, and loop_add_step one of your own." +
        (features.tasks ? " Tasks you add go on the step under way." : ""),
    );
  } else {
    parts.push(
      "Dev Loop (loop_*) is currently disabled in the Harness configuration menu and will unlock immediately if the user enables it.",
    );
  }
  parts.push("Wait for a service with service_wait, never sleep; if one won't start, service_why says why.");
  parts.push(
    features.tasks
      ? "Use browser_tabs, browser_connect, browser_snapshot, browser_threads, browser_thread_create, and browser_reply when inspecting a localhost Chrome tab or working with Canvas threads."
      : "Use browser_tabs, browser_connect, and browser_snapshot when inspecting a localhost Chrome tab.",
  );
  parts.push(
    "Drive a tab with browser_click, browser_type, browser_scroll, browser_hover, and browser_press, targeting the refs (e1, e2, ...) from your latest browser_snapshot; the person watching can stop you at any time. " +
      "When a page misbehaves, read what it logged and which requests failed with browser_console and browser_network before guessing.",
  );
  return parts.join(" ");
}

const ORCHESTRATOR_INSTRUCTIONS =
  "cuddy's tools for this project orchestrator (proposal mode). " +
  "Humans own ticket statuses and starting Ticket Workspaces — never mutate ticket statuses or mark tickets done. " +
  "When work deserves an isolated branch, worktree, services, and dev loop, propose it with ticket_file so it lands in the project's inbox with your lineage for one-click Start. " +
  "Use ticket_list and ticket_view to inspect existing tickets, task_add/task_list/task_view/task_reply for quick scoped items, " +
  "annotation_list/annotation_attach/annotation_dismiss to triage pending Chrome pins, and browser_* tools for Chrome tabs and Canvas threads.";

const AMBIENT_INSTRUCTIONS =
  "cuddy tools are available in ambient mode. Only call cuddy task/loop/ticket tools once this terminal is connected to cuddy or working inside a cuddy workspace.";

function instructionsFor(wsDir: string, caller: CallerEnv): string {
  // Never auto-create cuddy.db just to read startup instructions (e.g. during `wire` or `doctor`).
  const ledger = dbPath();
  if (ledger !== ":memory:" && !existsSync(ledger)) return AMBIENT_INSTRUCTIONS;
  try {
    const here = callerIn(wsDir, caller);
    if (here.run !== null) {
      return activeInstructions(resolveHarnessFeatures(here.run.features_json, { isDraft: Boolean(here.ticket?.draft) }));
    }
    if (here.workspace !== null) return activeInstructions({ tasks: true, loop: true });
    if (here.orchestratorProject) return ORCHESTRATOR_INSTRUCTIONS;
    return AMBIENT_INSTRUCTIONS;
  } catch {
    // Fail open when cuddy.db is unavailable or awaiting migration so MCP startup never blocks.
    return AMBIENT_INSTRUCTIONS;
  }
}

/**
 * The server for the workspace at `wsDir`, as `cuddy mcp [folder]` runs it.
 * Where it runs is read from `env` once (its process's environment never
 * changes); who that makes the caller is read on every call (callerIn), so
 * a chat adopted while its server runs has its ticket at its next call.
 * Each tool call is recorded content-free when he has telemetry on
 * (core/telemetry.ts), for the run, ticket and project agentHere places it in.
 */
export function serverFor(wsDir: string, env: NodeJS.ProcessEnv = process.env): ServerSpec {
  const caller = callerEnvOf(env);
  return {
    onToolCall: ({ tool, ok, code, field, durationMs }) =>
      recordToolCall({ surface: "mcp", tool: tool ?? UNKNOWN_TOOL, ok, code, field, durationMs }, () => toolCallContextOf(callerIn(wsDir, caller))),
    info: { name: MCP_SERVER_NAME, version: pkg.version },
    instructions: instructionsFor(wsDir, caller),
    tools: [
      ...ticketTools(wsDir, caller),
      ...taskTools(wsDir, caller),
      ...annotationTools(wsDir, caller),
      ...loopTools(wsDir, caller),
      ...envTools(wsDir),
      ...browserTools(wsDir, env),
    ],
  };
}
