/**
 * Interactive Dev Loop DAG (Directed Acyclic Graph) for a ticket's view,
 * mounted by sea-nav.ts on both surfaces: the full-tab Ticket Control Room
 * (`app.html#/ticket/<slug>`) and the Side Panel's Ticket tab, where a wide
 * graph scrolls sideways inside its own canvas. The Tasks tab keeps the
 * compact loop strip (loop-strip.ts).
 *
 * Pure layout, graph validation, and escaped HTML rendering sit at the top so
 * every geometry calculation, cycle guard, slugifier, and markup rule can be
 * tested without a browser. `mountLoopDag` holds local UI state (inspected
 * step, active editor, form drafts, in-flight status, inline error) completely
 * separate from hub snapshots so periodic pushes never clobber typed text or
 * open forms. Every mutation goes through `LOOP_ACTION` (`skip`, `require`, or
 * `amend` with `expectedRevision`) and never types into any terminal.
 */
import type {
  ChromeTaskSummary,
  LoopAmendOp,
  LoopEvidenceKind,
  LoopNodeKind,
  LoopNodeSnapshot,
  LoopSnapshot,
  LoopTaskCounts,
} from "../../src/core/chrome-protocol";
import { LOOP_EVIDENCE_KINDS, LOOP_LABEL_MAX, LOOP_NODE_KINDS, readStepId, readStepLabel } from "../../src/core/loop-schema";
import { cls, html, type Html } from "../../src/web/html";
import { createFocusKeeper } from "./focus-keeper";
import type { LoopStripAction } from "./loop-strip";
import {
  formatEvidenceChip,
  isWebUrl,
  LOOP_CLOCK_MS,
  LOOP_EVIDENCE_KIND_LABEL,
  LOOP_STATE_LABEL,
  LOOP_STATE_MARK,
  loopLayers,
  loopStripSummary,
  plainWarning,
  shortAge,
  taskCountLabel,
  warningsFor,
} from "./loop-view";

// ── Layout constants & types ────────────────────────────────────────────────

export const NODE_W = 168;
export const NODE_H = 64;
export const COL_GAP = 48;
export const ROW_GAP = 18;
export const PAD_X = 18;
export const PAD_Y = 18;
const ARC_CLEAR = 26;
const ARC_STEP = 18;
const ARC_PAD = 12;
const EDGE_HIT_PAD = 8;

export const DAG_LAYOUT = { nodeW: NODE_W, nodeH: NODE_H, colGap: COL_GAP, rowGap: ROW_GAP, padX: PAD_X, padY: PAD_Y } as const;

export type DagEdgeBaseState = "done" | "active" | "skipped" | "pending";
export type DagEdgeState = "selected" | DagEdgeBaseState;

export interface DagNodeBox {
  node: LoopNodeSnapshot;
  col: number;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DagEdge {
  from: string;
  to: string;
  path: string;
  state: DagEdgeState;
  baseState: DagEdgeBaseState;
  selected: boolean;
}

export interface DagLayout {
  width: number;
  height: number;
  columns: number;
  maxRows: number;
  nodes: DagNodeBox[];
  edges: DagEdge[];
}

export interface LoopDagModel {
  ticketSlug: string;
  loop: LoopSnapshot | null;
  tasks: readonly ChromeTaskSummary[];
  connected: boolean;
}

export type DagEditor = null | "skip" | "rename" | "deps" | "remove" | "add";

export interface LoopDagDrafts {
  skipReason: string;
  renameLabel: string;
  renameReason: string;
  depsAfter: string[];
  depsReason: string;
  removeReason: string;
  addLabel: string;
  addId: string;
  addKind: LoopNodeKind;
  addEvidence: LoopEvidenceKind | "";
  addAfter: string[];
  addBefore: string[];
  addReason: string;
}

export interface LoopDagUi {
  selected: string | null;
  editor: DagEditor;
  /** Graph revision captured when opening an amend editor (`add`/`rename`/`deps`/`remove`) so deferred live pushes never bypass optimistic concurrency. */
  baseRevision: number | null;
  drafts: LoopDagDrafts;
  busy: boolean;
  error: string | null;
  /** Inline notice shown after a conflict refreshes the graph to a newer revision. */
  notice: string | null;
}

export interface RemoveCheck {
  allowed: boolean;
  reason?: string;
  caution?: string;
}

const DAG_SOURCE_LABEL: Readonly<Record<LoopNodeSnapshot["source"], string>> = {
  default: "Default",
  agent: "Added by agent",
  human: "Added by you",
};

const EMPTY_COUNTS: LoopTaskCounts = { total: 0, open: 0, inProgress: 0, blocked: 0, done: 0 };

const safeNodes = (loop: LoopSnapshot): readonly LoopNodeSnapshot[] => (Array.isArray(loop.nodes) ? loop.nodes : []);
const safeAfter = (node: LoopNodeSnapshot): readonly string[] => (Array.isArray(node.after) ? node.after : []);
const safeWarnings = (loop: LoopSnapshot): readonly string[] => (Array.isArray(loop.warnings) ? loop.warnings : []);
const safeCounts = (node: LoopNodeSnapshot): LoopTaskCounts => node.taskCounts ?? EMPTY_COUNTS;
const normalizeLoop = (loop: LoopSnapshot): LoopSnapshot => ({
  ...loop,
  revision: loop.revision ?? 1,
  profile: loop.profile ?? "change",
  nodes: safeNodes(loop).map((n) => ({ ...n, kind: n.kind ?? "work", after: [...safeAfter(n)], taskCounts: safeCounts(n) })),
  warnings: [...safeWarnings(loop)],
  problems: Array.isArray(loop.problems) ? loop.problems : [],
});

export function emptyDagDrafts(): LoopDagDrafts {
  return {
    skipReason: "",
    renameLabel: "",
    renameReason: "",
    depsAfter: [],
    depsReason: "",
    removeReason: "",
    addLabel: "",
    addId: "",
    addKind: "work",
    addEvidence: "",
    addAfter: [],
    addBefore: [],
    addReason: "",
  };
}

export function freshDagUi(): LoopDagUi {
  return { selected: null, editor: null, baseRevision: null, drafts: emptyDagDrafts(), busy: false, error: null, notice: null };
}

const canSkipNode = (n: Pick<LoopNodeSnapshot, "state">): boolean => n.state === "pending" || n.state === "active";

function blockedBeforeIds(nodes: readonly Pick<LoopNodeSnapshot, "id" | "after">[], afterIds: readonly string[]): Set<string> {
  const blocked = new Set<string>(afterIds);
  for (const id of afterIds) {
    for (const anc of ancestorsOf(nodes, id)) blocked.add(anc);
  }
  return blocked;
}

function blockedAfterIds(nodes: readonly Pick<LoopNodeSnapshot, "id" | "after">[], beforeIds: readonly string[]): Set<string> {
  const blocked = new Set<string>(beforeIds);
  for (const id of beforeIds) {
    for (const desc of descendantsOf(nodes, id)) blocked.add(desc);
  }
  return blocked;
}

// ── Pure graph helpers ──────────────────────────────────────────────────────

/** Every step that waits, directly or transitively, on `id` (never includes `id` itself). */
export function descendantsOf(nodes: readonly Pick<LoopNodeSnapshot, "id" | "after">[], id: string): Set<string> {
  const found = new Set<string>();
  const frontier = [id];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const node of nodes) {
      if (node.after.includes(current) && !found.has(node.id)) {
        found.add(node.id);
        frontier.push(node.id);
      }
    }
  }
  return found;
}

/** Every step that `id` waits on, directly or transitively (never includes `id` itself). */
export function ancestorsOf(nodes: readonly Pick<LoopNodeSnapshot, "id" | "after">[], id: string): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const found = new Set<string>();
  const frontier = [id];
  while (frontier.length > 0) {
    const current = byId.get(frontier.pop()!);
    if (!current) continue;
    for (const pred of current.after) {
      if (byId.has(pred) && !found.has(pred)) {
        found.add(pred);
        frontier.push(pred);
      }
    }
  }
  return found;
}

/**
 * Deterministic step ID slug derived from a human label: always passes
 * `readStepId` (1–48 `[a-z0-9_-]`, never a reserved JS object property) and
 * never collides with `existingIds`.
 */
export function slugifyStepId(label: string, existingIds: Iterable<string> = []): string {
  const raw = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  let base = (raw || "step").slice(0, 48);
  if (!readStepId(base).ok) base = `${base.slice(0, 43)}_step`;
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!taken.has(candidate) && readStepId(candidate).ok) return candidate;
  }
}

/**
 * Whether `stepId` can be removed from `loop`, matching `src/core/loop.ts`'s
 * `amendNodes` + `validateLoopDag`: any existing step may be removed as long as
 * at least one step remains. Returns an honest caution when removing an active,
 * done, task-linked, or depended-on step.
 */
