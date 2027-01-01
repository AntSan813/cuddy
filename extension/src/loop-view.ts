/**
 * A ticket's dev loop as the Tasks tab's strip draws it: its layout and its
 * words, pure and DOM-free, so the strip, the open rail and their tests
 * share one model.
 *
 * The rail draws the loop as stages down a narrow panel: each stage a layer
 * of steps whose every predecessor sits in an earlier one, so a straight
 * line of steps is one step per stage, and steps that wait on the same ones
 * stand side by side in the same stage.
 */
import type { LoopEvidenceKind, LoopNodeEvidence, LoopNodeSnapshot, LoopSnapshot, LoopTaskCounts } from "../../src/core/chrome-protocol";

/**
 * The steps in stages: each step one stage below the deepest of the steps
 * it comes after (longest path), in the snapshot's order within a stage. A
 * step behind a cycle or after a step the loop does not have (events
 * damaged by hand) is still drawn, one per stage at the end, rather than
 * lost.
 */
export function loopLayers(nodes: readonly LoopNodeSnapshot[]): LoopNodeSnapshot[][] {
  const ids = new Set(nodes.map((node) => node.id));
  const depth = new Map<string, number>();
  let placed = true;
  while (placed) {
    placed = false;
    for (const node of nodes) {
      if (depth.has(node.id)) continue;
      const before = node.after.filter((id) => ids.has(id));
      if (!before.every((id) => depth.has(id))) continue;
      depth.set(node.id, Math.max(-1, ...before.map((id) => depth.get(id)!)) + 1);
      placed = true;
    }
  }
  const layers: LoopNodeSnapshot[][] = [];
  for (const node of nodes) {
    const at = depth.get(node.id);
    if (at !== undefined) (layers[at] ??= []).push(node);
  }
  const stranded = nodes.filter((node) => !depth.has(node.id)).map((node) => [node]);
  return [...layers.filter(Boolean), ...stranded];
}

/** `45s`, `12m`, `3h`, `2d`: an age at a glance. */
export function shortAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** The step the work is on or comes to next, as the hub's `nextLoopStep` picks it. */
export function currentStep(loop: LoopSnapshot): LoopNodeSnapshot | null {
  const active = loop.nodes.find((node) => node.id === loop.activeStepId);
  if (active) return active;
  const settled = new Set(loop.nodes.filter((node) => node.state === "done" || node.state === "skipped").map((node) => node.id));
  return loop.nodes.find((node) => node.state === "pending" && node.after.every((id) => settled.has(id))) ?? null;
}

export interface LoopStripSummary {
  /** The step under way, or the one the loop comes to next; null when every step is settled. */
  current: LoopNodeSnapshot | null;
  /** Whether `current` is under way rather than only next. */
  active: boolean;
  done: number;
  /** The steps still part of this work: neither skipped nor left behind at the hand-off. */
  applicable: number;
  /** `2/5`. */
  progress: string;
  warnings: number;
  /** How long the step under way has been, `12m`, `3h`; null with nothing under way. */
  elapsed: string | null;
}

/** What the collapsed strip says: the step, the progress, the warnings and how long it has run. */
export function loopStripSummary(loop: LoopSnapshot, nowMs: number): LoopStripSummary {
  const current = currentStep(loop);
  const active = current !== null && current.id === loop.activeStepId;
  const applicable = loop.nodes.filter((node) => node.state !== "skipped" && node.state !== "not-needed").length;
  const done = loop.nodes.filter((node) => node.state === "done").length;
  const entered = active ? current?.enteredAt : undefined;
  return {
    current,
    active,
    done,
    applicable,
    progress: `${done}/${applicable}`,
    warnings: loop.warnings.length,
    elapsed: entered === undefined ? null : shortAge(nowMs - entered),
  };
}

export type ChipTone = "ok" | "fail" | "warn" | "muted";

/** How often elapsed time on an active step redraws. */
export const LOOP_CLOCK_MS = 30_000;

export const LOOP_STATE_LABEL: Readonly<Record<LoopNodeSnapshot["state"], string>> = {
  pending: "Pending",
  active: "Under way",
  done: "Done",
  skipped: "Skipped",
  "not-needed": "Not needed",
};

export const LOOP_STATE_MARK: Readonly<Record<LoopNodeSnapshot["state"], string>> = {
  pending: "○",
  active: "●",
  done: "✓",
  skipped: "↷",
  "not-needed": "–",
};

export const LOOP_EVIDENCE_KIND_LABEL: Readonly<Record<LoopEvidenceKind, string>> = {
  tests: "Tests",
  review: "Review",
  ci: "CI",
  pr: "PR",
  manual: "Check",
};

const STATE_CHIP: Record<LoopNodeEvidence["state"], { mark: string; tone: ChipTone }> = {
  passed: { mark: "✓", tone: "ok" },
  failed: { mark: "✗", tone: "fail" },
  // Work recorded with no verdict yet: not a pass.
  active: { mark: "◐", tone: "warn" },
  missing: { mark: "…", tone: "muted" },
};

/** Whether an artifact string is an http(s) URL safe to link. */
export const isWebUrl = (s: string): boolean => /^https?:\/\//i.test(s);

/** A step's evidence as a badge: `PR ✓`, `Tests ✗`, `Check …`. */
export function formatEvidenceChip(evidence: LoopNodeEvidence): { text: string; tone: ChipTone } {
  const { mark, tone } = STATE_CHIP[evidence.state];
  return { text: `${LOOP_EVIDENCE_KIND_LABEL[evidence.kind]} ${mark}`, tone };
}

/** `2 tasks`, `1/3 tasks` (open of all, when some are finished); null for none. */
export function taskCountLabel(counts: LoopTaskCounts): string | null {
  if (counts.total === 0) return null;
  const tasks = `${counts.total} task${counts.total === 1 ? "" : "s"}`;
  return counts.open > 0 && counts.open < counts.total ? `${counts.open}/${tasks}` : tasks;
}

/** The warnings that name a step, by the `` `id` `` every warning names its steps with. */
export function warningsFor(loop: LoopSnapshot, id: string): string[] {
  return loop.warnings.filter((warning) => warning.includes(`\`${id}\``));
}

/** A warning as a person reads it: the step ids' backticks are for agents. */
export const plainWarning = (text: string): string => text.replaceAll("`", "");
