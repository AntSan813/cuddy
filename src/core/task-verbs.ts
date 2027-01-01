/**
 * The task verbs: a ticket's tasks, his Chrome pins and
 * the tasks he adds first, then the steps of its agent's own plan. The
 * command line (`cuddy task …`) and the agent tools (src/mcp/tools.ts
 * task_*) are projections of these rows; each handler reads its arguments
 * and calls core/tasks.ts, which owns every write.
 *
 * Who acts is the agent when an agent tool calls (ctx.actor) or the command
 * says --agent, and him otherwise. That decides a new task's source, whose a
 * message is, and what finishing one does: the agent finishing his pin puts
 * it in review, for him to check on the page (tasks.ts completeTask).
 *
 * A task goes under, and a list is of, the ticket named; else the one the
 * caller works on, as ticket_view finds it (ticketHere). No task verb sends
 * anything to a session.
 *
 * A task added, or started while on no step, goes on the step of its
 * ticket's loop under way (core/loop.ts), unless the call names a step or
 * says none (`--no-step`, an agent tool's `loop_step_id: null`). The task
 * never defines the loop: it only names its step; `task update` moves it.
 *
 * `task add --annotation` adds a task for one of his pending annotations
 * (core/annotations.ts) and attaches it in the same write: his task, so
 * finishing it puts it in review.
 */
import { join } from "path";
import { annotationNotFound, createTaskForAnnotation, getAnnotation, listedAnnotation } from "./annotations";
import { feedbackRootDir } from "./chrome-feedback-paths";
import type { AnnotationThreadAttachment } from "./chrome-protocol";
import { activeLoopStepId, findLoopStep } from "./loop";
import {
  addTaskMessage,
  blockTask,
  completeTask,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  reopenTask,
  resolveTask,
  startTask,
  taskNotFound,
  unblockTask,
  updateTask,
  TASK_SOURCES,
  TASK_STATUSES,
  type ListTasksOptions,
  type Task,
  type TaskMessage,
  type TaskSource,
  type TaskStoreOptions,
} from "./tasks";
import { callerHere, runlessSession } from "./ticket-filing";
import { getTicketBySlugOrThrow } from "./tickets";
import type { Args, ArgSpec, Verb, VerbContext, VerbResult } from "./verbs";
import { CuddyError } from "../ui";

/** What `task list --status` takes: a status, `open` (all but done, the default) or `all`. */
export const TASK_LIST_STATUSES = ["open", "all", ...TASK_STATUSES] as const;
export type TaskListStatus = (typeof TASK_LIST_STATUSES)[number];

/** A task as a list gives it: everything but its conversation, which it counts. */
export type TaskSummary = Omit<Task, "messages"> & { messageCount: number };

const summaryOf = ({ messages, ...task }: Task): TaskSummary => ({ ...task, messageCount: messages.length });

/** The filter a `--status` asks listTasks for. */
const statusFilter = (status: TaskListStatus): Pick<ListTasksOptions, "status" | "includeDone"> =>
  status === "open" ? {} : status === "all" ? { includeDone: true } : { status };

/** Whether the agent acts: an agent tool's call, or a command saying --agent. */
export const asAgent = (args: Args, ctx: VerbContext): boolean => ctx.actor === "agent" || args.agent === true;

/** Text given and not blank, trimmed. */
export const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/**
 * The ticket the caller works on, as ticket_view finds it (ticket-filing.ts
 * callerHere): its launch id's run, the run it acts as (a chat he adopted
 * outside every workspace included), else its workspace's; null with none.
 * A session whose launch id names no live run is refused, never given the
 * ticket of the run that replaced it.
 */
export function ticketHere(ctx: VerbContext, follows: string): string | null {
  const here = callerHere(ctx);
  const runless = runlessSession(here, follows);
  if (runless) throw runless;
  return here.ticket?.slug ?? null;
}

function taskNamed(id: string): Task {
  const task = getTask(id);
  if (!task) throw taskNotFound(id);
  return task;
}

/** The store as a verb writes it: on its clock, a status change written as its caller's (an agent's, `--agent` included, or his). */
const storeOf = (args: Args, ctx: VerbContext): TaskStoreOptions => ({ now: ctx.now, actor: asAgent(args, ctx) ? "agent" : ctx.actor });

/** The step a call puts a task on: one it names, none (`--no-step`, or null), or, when it says nothing, `unsaid`'s. */
function stepOf(args: Args, ticketSlug: string | null, unsaid: () => string | null | undefined): string | null | undefined {
  const named = args.loop_step_id;
  if (args["no-step"] === true) {
    if (typeof named === "string") throw new CuddyError("--no-step and --loop-step-id say different things: give one.", "USAGE", { field: "no-step" });
    return null;
  }
  if (named === null) return null;
  if (typeof named !== "string") return unsaid();
  if (!ticketSlug) throw new CuddyError("This task is on no ticket, so it has no loop step to be on.", "USAGE", { field: "loop_step_id" });
  return findLoopStep(ticketSlug, named);
}