export function canRemoveStep(loop: Pick<LoopSnapshot, "nodes">, stepId: string): RemoveCheck {
  const nodes = Array.isArray(loop.nodes) ? loop.nodes : [];
  const target = nodes.find((n) => n.id === stepId);
  if (!target) return { allowed: false, reason: "Step is not in this loop." };
  if (nodes.length <= 1) return { allowed: false, reason: "A loop needs at least one step." };
  const cautions: string[] = [];
  if (target.state === "active") cautions.push("This step is currently under way; removing it leaves no active step.");
  else if (target.state === "done") cautions.push("This step is already marked done.");
  const count = taskCountLabel(safeCounts(target));
  if (count) cautions.push(`${count} linked to this step will stay on the ticket.`);
  if (nodes.some((n) => n.id !== stepId && safeAfter(n).includes(stepId))) {
    cautions.push("Steps waiting on it will wait on its predecessors instead.");
  }
  return cautions.length > 0 ? { allowed: true, caution: cautions.join(" ") } : { allowed: true };
}

/** Default predecessor(s) when opening `+ Add step`: the selected step, else the last non-handoff step. */
export function defaultAddAfter(loop: Pick<LoopSnapshot, "nodes">, selectedId: string | null): string[] {
  const nodes = Array.isArray(loop.nodes) ? loop.nodes : [];
  if (nodes.length === 0) return [];
  if (selectedId && nodes.some((n) => n.id === selectedId)) return [selectedId];
  const lastWork = [...nodes].reverse().find((n) => (n.kind ?? "work") !== "handoff");
  return [(lastWork ?? nodes.at(-1)!).id];
}

// ── Deterministic horizontal layered layout ─────────────────────────────────

function edgeBaseState(from: LoopNodeSnapshot, to: LoopNodeSnapshot): DagEdgeBaseState {
  if (from.state === "skipped" || from.state === "not-needed" || to.state === "skipped" || to.state === "not-needed") return "skipped";
  if (from.state === "active" || to.state === "active") return "active";
  if (from.state === "done" && to.state === "done") return "done";
  return "pending";
}

const EDGE_PAINT_ORDER: Readonly<Record<DagEdgeState, number>> = {
  pending: 0,
  skipped: 0,
  done: 1,
  active: 2,
  selected: 3,
};

function cubicPoint(
  x1: number,
  y1: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x2: number,
  y2: number,
  t: number,
): [number, number] {
  const u = 1 - t;
  const x = u * u * u * x1 + 3 * u * u * t * cx1 + 3 * u * t * t * cx2 + t * t * t * x2;
  const y = u * u * u * y1 + 3 * u * u * t * cy1 + 3 * u * t * t * cy2 + t * t * t * y2;
  return [x, y];
}

function curveHitsBoxes(
  x1: number,
  y1: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x2: number,
  y2: number,
  obstacles: readonly DagNodeBox[],
  padX: number,
  padY: number,
): boolean {
  if (obstacles.length === 0) return false;
  const steps = 32;
  for (let i = 1; i < steps; i++) {
    const [x, y] = cubicPoint(x1, y1, cx1, cy1, cx2, cy2, x2, y2, i / steps);
    for (const box of obstacles) {
      if (x >= box.x - padX && x <= box.x + box.w + padX && y >= box.y - padY && y <= box.y + box.h + padY) return true;
    }
  }
  return false;
}

interface RawEdgeGeom {
  from: string;
  to: string;
  x1: number;
  y1: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x2: number;
  y2: number;
  state: DagEdgeState;
  baseState: DagEdgeBaseState;
  selected: boolean;
}

interface BowedEdgeSpec {
  fromBox: DagNodeBox;
  toBox: DagNodeBox;
  baseState: DagEdgeBaseState;
  selected: boolean;
  state: DagEdgeState;
  side: "above" | "below";
  topClear: boolean;
  bottomClear: boolean;
  minCol: number;
  maxCol: number;
  spanCols: number;
  obstacles: DagNodeBox[];
  siblingObstacles: DagNodeBox[];
  envTop: number;
  envBottom: number;
}

function assignArcLanes(specs: BowedEdgeSpec[]): Map<BowedEdgeSpec, number> {
  const sorted = [...specs].sort(
    (a, b) =>
      a.spanCols - b.spanCols ||
      a.minCol - b.minCol ||
      a.fromBox.node.id.localeCompare(b.fromBox.node.id) ||
      a.toBox.node.id.localeCompare(b.toBox.node.id),
  );
  const laneIntervals: { min: number; max: number }[][] = [];
  const lanes = new Map<BowedEdgeSpec, number>();
  for (const spec of sorted) {
    let chosen = -1;
    for (let i = 0; i < laneIntervals.length; i++) {
      const overlaps = laneIntervals[i]!.some((iv) =>
        spec.minCol === spec.maxCol || iv.min === iv.max
          ? !(iv.max < spec.minCol || spec.maxCol < iv.min)
          : !(iv.max <= spec.minCol || spec.maxCol <= iv.min),
      );
      if (!overlaps) {
        chosen = i;
        break;
      }
    }
    if (chosen < 0) {
      chosen = laneIntervals.length;
      laneIntervals.push([]);
    }
    laneIntervals[chosen]!.push({ min: spec.minCol, max: spec.maxCol });
    lanes.set(spec, chosen);
  }
  return lanes;
}

/**
 * Pure deterministic left-to-right layered DAG geometry built directly on
 * `loopLayers(loop.nodes)`. Shorter columns center vertically against the
 * tallest column so linear chains read straight and parallel branches form
 * balanced diamonds. Multi-column skip edges and damaged backward edges bow
 * cleanly around intermediate node boxes with deterministic lane staggering
 * and expanded canvas headroom so curves never clip or collide with cards.
 */
