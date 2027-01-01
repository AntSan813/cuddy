/**
 * How the command line writes the annotation verbs' results
 * (core/annotation-verbs.ts). Pure: a result in, lines out.
 */
import type { AnnotationListState } from "../core/annotation-verbs";
import type { ListedAnnotation } from "../core/annotations";
import type { Task } from "../core/tasks";
import { formatStamp } from "../core/when";
import { bold, dim, icons, yellow } from "../ui";

type Lines = string[];

const clamp = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What it is on: its element, else its page; "a note" for one with neither. */
const target = (a: ListedAnnotation): string => a.selector ?? (a.targetText ? `"${clamp(a.targetText, 40)}"` : (a.pageUrl ?? "a note"));

/** Where triage left it: pending (and queued), attached to a task, or dismissed and why. */
function stateText(a: ListedAnnotation): string {
  const by = a.triagedBy ? ` by ${a.triagedBy}` : "";
  if (a.triageState === "attached") return `attached to ${a.taskId ?? "a task"}${by}`;
  if (a.triageState === "dismissed") return `dismissed${by}${a.dismissReason ? `: ${clamp(a.dismissReason, 60)}` : ""}`;
  return a.deliveryState === "queued" ? yellow("pending, queued for Send now") : "pending";
}

export function annotationListText(r: { ticket: string | null; scope?: "all" | "unassigned"; state: AnnotationListState; annotations: ListedAnnotation[] }): Lines {
  const scope = r.ticket ?? (r.scope === "unassigned" ? "no ticket (unassigned)" : "every ticket");
  const which = r.state === "all" ? "Annotations" : `${r.state[0]!.toUpperCase()}${r.state.slice(1)} annotations`;
  if (r.annotations.length === 0) return [`No ${r.state === "all" ? "" : `${r.state} `}annotations on ${scope}.`];
  const lines = r.annotations.flatMap((a) => [
    `${bold(a.id)} ${dim("·")} ${target(a)} ${dim("·")} ${stateText(a)}${r.ticket === null && a.ticketSlug ? dim(` · ${a.ticketSlug}`) : ""}`,
    `  ${clamp(a.comment, 120) || dim("(no comment)")}`,
    ...(a.pageUrl ? [dim(`  page ${a.pageUrl}`)] : []),
    ...a.attachments.map((s) => dim(`  screenshot (${s.kind}): ${s.path}`)),
    dim(`  dropped ${formatStamp(a.createdAt)}`),
  ]);
  return [dim(`${which} on ${scope}`), ...lines];
}

export const annotationAttachText = (r: { annotation: ListedAnnotation; task: Task }): Lines => [
  `${icons.check} Attached ${bold(r.annotation.id)} to ${bold(r.task.id)} ${dim("·")} ${r.task.title}`,
  dim(`  The comment is on the task now; the task is the developer's (${r.task.status}), so finishing it puts it in review.`),
];

export const annotationDismissText = (r: { annotation: ListedAnnotation }): Lines => [
  `${icons.check} Dismissed ${bold(r.annotation.id)}`,
  dim(`  ${r.annotation.dismissReason ?? ""}`),
];
