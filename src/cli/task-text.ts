/**
 * How the command line writes the task verbs' results (core/task-verbs.ts).
 * Pure: a result in, lines out.
 */
import type { AnnotationThreadAnchor } from "../core/chrome-protocol";
import type { TaskListStatus, TaskSummary, ViewedTask } from "../core/task-verbs";
import type { Task, TaskStatus } from "../core/tasks";
import { formatStamp } from "../core/when";
import { bold, cyan, dim, green, icons, keyValueLines, tableLines, yellow } from "../ui";

type Lines = string[];
type Named = Pick<Task, "id" | "title">;

const STATUS_COLORS: Readonly<Record<TaskStatus, (s: string) => string>> = { todo: (s) => s, doing: green, review: cyan, done: dim };
const statusPill = (s: TaskStatus): string => STATUS_COLORS[s](s);

/** Whose it is: his (a task he added, or a pin or note he left on a page), or the agent's. */
const whose = (t: Pick<Task, "source" | "kind">): string =>
  t.source === "agent" ? "agent" : t.kind === "task" ? "human" : t.kind === "note" ? "human note" : "human pin";

const named = (t: Named): string => `${bold(t.id)} ${dim("·")} ${t.title}`;
const did = (msg: string): string => `${icons.check} ${msg}`;
const clamp = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

// ── add, list, view ─────────────────────────────────────────────────────────

/** The loop step it is on, as a fact: `step build`; nothing for none. */
const stepFact = (t: Pick<Task, "loopStepId">): string[] => (t.loopStepId ? [`step ${t.loopStepId}`] : []);

export const taskAddText = (r: { task: Task; annotation?: { id: string } }): Lines => [
  did(`Added ${named(r.task)}`),
  dim(`  ${[r.task.ticketSlug ?? "no ticket", r.task.status, whose(r.task), ...stepFact(r.task)].join(" · ")}`),
  ...(r.annotation ? [dim(`  Annotation ${r.annotation.id} is attached to it: its comment is the first message.`)] : []),
];

export const taskUpdateText = (r: { task: Task }): Lines => [
  did(`Updated ${named(r.task)}`),
  dim(`  ${[r.task.status, r.task.loopStepId ? `step ${r.task.loopStepId}` : "on no loop step"].join(" · ")}`),
];

export function taskListText(r: {
  ticket: string | null;
  status: TaskListStatus;
  source: string | null;
  loop_step_id?: string | null;
  tasks: TaskSummary[];
  done_hidden: number;
}): Lines {
  const scope = r.ticket ?? "every ticket";
  const filters = [r.status === "open" ? null : `status ${r.status}`, r.source ? `${r.source} only` : null, r.loop_step_id ? `step ${r.loop_step_id}` : null]
    .filter(Boolean)
    .join(", ");
  const said = `${scope}${filters ? ` (${filters})` : ""}`;
  const hidden = r.done_hidden > 0 ? [dim(`${r.done_hidden} done not shown: --status all shows them.`)] : [];
  if (r.tasks.length === 0) return [`No tasks on ${said}.`, ...hidden];
  const spansTickets = r.ticket === null;
  const onSteps = r.tasks.some((t) => t.loopStepId !== null);
  const rows = r.tasks.map((t) => [
    bold(t.id),
    statusPill(t.status),
    whose(t),
    ...(spansTickets ? [t.ticketSlug ?? dim("none")] : []),
    ...(onSteps ? [t.loopStepId ?? dim("none")] : []),
    clamp(t.title, 60),
    t.blockedReason ? yellow(`blocked: ${clamp(t.blockedReason, 40)}`) : t.messageCount > 0 ? dim(plural(t.messageCount, "message")) : "",
  ]);
  const headers = ["id", "status", "whose", ...(spansTickets ? ["ticket"] : []), ...(onSteps ? ["step"] : []), "title", ""];
  return [dim(`Tasks on ${said}`), ...tableLines(rows, headers), ...hidden];
}

/** Where a pin sits: its kind, its element, and its place on the page. */
function pinText(a: AnnotationThreadAnchor): string {
  const what = [a.pinKind ?? "element", a.tag ? `<${a.tag}>` : null, a.reactComponents?.length ? a.reactComponents.join(" › ") : null].filter(Boolean).join(" ");
  return `${what} at ${Math.round(a.docX)},${Math.round(a.docY)} on a ${a.viewport.width}×${a.viewport.height} view`;
}

export function taskViewText(r: { task: ViewedTask }): Lines {
  const t = r.task;
  const facts: [string, string][] = [
    ["ticket", t.ticketSlug ?? dim("none")],
    ["status", `${statusPill(t.status)}${t.blockedReason ? `  ${yellow(`blocked: ${t.blockedReason}`)}` : ""}`],
    ["whose", t.kind === "task" ? whose(t) : `${whose(t)} (${t.kind})`],
  ];
  if (t.loopStepId) facts.push(["step", t.loopStepId]);
  if (t.pageUrl) facts.push(["page", t.pageTitle ? `${t.pageTitle} ${dim("·")} ${t.pageUrl}` : t.pageUrl]);
  const target = [t.selector, t.targetText ? `"${t.targetText}"` : null].filter(Boolean).join(dim(" · "));
  if (target) facts.push(["target", target]);
  if (t.anchor) facts.push(["pin", pinText(t.anchor)]);
  if (t.sessionId) facts.push(["session", t.sessionId]);
  if (t.deliveryState === "queued") facts.push(["delivery", yellow("queued, until its session stops waiting on a prompt")]);
  facts.push(["created", formatStamp(t.createdAt)], ["updated", formatStamp(t.updatedAt)]);
  if (t.resolvedAt !== null) facts.push(["closed", formatStamp(t.resolvedAt)]);

  const conversation = t.messages.flatMap((m) => [
    `  ${bold(m.authorLabel ? `${m.author} (${m.authorLabel})` : m.author)} ${dim(formatStamp(m.createdAt))}`,
    ...m.body.split("\n").map((l) => `    ${l}`),
    ...(m.attachments ?? []).map((a) => dim(`    screenshot (${a.kind}): ${a.path}`)),
  ]);
  return [named(t), ...keyValueLines(facts), "", bold("Conversation"), ...(conversation.length > 0 ? conversation : [dim("  (none yet)")])];
}

// ── Changes ─────────────────────────────────────────────────────────────────

export const taskStartText = (r: { task: Task }): Lines => [did(`Started ${named(r.task)}`)];

export const taskDoneText = (r: { task: Task }): Lines =>
  r.task.status === "review"
    ? [did(`${named(r.task)} is in review`), dim(`  A pin is checked on its page, then closed: cuddy task resolve ${r.task.id}.`)]
    : [did(`Done: ${named(r.task)}`)];

export const taskResolveText = (r: { task: Task }): Lines => [did(`Closed ${named(r.task)}`)];

export const taskReopenText = (r: { task: Task }): Lines => [did(`Reopened ${named(r.task)}: todo`)];

export const taskBlockText = (r: { task: Task }): Lines => [did(`Blocked ${named(r.task)}`), dim(`  ${r.task.blockedReason ?? ""}`)];

export const taskUnblockText = (r: { task: Task }): Lines => [did(`Unblocked ${named(r.task)}: ${r.task.status}`)];

export const taskReplyText = (r: { task: Task }): Lines => [did(`Replied on ${named(r.task)}`), dim(`  ${plural(r.task.messages.length, "message")} now.`)];

export const taskRmText = (r: { task: Task }): Lines => [
  did(`Deleted ${named(r.task)}${r.task.messages.length > 0 ? `, and its ${plural(r.task.messages.length, "message")}` : ""}`),
];