export function computeDagLayout(loop: Pick<LoopSnapshot, "nodes">, selectedId: string | null = null): DagLayout {
  const rawNodes = Array.isArray(loop.nodes) ? loop.nodes : [];
  if (rawNodes.length === 0) {
    return { width: PAD_X * 2, height: PAD_Y * 2, columns: 0, maxRows: 0, nodes: [], edges: [] };
  }
  const layers = loopLayers(rawNodes);
  const columns = layers.length;
  const maxRows = Math.max(1, ...layers.map((layer) => layer.length));
  const contentW = columns * NODE_W + Math.max(0, columns - 1) * COL_GAP;
  const contentH = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
  const width = PAD_X * 2 + contentW;
  const baseHeight = PAD_Y * 2 + contentH;

  const boxes: DagNodeBox[] = [];
  const byId = new Map<string, DagNodeBox>();
  for (let col = 0; col < layers.length; col++) {
    const layer = layers[col]!;
    const colH = layer.length * NODE_H + Math.max(0, layer.length - 1) * ROW_GAP;
    const startY = PAD_Y + Math.round((contentH - colH) / 2);
    const x = PAD_X + col * (NODE_W + COL_GAP);
    for (let row = 0; row < layer.length; row++) {
      const node = layer[row]!;
      const y = startY + row * (NODE_H + ROW_GAP);
      const box: DagNodeBox = { node, col, row, x, y, w: NODE_W, h: NODE_H };
      boxes.push(box);
      byId.set(node.id, box);
    }
  }

  const rawEdges: RawEdgeGeom[] = [];
  const bowedAbove: BowedEdgeSpec[] = [];
  const bowedBelow: BowedEdgeSpec[] = [];

  for (const node of rawNodes) {
    const toBox = byId.get(node.id);
    if (!toBox) continue;
    for (const predId of safeAfter(node)) {
      const fromBox = byId.get(predId);
      if (!fromBox) continue;
      const baseState = edgeBaseState(fromBox.node, toBox.node);
      const selected = selectedId !== null && (fromBox.node.id === selectedId || toBox.node.id === selectedId);
      const state: DagEdgeState = selected ? "selected" : baseState;

      const x1 = fromBox.x + fromBox.w;
      const y1 = fromBox.y + Math.round(fromBox.h / 2);
      const x2 = toBox.x;
      const y2 = toBox.y + Math.round(toBox.h / 2);
      const span = Math.max(COL_GAP, Math.abs(x2 - x1));
      const dx = Math.round(span * 0.5);
      const cx1 = x1 + dx;
      const cx2 = x2 - dx;

      const colDiff = toBox.col - fromBox.col;
      const backward = colDiff <= 0;
      const midBoxes = colDiff > 1 ? boxes.filter((b) => b.col > fromBox.col && b.col < toBox.col) : [];
      const needsBow = backward || (colDiff > 1 && curveHitsBoxes(x1, y1, cx1, y1, cx2, y2, x2, y2, midBoxes, 4, EDGE_HIT_PAD));

      if (!needsBow) {
        rawEdges.push({ from: fromBox.node.id, to: toBox.node.id, x1, y1, cx1, cy1: y1, cx2, cy2: y2, x2, y2, state, baseState, selected });
        continue;
      }

      const minCol = Math.min(fromBox.col, toBox.col);
      const maxCol = Math.max(fromBox.col, toBox.col);
      const spanBoxes = backward
        ? boxes.filter((b) => b.col >= minCol && b.col <= maxCol)
        : midBoxes;
      const siblingObstacles = backward
        ? []
        : boxes.filter((b) => b !== fromBox && b !== toBox && (b.col === fromBox.col || b.col === toBox.col));
      const envBoxes = [...spanBoxes, fromBox, toBox];
      const envTop = Math.min(...envBoxes.map((b) => b.y));
      const envBottom = Math.max(...envBoxes.map((b) => b.y + b.h));
      const topClear = fromBox.row === 0 && toBox.row === 0;
      const bottomClear =
        fromBox.row === layers[fromBox.col]!.length - 1 && toBox.row === layers[toBox.col]!.length - 1;
      const midEndpointY = (fromBox.y + fromBox.h / 2 + toBox.y + toBox.h / 2) / 2;
      const distAbove = midEndpointY - envTop;
      const distBelow = envBottom - midEndpointY;
      const side: "above" | "below" =
        topClear && !bottomClear ? "above" : bottomClear && !topClear ? "below" : distBelow < distAbove ? "below" : "above";

      const spec: BowedEdgeSpec = {
        fromBox,
        toBox,
        baseState,
        selected,
        state,
        side,
        topClear,
        bottomClear,
        minCol,
        maxCol,
        spanCols: maxCol - minCol,
        obstacles: backward ? spanBoxes.filter((b) => b !== fromBox && b !== toBox) : midBoxes,
        siblingObstacles,
        envTop,
        envBottom,
      };
      if (side === "above") bowedAbove.push(spec);
      else bowedBelow.push(spec);
    }
  }

  const routeBowed = (specs: BowedEdgeSpec[]) => {
    const lanes = assignArcLanes(specs);
    for (const spec of specs) {
      const lane = lanes.get(spec) ?? 0;
      const { fromBox, toBox, side, topClear, bottomClear, obstacles, siblingObstacles, envTop, envBottom } = spec;
      const forward = toBox.col > fromBox.col;
      const selfLoop = fromBox === toBox;
      const above = side === "above";
      const faceClear = above ? topClear : bottomClear;

      let x1: number;
      let y1: number;
      let x2: number;
      let y2: number;
      let cx1: number;
      let cx2: number;

      if (selfLoop) {
        x1 = fromBox.x + Math.round(fromBox.w * 0.72);
        x2 = fromBox.x + Math.round(fromBox.w * 0.28);
        y1 = above ? fromBox.y : fromBox.y + fromBox.h;
        y2 = y1;
        cx1 = x1;
        cx2 = x2;
      } else if (!forward) {
        x1 = fromBox.x + Math.round(fromBox.w * 0.25);
        x2 = toBox.x + Math.round(toBox.w * 0.75);
        y1 = above ? fromBox.y : fromBox.y + fromBox.h;
        y2 = above ? toBox.y : toBox.y + toBox.h;
        const dx = Math.round((x2 - x1) * 0.16);
        cx1 = x1 + dx;
        cx2 = x2 - dx;
      } else if (faceClear) {
        x1 = fromBox.x + Math.round(fromBox.w * 0.78);
        x2 = toBox.x + Math.round(toBox.w * 0.22);
        y1 = above ? fromBox.y : fromBox.y + fromBox.h;
        y2 = above ? toBox.y : toBox.y + toBox.h;
        const dx = Math.round((x2 - x1) * 0.16);
        cx1 = x1 + dx;
        cx2 = x2 - dx;
      } else {
        x1 = fromBox.x + fromBox.w;
        x2 = toBox.x;
        y1 = fromBox.y + Math.round(fromBox.h * (above ? 0.3 : 0.7));
        y2 = toBox.y + Math.round(toBox.h * (above ? 0.3 : 0.7));
        const dx = Math.round(COL_GAP * 0.35);
        cx1 = x1 + dx;
        cx2 = x2 - dx;
      }

      const targetApex = above ? envTop - ARC_CLEAR - lane * ARC_STEP : envBottom + ARC_CLEAR + lane * ARC_STEP;
      let cy = Math.round((targetApex - 0.125 * (y1 + y2)) / 0.75);
      // Refine outward if an asymmetric endpoint height pulls the arc close to any intervening box.
      for (let tries = 0; tries < 24; tries++) {
        const hitMid = curveHitsBoxes(x1, y1, cx1, cy, cx2, cy, x2, y2, obstacles, 4, EDGE_HIT_PAD);
        const hitSib = curveHitsBoxes(x1, y1, cx1, cy, cx2, cy, x2, y2, siblingObstacles, 0, 4);
        if (!hitMid && !hitSib) break;
        cy += above ? -8 : 8;
      }

      rawEdges.push({
        from: fromBox.node.id,
        to: toBox.node.id,
        x1,
        y1,
        cx1,
        cy1: cy,
        cx2,
        cy2: cy,
        x2,
        y2,
        state: spec.state,
        baseState: spec.baseState,
        selected: spec.selected,
      });
    }
  };

  routeBowed(bowedAbove);
  routeBowed(bowedBelow);

  let minY = PAD_Y;
  let maxY = baseHeight - PAD_Y;
  for (const e of rawEdges) {
    minY = Math.min(minY, e.y1, e.cy1, e.cy2, e.y2);
    maxY = Math.max(maxY, e.y1, e.cy1, e.cy2, e.y2);
  }
  const topShift = minY < ARC_PAD ? Math.ceil(ARC_PAD - minY) : 0;
  if (topShift > 0) {
    for (const box of boxes) box.y += topShift;
  }
  const height = Math.max(baseHeight + topShift, Math.ceil(maxY + topShift + ARC_PAD));

  const edges: DagEdge[] = rawEdges.map((e) => ({
    from: e.from,
    to: e.to,
    path: `M ${e.x1},${e.y1 + topShift} C ${e.cx1},${e.cy1 + topShift} ${e.cx2},${e.cy2 + topShift} ${e.x2},${e.y2 + topShift}`,
    state: e.state,
    baseState: e.baseState,
    selected: e.selected,
  }));

  edges.sort((a, b) => EDGE_PAINT_ORDER[a.state] - EDGE_PAINT_ORDER[b.state]);
  return { width, height, columns, maxRows, nodes: boxes, edges };
}

// ── Pure HTML rendering ─────────────────────────────────────────────────────

let nextDagId = 0;

function arrowMarker(state: DagEdgeState, idPrefix: string): Html {
  return html`<marker id="${idPrefix}-arrow-${state}" class="dag-arrow is-${state}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0,1 L 7,4 L 0,7 z" /></marker>`;
}

const ARROW_STATES: readonly DagEdgeState[] = ["pending", "done", "active", "skipped", "selected"];

function dagHeader(loop: LoopSnapshot, model: LoopDagModel, ui: LoopDagUi, nowMs: number): Html {
  const s = loopStripSummary(loop, nowMs);
  const pillTone = s.current ? (s.active ? "active" : "pending") : "done";
  const pillText = s.current
    ? s.active
      ? `${s.current.label} · under way${s.elapsed ? ` · ${s.elapsed}` : ""}`
      : `${s.current.label} next`
    : "Loop settled";
  const disabled = !model.connected || ui.busy;
  return html`<header class="dag-head">
  <div class="dag-head-left">
    <h3 class="dag-title">Dev loop</h3>
    <span class="${cls("dag-summary-pill", `is-${pillTone}`)}" data-dag-summary><span class="dag-pill-dot" aria-hidden="true"></span>${pillText}</span>
    <span class="dag-meta-chip tnum" data-dag-progress title="${`${s.done} of ${s.applicable} steps done`}">${s.progress}</span>
    <span class="dag-meta-chip" data-dag-profile title="Loop profile">${loop.profile}</span>
    <span class="dag-meta-chip tnum" data-dag-revision title="Graph revision">rev ${loop.revision}</span>
    ${s.warnings > 0 && html`<span class="dag-warn-pill" data-dag-warnings title="${loop.warnings.map(plainWarning).join("\n")}">⚠ ${s.warnings}</span>`}
  </div>
  <button type="button" class="btn sm ghost dag-add-btn" data-dag-add-toggle aria-expanded="${String(ui.editor === "add")}"${disabled ? html` disabled` : null}>+ Add step</button>
</header>`;
}

function dagNodeHtml(box: DagNodeBox, loop: LoopSnapshot, ui: LoopDagUi, nowMs: number): Html {
  const n = box.node;
  const picked = ui.selected === n.id;
  const evidence = n.evidence ? formatEvidenceChip(n.evidence) : null;
  const count = taskCountLabel(safeCounts(n));
  const stepWarnings = warningsFor(loop, n.id);
  const elapsed = n.state === "active" && n.enteredAt !== undefined ? shortAge(nowMs - n.enteredAt) : null;
  return html`<button type="button" class="${cls("dag-node", `is-${n.state}`, picked && "is-selected", n.kind === "handoff" && "is-handoff")}" style="left:${box.x}px;top:${box.y}px;width:${box.w}px;height:${box.h}px" data-dag-step="${n.id}" data-state="${n.state}" aria-pressed="${String(picked)}" title="${`${n.label}: ${LOOP_STATE_LABEL[n.state]}`}">
  <span class="dag-node-top">
    <span class="${cls("dag-mark", `is-${n.state}`)}" aria-hidden="true">${LOOP_STATE_MARK[n.state]}</span>
    <span class="dag-node-label">${n.label}</span>
    ${n.kind === "handoff" && html`<span class="dag-kind-chip">handoff</span>`}
    ${stepWarnings.length > 0 && html`<span class="dag-node-warn" data-dag-node-warn title="${stepWarnings.map(plainWarning).join("\n")}">⚠</span>`}
  </span>
  <span class="dag-node-foot">
    ${elapsed && html`<span class="dag-node-elapsed tnum" data-dag-elapsed>${elapsed}</span>`}
    ${evidence && html`<span class="${cls("loop-chip", "evidence", evidence.tone)}" data-role="evidence" title="${n.evidence?.summary ?? ""}">${evidence.text}</span>`}
    ${count && html`<span class="loop-chip" data-role="task-count">${count}</span>`}
    ${!elapsed && !evidence && !count && html`<span class="dag-node-sub">${LOOP_STATE_LABEL[n.state]}</span>`}
  </span>
</button>`;
}

