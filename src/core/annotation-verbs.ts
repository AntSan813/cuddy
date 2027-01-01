/**
 * The annotation verbs: the pins he drops on any page, held for the agent
 * he sent them to to triage (core/annotations.ts). The command line
 * (`cuddy annotation …`) and the agent tools (src/mcp/tools.ts annotation_list,
 * annotation_attach and annotation_dismiss) are projections of these rows;
 * each handler reads its arguments and calls core/annotations.ts, which owns
 * every write. Adding a task for one is `task add --annotation`
 * (core/task-verbs.ts).
 *
 * Who acts is the agent when an agent tool calls (ctx.actor) or the command
 * says --agent, and him otherwise; the annotation records which. No
 * annotation verb sends anything to a session.
 */
import {
  ANNOTATION_TRIAGE_STATES,
  attachAnnotationToTask,
  dismissAnnotation,
  listAnnotations,
  listedAnnotation,
  type AnnotationTriageState,
  type TriageActor,
} from "./annotations";
import { asAgent, opt, ticketHere } from "./task-verbs";
import { getTicketBySlugOrThrow } from "./tickets";
import type { Args, ArgSpec, Verb, VerbContext, VerbResult } from "./verbs";

/** What `annotation list --state` takes: a triage state, or `all`. */
export const ANNOTATION_LIST_STATES = [...ANNOTATION_TRIAGE_STATES, "all"] as const;
export type AnnotationListState = (typeof ANNOTATION_LIST_STATES)[number];

const triageActor = (args: Args, ctx: VerbContext): TriageActor => (asAgent(args, ctx) ? "agent" : "human");

const storeOf = (ctx: VerbContext) => ({ now: ctx.now });

// ── Handlers ────────────────────────────────────────────────────────────────

/** Special `--ticket` selectors on `annotation.list`: every annotation across tickets and unassigned, or unassigned only. */
const ANNOTATION_TICKET_ALL = "all";
const ANNOTATION_TICKET_UNASSIGNED = "unassigned";

/** His annotations, oldest first: pending ones unless --state says otherwise, of the ticket named ("all" for every annotation, "unassigned" for those on no ticket), else the one here, else every ticket's. */
async function annotationList(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const named = opt(args.ticket);
  const state = (args.state as AnnotationListState | undefined) ?? "pending";
  if (named === ANNOTATION_TICKET_ALL) {
    const annotations = listAnnotations({ state: state as AnnotationTriageState | "all" });
    return { ticket: null, scope: "all", state, annotations: annotations.map(listedAnnotation) };
  }
  if (named === ANNOTATION_TICKET_UNASSIGNED) {
    const annotations = listAnnotations({ ticketSlug: null, state: state as AnnotationTriageState | "all" });
    return { ticket: null, scope: "unassigned", state, annotations: annotations.map(listedAnnotation) };
  }
  const ticket = named ? getTicketBySlugOrThrow(named).slug : ticketHere(ctx, "name the ticket whose annotations to list");
  const annotations = listAnnotations({ ticketSlug: ticket ?? undefined, state: state as AnnotationTriageState | "all" });
  return { ticket, state, annotations: annotations.map(listedAnnotation) };
}

async function annotationAttach(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const { annotation, task } = attachAnnotationToTask(args.annotation_id as string, args.task_id as string, triageActor(args, ctx), storeOf(ctx));
  return { annotation: listedAnnotation(annotation), task };
}

async function annotationDismiss(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { annotation: listedAnnotation(dismissAnnotation(args.annotation_id as string, args.reason as string, triageActor(args, ctx), storeOf(ctx))) };
}

// ── The table's rows ────────────────────────────────────────────────────────

const annotationArg: ArgSpec = { name: "annotation_id", kind: "string", positional: true, required: true, label: "<annotation_id>" };
const agentFlag: ArgSpec = { name: "agent", kind: "boolean" };

const row = (name: string, summary: string, args: readonly ArgSpec[], handler: Verb["handler"]): Verb => ({
  name: `annotation.${name}`,
  summary,
  args,
  cli: ["annotation", name],
  http: null,
  handler,
});

export const ANNOTATION_VERBS: readonly Verb[] = [
  row(
    "list",
    "The pins dropped on any page, oldest first, each with its comment and screenshots: those waiting for triage unless --state says otherwise. This workspace's ticket, --ticket's, or every ticket's outside a workspace",
    [
      { name: "ticket", kind: "string", label: "--ticket <slug|all|unassigned>" },
      { name: "state", kind: "string", oneOf: ANNOTATION_LIST_STATES, label: `--state <${ANNOTATION_LIST_STATES.join("|")}>` },
    ],
    annotationList,
  ),
  row(
    "attach",
    "Attach a pending annotation to a task of its ticket: its comment and screenshots become the developer's message on it, and the task becomes the developer's, with the annotation's pin when it had none. --agent says the agent did it",
    [annotationArg, { name: "task_id", kind: "string", positional: true, required: true, label: "<task_id>" }, agentFlag],
    annotationAttach,
  ),
  row(
    "dismiss",
    "Dismiss a pending annotation, saying why: it becomes no task. --agent says the agent did it",
    [annotationArg, { name: "reason", kind: "string", positional: true, required: true, label: '"<reason>"' }, agentFlag],
    annotationDismiss,
  ),
];