// ── Handlers ────────────────────────────────────────────────────────────────

/**
 * Add a task. With --annotation, it is added for that pending annotation of
 * his and the annotation attached to it, in one write: his task (source
 * human) whoever adds it, under the annotation's ticket unless one is named.
 */
async function taskAdd(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const annotationId = opt(args.annotation_id);
  const annotation = annotationId ? getAnnotation(annotationId) : null;
  if (annotationId && !annotation) throw annotationNotFound(annotationId);
  const ticket = opt(args.ticket) ?? annotation?.ticketSlug ?? ticketHere(ctx, "name the ticket to add the task to");
  if (!ticket) {
    throw new CuddyError("There is no ticket here to add the task to.", "NO_TICKET_HERE", {
      why: "A task is a step of one ticket's work, shown with that ticket; this folder is in no ticket's workspace.",
      hint: 'Name it: cuddy task add "<title>" --ticket <slug> (task_add takes ticket).',
    });
  }
  const loopStepId = stepOf(args, ticket, () => activeLoopStepId(ticket)) ?? null;
  const title = args.title as string;
  if (annotation) {
    const attached = createTaskForAnnotation(
      annotation.id,
      { title, ticketSlug: ticket, body: opt(args.body), by: asAgent(args, ctx) ? "agent" : "human", loopStepId },
      storeOf(args, ctx),
    );
    return { task: attached.task, annotation: listedAnnotation(attached.annotation) };
  }
  const source: TaskSource = asAgent(args, ctx) ? "agent" : "human";
  return { task: createTask({ ticketSlug: ticket, title, body: opt(args.body), source, loopStepId }, storeOf(args, ctx)) };
}

/** Reword it, or move it to another loop step (--loop-step-id) or none (--no-step); its status, pin and conversation stay. */
async function taskUpdate(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const task = taskNamed(args.id as string);
  const loopStepId = stepOf(args, task.ticketSlug, () => undefined);
  return { task: updateTask(task.id, { title: args.title as string | undefined, loopStepId }, storeOf(args, ctx)) };
}

/**
 * Tasks, his first, then the agent's: of the ticket named, else of every
 * ticket with --all, else of the ticket here, else of every ticket. Done
 * ones only when --status asks (`done` or `all`); `done_hidden` counts those
 * left out, so a list is never narrowed without saying so.
 */
async function taskList(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const named = opt(args.ticket);
  if (named && args.all === true) throw new CuddyError("--all lists every ticket's tasks, so it takes no --ticket.", "USAGE", { field: "all" });
  const ticket = named ? getTicketBySlugOrThrow(named).slug : args.all === true ? null : ticketHere(ctx, "name the ticket whose tasks to list, or ask for all");
  const status = (args.status as TaskListStatus | undefined) ?? "open";
  const scope: ListTasksOptions = { ticketSlug: ticket ?? undefined, source: args.source as TaskSource | undefined, loopStepId: opt(args.loop_step_id) };
  const tasks = listTasks({ ...scope, ...statusFilter(status) });
  const doneHidden = status === "open" ? listTasks({ ...scope, status: "done" }).length : 0;
  return { ticket, status, source: scope.source ?? null, loop_step_id: scope.loopStepId ?? null, tasks: tasks.map(summaryOf), done_hidden: doneHidden };
}

/** A message's screenshot, with the file it is, for a reader to open from disk. */
export type ViewedAttachment = AnnotationThreadAttachment & { path: string };
export type ViewedTask = Omit<Task, "messages"> & { messages: (Omit<TaskMessage, "attachments"> & { attachments?: ViewedAttachment[] })[] };

async function taskView(args: Args): Promise<VerbResult> {
  const { messages, ...task } = taskNamed(args.id as string);
  const viewed: ViewedTask = {
    ...task,
    messages: messages.map(({ attachments, ...m }) => (attachments ? { ...m, attachments: attachments.map((a) => ({ ...a, path: join(feedbackRootDir(), a.relPath) })) } : m)),
  };
  return { task: viewed };
}

/** Start it; one on no step goes on the step under way, unless the call names one or says none. */
async function taskStart(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const task = taskNamed(args.id as string);
  const asked = stepOf(args, task.ticketSlug, () => undefined);
  const underWay = asked === undefined && task.loopStepId === null && task.ticketSlug ? activeLoopStepId(task.ticketSlug) : null;
  return { task: startTask(task.id, { sessionId: opt(args.session), loopStepId: asked, loopStepIfNone: underWay }, storeOf(args, ctx)) };
}

async function taskDone(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: completeTask(args.id as string, { actor: asAgent(args, ctx) ? "agent" : "user", note: opt(args.note) }, storeOf(args, ctx)) };
}