function dagGraphHtml(loop: LoopSnapshot, ui: LoopDagUi, nowMs: number, idPrefix: string): Html {
  const layout = computeDagLayout(loop, ui.selected);
  return html`<div class="dag-canvas-wrap" data-dag-canvas-wrap>
  <div class="dag-canvas" data-dag-canvas style="width:${layout.width}px;height:${layout.height}px">
    <svg class="dag-edges" data-dag-edges width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true">
      <defs>${ARROW_STATES.map((state) => arrowMarker(state, idPrefix))}</defs>
      ${layout.edges.map(
        (edge) =>
          html`<path class="${cls("dag-edge", `is-${edge.state}`, edge.selected && edge.baseState !== edge.state && `base-${edge.baseState}`)}" data-dag-edge="${`${edge.from}:${edge.to}`}" data-dag-from="${edge.from}" data-dag-to="${edge.to}" data-edge-state="${edge.state}" d="${edge.path}" marker-end="url(#${idPrefix}-arrow-${edge.state})" />`,
      )}
    </svg>
    <div class="dag-nodes" role="group" aria-label="Dev loop steps">${layout.nodes.map((box) => dagNodeHtml(box, loop, ui, nowMs))}</div>
  </div>
</div>`;
}

function timingText(n: LoopNodeSnapshot, nowMs: number): string | null {
  if (n.state === "active" && n.enteredAt !== undefined) return `Under way for ${shortAge(nowMs - n.enteredAt)}`;
  if (n.enteredAt !== undefined && n.completedAt !== undefined) return `Ran for ${shortAge(n.completedAt - n.enteredAt)}`;
  if (n.completedAt !== undefined) return `Completed ${shortAge(nowMs - n.completedAt)} ago`;
  if (n.enteredAt !== undefined) return `Started ${shortAge(nowMs - n.enteredAt)} ago`;
  return null;
}

const metaRow = (label: string, value: Html | string): Html => html`<dt>${label}</dt><dd>${value}</dd>`;

function errorBanner(error: string | null): Html | null {
  return error ? html`<p class="dag-error" role="alert" data-dag-error>${error}</p>` : null;
}

function noticeBanner(notice: string | null): Html | null {
  return notice ? html`<p class="dag-notice" role="status" data-dag-notice>${notice}</p>` : null;
}

function inspectorForm(n: LoopNodeSnapshot, loop: LoopSnapshot, model: LoopDagModel, ui: LoopDagUi): Html | null {
  const disabled = !model.connected || ui.busy;
  if (ui.editor === "skip") {
    if (!canSkipNode(n)) return null;
    return html`<form class="dag-form" data-dag-form="skip" data-dag-ticket="${model.ticketSlug}" data-dag-step-form="${n.id}">
  <label class="dag-field"><span>Why skip ${n.label}?</span><input type="text" class="dag-input" data-dag-field="skipReason" placeholder="Why this work doesn't need it" value="${ui.drafts.skipReason}" /></label>
  ${errorBanner(ui.error)}
  <div class="dag-form-actions">
    <button type="button" class="btn sm ghost" data-dag-cancel>Cancel</button>
    <button type="submit" class="btn sm" data-dag-confirm${disabled ? html` disabled` : null}>${ui.busy ? "Skipping…" : "Skip step"}</button>
  </div>
</form>`;
  }
  if (ui.editor === "rename") {
    return html`<form class="dag-form" data-dag-form="rename" data-dag-ticket="${model.ticketSlug}" data-dag-step-form="${n.id}">
  <div class="dag-form-row">
    <label class="dag-field"><span>New label</span><input type="text" class="dag-input" data-dag-field="renameLabel" maxlength="${LOOP_LABEL_MAX}" placeholder="Step label" value="${ui.drafts.renameLabel}" /></label>
    <label class="dag-field"><span>Reason</span><input type="text" class="dag-input" data-dag-field="renameReason" placeholder="Why rename this step" value="${ui.drafts.renameReason}" /></label>
  </div>
  ${errorBanner(ui.error)}${noticeBanner(ui.notice)}
  <div class="dag-form-actions">
    <button type="button" class="btn sm ghost" data-dag-cancel>Cancel</button>
    <button type="submit" class="btn sm" data-dag-confirm${disabled ? html` disabled` : null}>${ui.busy ? "Saving…" : "Save label"}</button>
  </div>
</form>`;
  }
  if (ui.editor === "deps") {
    const blocked = descendantsOf(loop.nodes, n.id);
    const candidates = loop.nodes.filter((cand) => cand.id !== n.id);
    const chosen = new Set(ui.drafts.depsAfter);
    return html`<form class="dag-form" data-dag-form="deps" data-dag-ticket="${model.ticketSlug}" data-dag-step-form="${n.id}">
  <fieldset class="dag-checks">
    <legend>Comes after</legend>
    ${
      candidates.length > 0
        ? html`<div class="dag-check-grid">${candidates.map((cand) => {
            const cyclic = blocked.has(cand.id);
            const checked = !cyclic && chosen.has(cand.id);
            return html`<label class="${cls("dag-check", cyclic && "is-disabled")}" title="${cyclic ? `${cand.label} depends on ${n.label} (would create a cycle)` : `Wait for ${cand.label}`}">
  <input type="checkbox" data-dag-dep="${cand.id}" value="${cand.id}"${checked ? html` checked` : null}${cyclic || disabled ? html` disabled` : null} />
  <span>${cand.label}</span>${cyclic && html`<small class="dag-check-note">cycle</small>`}
</label>`;
          })}</div>`
        : html`<p class="dag-hint">No other steps in this loop.</p>`
    }
  </fieldset>
  <label class="dag-field"><span>Reason</span><input type="text" class="dag-input" data-dag-field="depsReason" placeholder="Why change its dependencies" value="${ui.drafts.depsReason}" /></label>
  ${errorBanner(ui.error)}${noticeBanner(ui.notice)}
  <div class="dag-form-actions">
    <button type="button" class="btn sm ghost" data-dag-cancel>Cancel</button>
    <button type="submit" class="btn sm" data-dag-confirm${disabled ? html` disabled` : null}>${ui.busy ? "Saving…" : "Save dependencies"}</button>
  </div>
</form>`;
  }
  if (ui.editor === "remove") {
    const check = canRemoveStep(loop, n.id);
    return html`<form class="dag-form dag-form-danger" data-dag-form="remove" data-dag-ticket="${model.ticketSlug}" data-dag-step-form="${n.id}">
  ${check.caution && html`<p class="dag-caution" data-dag-remove-caution>${check.caution}</p>`}
  <label class="dag-field"><span>Why remove ${n.label}?</span><input type="text" class="dag-input" data-dag-field="removeReason" placeholder="Why this step isn't needed" value="${ui.drafts.removeReason}" /></label>
  ${errorBanner(ui.error)}${noticeBanner(ui.notice)}
  <div class="dag-form-actions">
    <button type="button" class="btn sm ghost" data-dag-cancel>Cancel</button>
    <button type="submit" class="btn sm dag-danger-btn" data-dag-confirm${disabled || !check.allowed ? html` disabled` : null}>${ui.busy ? "Removing…" : "Remove step"}</button>
  </div>
</form>`;
  }
  return null;
}

function inspectorHtml(n: LoopNodeSnapshot, loop: LoopSnapshot, model: LoopDagModel, ui: LoopDagUi, nowMs: number): Html {
  const linked = model.tasks.filter((t) => t.loopStepId === n.id);
  const notes = warningsFor(loop, n.id);
  const evidence = n.evidence ? formatEvidenceChip(n.evidence) : null;
  const artifact = n.evidence?.artifact;
  const timing = timingText(n, nowMs);
  const byId = new Map(loop.nodes.map((node) => [node.id, node]));
  const afterLabels = n.after.map((id) => byId.get(id)?.label ?? id);
  const removeCheck = canRemoveStep(loop, n.id);
  const disabled = !model.connected || ui.busy;
  const form = inspectorForm(n, loop, model, ui);
  return html`<section class="dag-inspector" data-dag-inspector data-step="${n.id}" aria-label="Step inspector: ${n.label}">
  <div class="dag-inspect-head">
    <div class="dag-inspect-title">
      <strong>${n.label}</strong>
      <code>${n.id}</code>
      ${n.kind === "handoff" && html`<span class="dag-kind-chip">handoff</span>`}
      <span class="${cls("loop-chip", "loop-state", n.state)}">${LOOP_STATE_LABEL[n.state]}</span>
    </div>
    <button type="button" class="dag-close-btn" data-dag-close-inspector aria-label="Close step inspector" title="Close">×</button>
  </div>
  <dl class="dag-meta">${[
    metaRow("Source", DAG_SOURCE_LABEL[n.source]),
    metaRow("After", afterLabels.length > 0 ? afterLabels.join(", ") : "Start of loop"),
    timing && metaRow("Timing", timing),
    n.note && metaRow("Note", n.note),
    n.skipReason && metaRow("Skipped", `${n.skipReason}${n.skippedBy ? ` (by ${n.skippedBy === "human" ? "you" : "agent"})` : ""}`),
    evidence &&
      n.evidence &&
      metaRow(
        "Evidence",
        html`${[evidence.text, n.evidence.summary].filter(Boolean).join(" · ")}${artifact && (isWebUrl(artifact) ? html` · <a href="${artifact}" target="_blank" rel="noopener noreferrer">${artifact}</a>` : ` · ${artifact}`)}`,
      ),
  ]}</dl>
  ${notes.length > 0 && html`<ul class="loop-warnings">${notes.map((w) => html`<li>⚠ ${plainWarning(w)}</li>`)}</ul>`}
  <div class="dag-linked" data-role="dag-linked-tasks">
    <h4>Linked tasks (${linked.length})</h4>
    ${
      linked.length > 0
        ? html`<ul>${linked.map(
            (t) =>
              html`<li><button type="button" class="loop-task" data-dag-open-task="${t.id}" title="Jump to task in ticket"><span class="${cls("loop-task-state", t.blockedReason !== null && t.status !== "done" ? "blocked" : t.status)}" aria-hidden="true"></span><span class="loop-task-title">${t.title}</span></button></li>`,
          )}</ul>`
        : html`<p class="loop-muted">No tasks are linked to this step.</p>`
    }
  </div>
  <div class="dag-actions">
    ${
      n.state === "skipped"
        ? html`<button type="button" class="btn sm" data-dag-action="restore"${disabled ? html` disabled` : null}>Restore</button>`
        : (n.state === "pending" || n.state === "active") &&
          html`<button type="button" class="${cls("btn sm ghost", ui.editor === "skip" && "is-active")}" data-dag-action="skip" aria-expanded="${String(ui.editor === "skip")}"${disabled ? html` disabled` : null}>Skip…</button>`
    }
    <button type="button" class="${cls("btn sm ghost", ui.editor === "rename" && "is-active")}" data-dag-action="rename" aria-expanded="${String(ui.editor === "rename")}"${disabled ? html` disabled` : null}>Rename…</button>
    <button type="button" class="${cls("btn sm ghost", ui.editor === "deps" && "is-active")}" data-dag-action="deps" aria-expanded="${String(ui.editor === "deps")}"${disabled ? html` disabled` : null}>Dependencies…</button>
    <button type="button" class="${cls("btn sm ghost dag-remove-trigger", ui.editor === "remove" && "is-active")}" data-dag-action="remove" aria-expanded="${String(ui.editor === "remove")}"${disabled || !removeCheck.allowed ? html` disabled` : null} title="${removeCheck.allowed ? "Remove this step from the loop" : removeCheck.reason ?? ""}">Remove…</button>
  </div>
  ${!form && errorBanner(ui.error)}${!form && noticeBanner(ui.notice)}
  ${form}
</section>`;
}

function addComposerHtml(loop: LoopSnapshot, model: LoopDagModel, ui: LoopDagUi): Html {
  const existingIds = new Set(loop.nodes.map((n) => n.id));
  const autoSlug = slugifyStepId(ui.drafts.addLabel, existingIds);
  const effectiveId = ui.drafts.addId.trim() || autoSlug;
  const chosenAfter = new Set(ui.drafts.addAfter);
  const chosenBefore = new Set(ui.drafts.addBefore);
  const blockedBefore = blockedBeforeIds(loop.nodes, ui.drafts.addAfter);
  const blockedAfter = blockedAfterIds(loop.nodes, ui.drafts.addBefore);
  const disabled = !model.connected || ui.busy;
  return html`<form class="dag-add-form" data-dag-add-form data-dag-ticket="${model.ticketSlug}">
  <div class="dag-add-head">
    <div class="dag-inspect-title">
      <strong>Add step to loop</strong>
      <span class="dag-hint">ID: <code data-dag-add-id-preview>${effectiveId}</code></span>
    </div>
    <button type="button" class="dag-close-btn" data-dag-cancel aria-label="Cancel adding step" title="Cancel">×</button>
  </div>
  <div class="dag-form-row">
    <label class="dag-field"><span>Label</span><input type="text" class="dag-input" data-dag-field="addLabel" maxlength="${LOOP_LABEL_MAX}" placeholder="e.g. QA Sweep" value="${ui.drafts.addLabel}" /></label>
    <label class="dag-field"><span>Custom ID <small>(optional)</small></span><input type="text" class="dag-input dag-input-mono" data-dag-field="addId" maxlength="48" placeholder="${autoSlug}" value="${ui.drafts.addId}" /></label>
  </div>
  <div class="dag-form-row">
    <label class="dag-field"><span>Kind</span><select class="dag-select" data-dag-field="addKind">${LOOP_NODE_KINDS.map((k) => html`<option value="${k}"${ui.drafts.addKind === k ? html` selected` : null}>${k === "handoff" ? "Handoff (ends loop)" : "Work step"}</option>`)}</select></label>
    <label class="dag-field"><span>Evidence</span><select class="dag-select" data-dag-field="addEvidence"><option value=""${ui.drafts.addEvidence === "" ? html` selected` : null}>None</option>${LOOP_EVIDENCE_KINDS.map((k) => html`<option value="${k}"${ui.drafts.addEvidence === k ? html` selected` : null}>${LOOP_EVIDENCE_KIND_LABEL[k]}</option>`)}</select></label>
  </div>
  <div class="dag-form-row">
    <fieldset class="dag-checks">
      <legend>After (predecessors)</legend>
      <div class="dag-check-grid">${loop.nodes.map((cand) => {
        const cyclic = blockedAfter.has(cand.id);
        const checked = !cyclic && chosenAfter.has(cand.id);
        return html`<label class="${cls("dag-check", cyclic && "is-disabled")}" title="${cyclic ? `Putting this after ${cand.label} would create a cycle` : `Runs after ${cand.label}`}">
  <input type="checkbox" data-dag-add-after="${cand.id}" value="${cand.id}"${checked ? html` checked` : null}${cyclic || disabled ? html` disabled` : null} />
  <span>${cand.label}</span>
</label>`;
      })}</div>
    </fieldset>
    <fieldset class="dag-checks">
      <legend>Before (optional successors)</legend>
      <div class="dag-check-grid">${loop.nodes.map((cand) => {
        const cyclic = blockedBefore.has(cand.id);
        const checked = !cyclic && chosenBefore.has(cand.id);
        return html`<label class="${cls("dag-check", cyclic && "is-disabled")}" title="${cyclic ? `Putting this before ${cand.label} would create a cycle` : `${cand.label} waits on this new step`}">
  <input type="checkbox" data-dag-add-before="${cand.id}" value="${cand.id}"${checked ? html` checked` : null}${cyclic || disabled ? html` disabled` : null} />
  <span>${cand.label}</span>
</label>`;
      })}</div>
    </fieldset>
  </div>
  <label class="dag-field"><span>Reason</span><input type="text" class="dag-input" data-dag-field="addReason" placeholder="Why this ticket needs this step" value="${ui.drafts.addReason}" /></label>
  ${errorBanner(ui.error)}${noticeBanner(ui.notice)}
  <div class="dag-form-actions">
    <button type="button" class="btn sm ghost" data-dag-cancel>Cancel</button>
    <button type="submit" class="btn sm" data-dag-add-submit${disabled ? html` disabled` : null}>${ui.busy ? "Adding…" : "Add step"}</button>
  </div>
</form>`;
}

/** Pure escaped HTML for the interactive Dev Loop DAG; "" when there is no loop or no steps. */
export function loopDagHtml(model: LoopDagModel | null, ui: LoopDagUi, nowMs: number, idPrefix = "dag"): string {
  if (!model?.loop || !Array.isArray(model.loop.nodes) || model.loop.nodes.length === 0) return "";
  const loop = normalizeLoop(model.loop);
  const picked = ui.selected ? loop.nodes.find((n) => n.id === ui.selected) ?? null : null;
  return html`<section class="dag-card" data-loop-dag data-ticket="${model.ticketSlug}" data-revision="${loop.revision}" aria-label="Dev loop">
  ${dagHeader(loop, model, ui, nowMs)}
  ${loop.warnings.length > 0 && html`<ul class="loop-warnings dag-warnings" data-role="dag-warning-list">${loop.warnings.map((w) => html`<li>⚠ ${plainWarning(w)}</li>`)}</ul>`}
  ${dagGraphHtml(loop, ui, nowMs, idPrefix)}
  ${ui.editor === "add" ? addComposerHtml(loop, model, ui) : picked && inspectorHtml(picked, loop, model, ui, nowMs)}
</section>`.text;
}

// ── Mounting ────────────────────────────────────────────────────────────────

export interface LoopDagDeps {
  /** Send a skip / require / amend action to the hub; returns the updated loop on success. */
  act(ticketSlug: string, action: LoopStripAction): Promise<{ ok: boolean; loop?: LoopSnapshot; error?: string }>;
  toast(text: string): void;
  /** Jump to a linked task in Ticket Detail and flash it. */
  openTask(taskId: string): void;
  now?: () => number;
}

export interface LoopDag {
  update(model: LoopDagModel | null): void;
  /** Snapshot canvas scroll position and focused DAG control right before a parent detaches `root`. */
  beforeDetach(): void;
  /** Restore canvas scroll position and focused DAG control after a parent re-attaches `root`. */
  afterAttach(opts?: { restoreFocus?: boolean }): void;
  /** Pause or resume the 30s elapsed-time clock when the enclosing view is hidden or shown again. */
  setVisible(visible: boolean): void;
  destroy(): void;
}