async function taskResolve(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: resolveTask(args.id as string, storeOf(args, ctx)) };
}

async function taskReopen(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: reopenTask(args.id as string, storeOf(args, ctx)) };
}

async function taskBlock(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: blockTask(args.id as string, args.reason as string, storeOf(args, ctx)) };
}

async function taskUnblock(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: unblockTask(args.id as string, storeOf(args, ctx)) };
}

async function taskReply(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: addTaskMessage(args.id as string, { author: asAgent(args, ctx) ? "agent" : "user", body: args.message as string }, storeOf(args, ctx)) };
}

async function taskRm(args: Args): Promise<VerbResult> {
  const task = taskNamed(args.id as string);
  if (!deleteTask(task.id)) throw taskNotFound(task.id);
  return { task };
}

// ── The table's rows ────────────────────────────────────────────────────────

const idArg: ArgSpec = { name: "id", kind: "string", positional: true, required: true, label: "<id>" };
const agentFlag: ArgSpec = { name: "agent", kind: "boolean" };
const ticketFlag: ArgSpec = { name: "ticket", kind: "string", label: "--ticket <slug>" };
const stepFlag: ArgSpec = { name: "loop_step_id", flag: "loop-step-id", kind: "string", nullable: true, label: "--loop-step-id <step_id>" };
/** The task on no loop step: the command line's null. */
const noStepFlag: ArgSpec = { name: "no-step", kind: "boolean" };

const row = (name: string, summary: string, args: readonly ArgSpec[], handler: Verb["handler"]): Verb => ({
  name: `task.${name}`,
  summary,
  args,
  cli: ["task", name],
  http: null,
  handler,
});

export const TASK_VERBS: readonly Verb[] = [
  row(
    "add",
    "Add a task to a ticket, last of its tasks: this workspace's ticket unless --ticket names one. --agent makes it a step of the agent's own plan; --annotation adds it for one of the developer's pending annotations, attached in the same write, and makes it his. It goes on the loop step under way, or --loop-step-id's, or none with --no-step",
    [
      { name: "title", kind: "string", positional: true, required: true, label: '"<title>"' },
      ticketFlag,
      { name: "body", kind: "string", label: '--body "<text>"' },
      agentFlag,
      stepFlag,
      noStepFlag,
      { name: "annotation_id", flag: "annotation", kind: "string", label: "--annotation <annotation_id>" },
    ],
    taskAdd,
  ),
  row(
    "list",
    "A ticket's tasks, the developer's first, then the agent's: this workspace's ticket, --ticket's, or every ticket's with --all (or outside a workspace). Done ones only with --status done or all; --loop-step-id, only one loop step's",
    [
      ticketFlag,
      { name: "all", kind: "boolean" },
      { name: "source", kind: "string", oneOf: TASK_SOURCES, label: "--source <human|agent>" },
      { name: "status", kind: "string", oneOf: TASK_LIST_STATUSES, label: `--status <${TASK_LIST_STATUSES.join("|")}>` },
      { name: "loop_step_id", flag: "loop-step-id", kind: "string", label: "--loop-step-id <step_id>" },
    ],
    taskList,
  ),
  row("view", "One task in full: its status, its page and pin when it has them, and its whole conversation", [idArg], taskView),
  row(
    "update",
    "Reword a task (--title), or move it to another loop step (--loop-step-id) or none (--no-step). Its status, pin and conversation stay",
    [idArg, { name: "title", kind: "string", label: '--title "<text>"' }, stepFlag, noStepFlag],
    taskUpdate,
  ),
  row(
    "start",
    "Start a task: doing, and no longer blocked. One on no loop step goes on the step under way; --loop-step-id puts it on that one, --no-step on none",
    [idArg, { name: "session", kind: "string", label: "--session <key>" }, stepFlag, noStepFlag],
    taskStart,
  ),
  row(
    "done",
    "Finish a task, with --note saying what was done. Done, except the agent finishing a pin: that goes to review, for the developer to check on the page",
    [idArg, { name: "note", kind: "string", label: '--note "<text>"' }, agentFlag],
    taskDone,
  ),
  row("resolve", "Close a task: done, whatever it was, a pin in review included", [idArg], taskResolve),
  row("reopen", "Put a task back to todo, unblocked", [idArg], taskReopen),
  row("block", "Mark a task blocked, saying why; its status stays", [idArg, { name: "reason", kind: "string", positional: true, required: true, label: '"<reason>"' }], taskBlock),
  row("unblock", "Clear a task's block", [idArg], taskUnblock),
  row(
    "reply",
    "Add a message to a task's conversation; its status stays. --agent says it is the agent's",
    [idArg, { name: "message", kind: "string", positional: true, required: true, label: '"<message>"' }, agentFlag],
    taskReply,
  ),
  row("rm", "Delete a task and its conversation", [idArg], taskRm),
];