const FOCUS_CONTROLS = [
  "data-dag-step",
  "data-dag-add-toggle",
  "data-dag-action",
  "data-dag-dep",
  "data-dag-add-after",
  "data-dag-add-before",
  "data-dag-field",
  "data-dag-confirm",
  "data-dag-add-submit",
  "data-dag-cancel",
  "data-dag-close-inspector",
  "data-dag-open-task",
] as const;

const attrEsc = (v: string): string => v.replace(/["\\]/g, "\\$&");

function activeTagName(el: Element | null): string {
  if (!el) return "";
  const anyEl = el as unknown as { tagName?: string; tag?: string };
  return (anyEl.tagName ?? anyEl.tag ?? "").toLowerCase();
}

export function mountLoopDag(root: HTMLElement, deps: LoopDagDeps): LoopDag {
  const now = deps.now ?? Date.now;
  const idPrefix = `dag-${++nextDagId}`;
  let model: LoopDagModel | null = null;
  let ui: LoopDagUi = freshDagUi();
  let shown = "";
  let deferred = false;
  let pointerDownInside = false;
  let visible = true;
  let actionSeq = 0;
  let awaitingRefreshAfterError = false;
  /** The canvas's scrollLeft as last seen laid out: a canvas hidden (another tab) or detached reads 0, so its own value is no record. */
  let seenScrollLeft = 0;
  /** A scrollLeft to put back once the canvas is laid out again: a redraw while hidden or detached builds a new canvas at 0. */
  let heldScrollLeft: number | null = null;
  /** The step under way in the graph drawn now, and the last one brought into view (keyed by ticket and step). */
  let drawnActive: { key: string; step: string } | null = null;
  let revealedActive: string | null = null;
  let clock: ReturnType<typeof setInterval> | null = null;
  const focusKeeper = createFocusKeeper(FOCUS_CONTROLS);

  const isVisible = (): boolean => visible && !root.hidden && !root.closest?.("[hidden]");

  const isEditing = (): boolean => {
    if (pointerDownInside) return true;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active || !root.contains(active as Node)) return false;
    const tag = activeTagName(active);
    if (tag === "textarea" || tag === "select") return true;
    if (tag === "input") {
      const type = (active.getAttribute("type") ?? "text").toLowerCase();
      return type !== "checkbox" && type !== "radio" && type !== "button" && type !== "submit";
    }
    return false;
  };

  function draw(force = false, preserveInteraction = true): void {
    if (!force && isEditing()) {
      deferred = true;
      return;
    }
    deferred = false;
    const active = model?.loop?.activeStepId;
    drawnActive = model && active ? { key: `${model.ticketSlug}\u0000${active}`, step: active } : null;
    const markup = loopDagHtml(model, ui, now(), idPrefix);
    root.hidden = markup === "";
    if (markup !== shown) {
      if (preserveInteraction) focusKeeper.note(root);
      const prevWrap = preserveInteraction ? canvas() : null;
      const scrollLeft = prevWrap ? canvasScrollLeft(prevWrap) : 0;
      shown = markup;
      root.innerHTML = markup;
      const nextWrap = canvas();
      if (nextWrap) placeCanvas(nextWrap, scrollLeft);
      if (preserveInteraction) focusKeeper.restore(root, ui.busy);
    }
    settleCanvas();
  }

  const canvas = (): HTMLElement | null => root.querySelector<HTMLElement>("[data-dag-canvas-wrap]");

  /** Where the canvas is scrolled: as held for its return, else as it reads laid out, else as last seen. */
  function canvasScrollLeft(wrap: HTMLElement): number {
    if (heldScrollLeft !== null) return heldScrollLeft;
    if (isVisible()) seenScrollLeft = wrap.scrollLeft;
    return seenScrollLeft;
  }

  /** Scroll a canvas now if it is shown, else hold the position until it is. */
  function placeCanvas(wrap: HTMLElement, scrollLeft: number): void {
    if (!isVisible()) {
      heldScrollLeft = scrollLeft;
      return;
    }
    if (wrap.scrollLeft !== scrollLeft) wrap.scrollLeft = scrollLeft;
    seenScrollLeft = scrollLeft;
    heldScrollLeft = null;
  }

  /**
   * After a draw that happened, or the canvas shown or attached again: put
   * back the scroll held meanwhile, then reveal the step under way if it
   * changed.
   */
  function settleCanvas(): void {
    const wrap = canvas();
    if (!wrap || !isVisible()) return;
    if (heldScrollLeft !== null) placeCanvas(wrap, heldScrollLeft);
    revealActiveStep(wrap);
  }

  /**
   * Bring the step under way into a graph wider than its canvas (the narrow
   * Side Panel), centred, whenever the step under way changes (forward, or
   * back to one shown before) and when a ticket's graph is first shown. It
   * waits for a draw that happened, the canvas laid out, and his hands off
   * it (not typing in it, not pressing in it), so it measures the graph he
   * will see and never moves the canvas under him; until then it stays due.
   * A graph that fits is left alone.
   */
  function revealActiveStep(wrap: HTMLElement): void {
    if (drawnActive === null || drawnActive.key === revealedActive || deferred || isEditing() || !(wrap.clientWidth > 0)) return;
    const step = root.querySelector<HTMLElement>(`[data-dag-step="${attrEsc(drawnActive.step)}"]`);
    if (!step) return;
    revealedActive = drawnActive.key;
    const view = wrap.getBoundingClientRect();
    const box = step.getBoundingClientRect();
    if (box.left >= view.left && box.right <= view.right) return;
    placeCanvas(wrap, wrap.scrollLeft + box.left - view.left - (view.width - box.width) / 2);
  }

  function stopClock(): void {
    if (clock !== null) clearInterval(clock);
    clock = null;
  }

  function syncClock(): void {
    const ticking = Boolean(model?.loop?.activeStepId) && isVisible();
    if (ticking && clock === null) {
      clock = setInterval(() => {
        if (!root.isConnected || !model?.loop?.activeStepId || !isVisible()) return stopClock();
        draw();
      }, LOOP_CLOCK_MS);
    } else if (!ticking) {
      stopClock();
    }
  }

  function currentLoop(): LoopSnapshot | null {
    return model?.loop && Array.isArray(model.loop.nodes) && model.loop.nodes.length > 0 ? normalizeLoop(model.loop) : null;
  }

  function openAddComposer(): void {
    const loop = currentLoop();
    if (!loop) return;
    awaitingRefreshAfterError = false;
    if (ui.editor === "add") {
      ui = { ...ui, editor: null, baseRevision: null, error: null, notice: null };
      focusKeeper.aim("[data-dag-add-toggle]");
      draw(true);
      return;
    }
    ui = {
      ...ui,
      editor: "add",
      baseRevision: loop.revision,
      error: null,
      notice: null,
      drafts: {
        ...ui.drafts,
        addLabel: "",
        addId: "",
        addKind: "work",
        addEvidence: "",
        addAfter: defaultAddAfter(loop, ui.selected),
        addBefore: [],
        addReason: "",
      },
    };
    focusKeeper.aim('[data-dag-field="addLabel"]');
    draw(true);
  }

  function openStepEditor(kind: Exclude<DagEditor, null | "add">): void {
    const loop = currentLoop();
    const node = loop?.nodes.find((n) => n.id === ui.selected);
    if (!loop || !node) return;
    awaitingRefreshAfterError = false;
    if (ui.editor === kind) {
      ui = { ...ui, editor: null, baseRevision: null, error: null, notice: null };
      focusKeeper.aim(`[data-dag-action="${kind}"]`);
      draw(true);
      return;
    }
    const drafts = { ...ui.drafts };
    if (kind === "skip") {
      if (!canSkipNode(node)) return;
      drafts.skipReason = "";
      focusKeeper.aim('[data-dag-field="skipReason"]');
    } else if (kind === "rename") {
      drafts.renameLabel = node.label;
      drafts.renameReason = "";
      focusKeeper.aim('[data-dag-field="renameLabel"]');
    } else if (kind === "deps") {
      drafts.depsAfter = [...node.after];
      drafts.depsReason = "";
      focusKeeper.aim('[data-dag-field="depsReason"]');
    } else if (kind === "remove") {
      if (!canRemoveStep(loop, node.id).allowed) return;
      drafts.removeReason = "";
      focusKeeper.aim('[data-dag-field="removeReason"]');
    }
    ui = { ...ui, editor: kind, baseRevision: kind === "skip" ? null : loop.revision, error: null, notice: null, drafts };
    draw(true);
  }

  async function runAction(action: LoopStripAction, onSuccess?: () => void): Promise<void> {
    if (!model || !model.connected || ui.busy) return;
    const ticketSlug = model.ticketSlug;
    const seq = ++actionSeq;
    awaitingRefreshAfterError = false;
    ui = { ...ui, busy: true, error: null, notice: null };
    draw(true);
    const res = await deps.act(ticketSlug, action);
    // Switched tickets (including A -> B -> A) or superseded while in flight: ignore the stale answer.
    if (seq !== actionSeq || model?.ticketSlug !== ticketSlug) return;
    if (res.ok) {
      if (res.loop && (!model.loop || (res.loop.revision ?? 1) >= (model.loop.revision ?? 1))) {
        model = { ...model, loop: res.loop };
      }
      ui = { ...ui, busy: false, error: null, notice: null, editor: null, baseRevision: null };
      onSuccess?.();
    } else {
      const message = res.error ?? "The hub didn't take that change to the loop.";
      const curRev = model.loop ? (model.loop.revision ?? 1) : null;
      if (ui.editor !== null && ui.baseRevision !== null && curRev !== null && curRev !== ui.baseRevision) {
        // A newer revision already arrived while editing/in flight: redraw the updated graph, keep drafts + focus, and advance baseRevision.
        ui = {
          ...ui,
          busy: false,
          error: message,
          baseRevision: curRev,
          notice: `Updated to rev ${curRev}. Review the graph and retry your change.`,
        };
        awaitingRefreshAfterError = false;
      } else {
        ui = { ...ui, busy: false, error: message, notice: null };
        awaitingRefreshAfterError = ui.editor !== null && ui.baseRevision !== null;
      }
      deps.toast(message);
    }
    draw(true);
    syncClock();
  }

  function submitAdd(form: HTMLFormElement): void {
    const loop = currentLoop();
    if (!model || !loop || form.dataset.dagTicket !== model.ticketSlug) return;
    const labelCheck = readStepLabel(ui.drafts.addLabel);
    if (!labelCheck.ok) {
      ui = { ...ui, error: labelCheck.error };
      focusKeeper.aim('[data-dag-field="addLabel"]');
      return draw(true);
    }
    const existingIds = new Set(loop.nodes.map((n) => n.id));
    const rawId = ui.drafts.addId.trim();
    const stepId = rawId ? rawId : slugifyStepId(labelCheck.value, existingIds);
    const idCheck = readStepId(stepId);
    if (!idCheck.ok) {
      ui = { ...ui, error: idCheck.error };
      focusKeeper.aim('[data-dag-field="addId"]');
      return draw(true);
    }
    if (existingIds.has(idCheck.value)) {
      ui = { ...ui, error: `Step \`${idCheck.value}\` already exists.` };
      focusKeeper.aim('[data-dag-field="addId"]');
      return draw(true);
    }
    const reason = ui.drafts.addReason.trim();
    if (!reason) {
      ui = { ...ui, error: "Say why this step is being added." };
      focusKeeper.aim('[data-dag-field="addReason"]');
      return draw(true);
    }
    const after = ui.drafts.addAfter.filter((id) => existingIds.has(id));
    const blockedBefore = blockedBeforeIds(loop.nodes, after);
    const before = ui.drafts.addBefore.filter((id) => existingIds.has(id) && !blockedBefore.has(id));
    const evidenceKind = ui.drafts.addEvidence || undefined;
    const op: LoopAmendOp = {
      op: "add_step",
      step: {
        id: idCheck.value,
        label: labelCheck.value,
        kind: ui.drafts.addKind,
        after,
        ...(evidenceKind ? { evidenceKind } : {}),
      },
      ...(before.length > 0 ? { before } : {}),
    };
    void runAction({ action: "amend", ops: [op], reason, expectedRevision: ui.baseRevision ?? loop.revision }, () => {
      ui = { ...ui, selected: null };
    });
  }

  function submitStepForm(form: HTMLFormElement): void {
    const loop = currentLoop();
    const stepId = form.dataset.dagStepForm;
    const kind = form.dataset.dagForm;
    if (!model || !loop || form.dataset.dagTicket !== model.ticketSlug || !stepId) return;
    const node = loop.nodes.find((n) => n.id === stepId);
    if (!node) {
      draw(true);
      return;
    }

    if (kind === "skip") {
      if (!canSkipNode(node)) {
        ui = { ...ui, editor: null, baseRevision: null, error: null, notice: null };
        return draw(true);
      }
      const reason = ui.drafts.skipReason.trim();
      if (!reason) {
        ui = { ...ui, error: "Say why this step is being skipped." };
        focusKeeper.aim('[data-dag-field="skipReason"]');
        return draw(true);
      }
      void runAction({ action: "skip", stepId, reason });
      return;
    }

    if (kind === "rename") {
      const labelCheck = readStepLabel(ui.drafts.renameLabel);
      if (!labelCheck.ok) {
        ui = { ...ui, error: labelCheck.error };
        focusKeeper.aim('[data-dag-field="renameLabel"]');
        return draw(true);
      }
      const reason = ui.drafts.renameReason.trim();
      if (!reason) {
        ui = { ...ui, error: "Say why this step is being renamed." };
        focusKeeper.aim('[data-dag-field="renameReason"]');
        return draw(true);
      }
      void runAction({
        action: "amend",
        ops: [{ op: "rename_step", id: stepId, label: labelCheck.value }],
        reason,
        expectedRevision: ui.baseRevision ?? loop.revision,
      });
      return;
    }

    if (kind === "deps") {
      const reason = ui.drafts.depsReason.trim();
      if (!reason) {
        ui = { ...ui, error: "Say why these dependencies are changing." };
        focusKeeper.aim('[data-dag-field="depsReason"]');
        return draw(true);
      }
      const existingIds = new Set(loop.nodes.map((n) => n.id));
      const blocked = descendantsOf(loop.nodes, stepId);
      const after = ui.drafts.depsAfter.filter((id) => id !== stepId && existingIds.has(id) && !blocked.has(id));
      void runAction({
        action: "amend",
        ops: [{ op: "set_deps", id: stepId, after }],
        reason,
        expectedRevision: ui.baseRevision ?? loop.revision,
      });
      return;
    }

    if (kind === "remove") {
      const check = canRemoveStep(loop, stepId);
      if (!check.allowed) {
        ui = { ...ui, error: check.reason ?? "This step cannot be removed." };
        return draw(true);
      }
      const reason = ui.drafts.removeReason.trim();
      if (!reason) {
        ui = { ...ui, error: "Say why this step is being removed." };
        focusKeeper.aim('[data-dag-field="removeReason"]');
        return draw(true);
      }
      void runAction(
        {
          action: "amend",
          ops: [{ op: "remove_step", id: stepId }],
          reason,
          expectedRevision: ui.baseRevision ?? loop.revision,
        },
        () => {
          ui = { ...ui, selected: null };
        },
      );
    }
  }

  function updateAddPreview(): void {
    const loop = currentLoop();
    if (!loop) return;
    const autoSlug = slugifyStepId(ui.drafts.addLabel, loop.nodes.map((n) => n.id));
    const preview = root.querySelector<HTMLElement>("[data-dag-add-id-preview]");
    if (preview) preview.textContent = ui.drafts.addId.trim() || autoSlug;
    const idInput = root.querySelector<HTMLInputElement>('[data-dag-field="addId"]');
    if (idInput) idInput.setAttribute("placeholder", autoSlug);
  }

  const onClick = (e: Event) => {
    const el =
      e.target instanceof Element
        ? e.target.closest<HTMLElement>(
            "[data-dag-add-toggle],[data-dag-step],[data-dag-action],[data-dag-cancel],[data-dag-close-inspector],[data-dag-open-task]",
          )
        : null;
    if (!el || !root.contains(el) || (el as HTMLButtonElement).disabled) return;
    const d = el.dataset;
    if (el.hasAttribute("data-dag-add-toggle")) return openAddComposer();
    if (d.dagStep) {
      const nextSelected = ui.selected === d.dagStep && ui.editor !== "add" ? null : d.dagStep;
      awaitingRefreshAfterError = false;
      ui = { ...ui, selected: nextSelected, editor: null, baseRevision: null, error: null, notice: null };
      focusKeeper.aim(`[data-dag-step="${attrEsc(d.dagStep)}"]`);
      return draw(true);
    }
    if (d.dagAction) {
      if (d.dagAction === "restore" && ui.selected) {
        void runAction({ action: "require", stepId: ui.selected });
        return;
      }
      if (d.dagAction === "skip" || d.dagAction === "rename" || d.dagAction === "deps" || d.dagAction === "remove") {
        return openStepEditor(d.dagAction);
      }
    }
    if (el.hasAttribute("data-dag-cancel")) {
      const wasAdd = ui.editor === "add";
      awaitingRefreshAfterError = false;
      ui = { ...ui, editor: null, baseRevision: null, error: null, notice: null };
      focusKeeper.aim(wasAdd ? "[data-dag-add-toggle]" : ui.selected ? `[data-dag-step="${attrEsc(ui.selected)}"]` : null);
      return draw(true);
    }
    if (el.hasAttribute("data-dag-close-inspector")) {
      const prev = ui.selected;
      awaitingRefreshAfterError = false;
      ui = { ...ui, selected: null, editor: null, baseRevision: null, error: null, notice: null };
      focusKeeper.aim(prev ? `[data-dag-step="${attrEsc(prev)}"]` : null);
      return draw(true);
    }
    if (d.dagOpenTask) {
      deps.openTask(d.dagOpenTask);
    }
  };

  const onInput = (e: Event) => {
    const el = e.target instanceof Element ? (e.target as HTMLInputElement) : null;
    const field = el?.dataset.dagField;
    if (!el || !field) return;
    const val = el.value;
    switch (field) {
      case "skipReason":
        ui = { ...ui, drafts: { ...ui.drafts, skipReason: val } };
        break;
      case "renameLabel":
        ui = { ...ui, drafts: { ...ui.drafts, renameLabel: val } };
        break;
      case "renameReason":
        ui = { ...ui, drafts: { ...ui.drafts, renameReason: val } };
        break;
      case "depsReason":
        ui = { ...ui, drafts: { ...ui.drafts, depsReason: val } };
        break;
      case "removeReason":
        ui = { ...ui, drafts: { ...ui.drafts, removeReason: val } };
        break;
      case "addLabel":
        ui = { ...ui, drafts: { ...ui.drafts, addLabel: val } };
        updateAddPreview();
        break;
      case "addId":
        ui = { ...ui, drafts: { ...ui.drafts, addId: val } };
        updateAddPreview();
        break;
      case "addReason":
        ui = { ...ui, drafts: { ...ui.drafts, addReason: val } };
        break;
    }
  };

  const onChange = (e: Event) => {
    const el = e.target instanceof Element ? (e.target as HTMLInputElement) : null;
    if (!el) return;
    const d = el.dataset;
    if (d.dagField === "addKind") {
      const k = el.value === "handoff" ? "handoff" : "work";
      ui = { ...ui, drafts: { ...ui.drafts, addKind: k } };
      return;
    }
    if (d.dagField === "addEvidence") {
      const ev = (LOOP_EVIDENCE_KINDS as readonly string[]).includes(el.value) ? (el.value as LoopEvidenceKind) : "";
      ui = { ...ui, drafts: { ...ui.drafts, addEvidence: ev } };
      return;
    }
    if (d.dagDep) {
      const id = d.dagDep;
      const next = el.checked ? [...new Set([...ui.drafts.depsAfter, id])] : ui.drafts.depsAfter.filter((x) => x !== id);
      ui = { ...ui, drafts: { ...ui.drafts, depsAfter: next } };
      return;
    }
    if (d.dagAddAfter) {
      const id = d.dagAddAfter;
      const nextAfter = el.checked ? [...new Set([...ui.drafts.addAfter, id])] : ui.drafts.addAfter.filter((x) => x !== id);
      const loop = currentLoop();
      const blocked = loop ? blockedBeforeIds(loop.nodes, nextAfter) : new Set<string>(nextAfter);
      const nextBefore = ui.drafts.addBefore.filter((x) => !blocked.has(x));
      ui = { ...ui, drafts: { ...ui.drafts, addAfter: nextAfter, addBefore: nextBefore } };
      focusKeeper.aim(`[data-dag-add-after="${attrEsc(id)}"]`);
      draw(true);
      return;
    }
    if (d.dagAddBefore) {
      const id = d.dagAddBefore;
      const nextBefore = el.checked ? [...new Set([...ui.drafts.addBefore, id])] : ui.drafts.addBefore.filter((x) => x !== id);
      const loop = currentLoop();
      const blocked = loop ? blockedAfterIds(loop.nodes, nextBefore) : new Set<string>(nextBefore);
      const nextAfter = ui.drafts.addAfter.filter((x) => !blocked.has(x));
      ui = { ...ui, drafts: { ...ui.drafts, addAfter: nextAfter, addBefore: nextBefore } };
      focusKeeper.aim(`[data-dag-add-before="${attrEsc(id)}"]`);
      draw(true);
    }
  };

  const onSubmit = (e: Event) => {
    const form = e.target instanceof Element ? e.target.closest<HTMLFormElement>("form[data-dag-add-form], form[data-dag-form]") : null;
    if (!form) return;
    e.preventDefault();
    if (form.hasAttribute("data-dag-add-form")) submitAdd(form);
    else submitStepForm(form);
  };

  const onKeyDown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key !== "Escape" || !ui.editor) return;
    ke.preventDefault();
    ke.stopPropagation();
    const wasAdd = ui.editor === "add";
    awaitingRefreshAfterError = false;
    ui = { ...ui, editor: null, baseRevision: null, error: null, notice: null };
    focusKeeper.aim(wasAdd ? "[data-dag-add-toggle]" : ui.selected ? `[data-dag-step="${attrEsc(ui.selected)}"]` : null);
    draw(true);
  };

  const onPointerDown = () => {
    pointerDownInside = true;
  };

  const onPointerRelease = () => {
    if (!pointerDownInside) return;
    pointerDownInside = false;
    setTimeout(catchUp, 0);
  };

  const onFocusOut = (e: Event) => {
    const nextTarget = (e as FocusEvent).relatedTarget;
    if (nextTarget && root.contains(nextTarget as Node)) return;
    queueMicrotask(catchUp);
  };

  /** His hands are off the graph: draw what waited for him, or else reveal a step under way that changed meanwhile. */
  const catchUp = (): void => {
    if (isEditing()) return;
    if (deferred) draw();
    else settleCanvas();
  };

  /** What he scrolls to by hand is where the canvas goes back to after a redraw or a return. */
  const onScroll = (e: Event) => {
    const wrap = e.target as HTMLElement | null;
    if (wrap?.hasAttribute?.("data-dag-canvas-wrap") && heldScrollLeft === null && isVisible()) seenScrollLeft = wrap.scrollLeft;
  };

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  root.addEventListener("change", onChange);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("keydown", onKeyDown);
  root.addEventListener("pointerdown", onPointerDown);
  root.addEventListener("focusout", onFocusOut);
  root.addEventListener("scroll", onScroll, true);
  if (typeof window !== "undefined") {
    window.addEventListener("pointerup", onPointerRelease);
    window.addEventListener("pointercancel", onPointerRelease);
  }

  return {
    update(next) {
      const switched = (next?.ticketSlug ?? null) !== (model?.ticketSlug ?? null);
      let forceRedraw = switched;
      model = next;
      if (switched) {
        actionSeq++;
        ui = freshDagUi();
        awaitingRefreshAfterError = false;
        seenScrollLeft = 0;
        heldScrollLeft = null;
        revealedActive = null;
        focusKeeper.aim(null);
      } else if (next?.loop && Array.isArray(next.loop.nodes)) {
        const norm = normalizeLoop(next.loop);
        const ids = new Set(norm.nodes.map((n) => n.id));
        let nextUi = ui;
        if (nextUi.selected && !ids.has(nextUi.selected)) {
          const keepingAdd = nextUi.editor === "add";
          if (!keepingAdd) awaitingRefreshAfterError = false;
          nextUi = {
            ...nextUi,
            selected: null,
            editor: keepingAdd ? "add" : null,
            baseRevision: keepingAdd ? nextUi.baseRevision : null,
            error: keepingAdd ? nextUi.error : null,
            notice: keepingAdd ? nextUi.notice : null,
          };
        }
        if (nextUi.editor === "skip") {
          const picked = nextUi.selected ? norm.nodes.find((n) => n.id === nextUi.selected) ?? null : null;
          if (!picked || !canSkipNode(picked)) {
            nextUi = { ...nextUi, editor: null, baseRevision: null, error: null, notice: null };
            if (picked) focusKeeper.aim(`[data-dag-step="${attrEsc(picked.id)}"]`);
            forceRedraw = true;
          }
        }
        const selectedDesc = nextUi.selected ? descendantsOf(norm.nodes, nextUi.selected) : null;
        const depsAfter = nextUi.drafts.depsAfter.filter((id) => ids.has(id) && id !== nextUi.selected && !selectedDesc?.has(id));
        const addAfter = nextUi.drafts.addAfter.filter((id) => ids.has(id));
        const blockedBefore = blockedBeforeIds(norm.nodes, addAfter);
        const addBefore = nextUi.drafts.addBefore.filter((id) => ids.has(id) && !blockedBefore.has(id));
        if (
          depsAfter.length !== nextUi.drafts.depsAfter.length ||
          addAfter.length !== nextUi.drafts.addAfter.length ||
          addBefore.length !== nextUi.drafts.addBefore.length
        ) {
          nextUi = { ...nextUi, drafts: { ...nextUi.drafts, depsAfter, addAfter, addBefore } };
          forceRedraw = true;
        }
        if (awaitingRefreshAfterError && nextUi.editor !== null && nextUi.baseRevision !== null && norm.revision !== nextUi.baseRevision) {
          nextUi = {
            ...nextUi,
            baseRevision: norm.revision,
            notice: `Updated to rev ${norm.revision}. Review the graph and retry your change.`,
          };
          awaitingRefreshAfterError = false;
          forceRedraw = true;
        }
        ui = nextUi;
      }
      draw(forceRedraw, !switched);
      syncClock();
    },
    beforeDetach() {
      focusKeeper.note(root);
      const wrap = canvas();
      if (wrap) heldScrollLeft = canvasScrollLeft(wrap);
    },
    afterAttach(opts) {
      settleCanvas();
      if (opts?.restoreFocus === false) focusKeeper.aim(null);
      else focusKeeper.restore(root, ui.busy);
      syncClock();
    },
    setVisible(nextVisible) {
      if (visible === nextVisible) return;
      visible = nextVisible;
      // Shown again: the canvas goes back to where he last saw it, whatever hiding did to it.
      if (visible) {
        heldScrollLeft ??= seenScrollLeft;
        draw();
      }
      syncClock();
    },
    destroy() {
      stopClock();
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("change", onChange);
      root.removeEventListener("submit", onSubmit);
      root.removeEventListener("keydown", onKeyDown);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("scroll", onScroll, true);
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerup", onPointerRelease);
        window.removeEventListener("pointercancel", onPointerRelease);
      }
    },
  };
}
