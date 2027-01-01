/**
 * A ticket's dev loop as a strip pinned at the top of the Tasks tab: one
 * line saying which step the work is on, how far along it is, how long the
 * step has run and whether anything needs a look; opened, the whole loop as
 * a rail of stages for a narrow panel (steps that run side by side share a
 * stage), and the step picked inspected below it: where it came from, its
 * evidence, its linked tasks (each opens where the Tasks tab shows it), and
 * his override, Skip with a reason or Restore.
 *
 * Markup is built as escaped strings (pure, testable without a DOM), as
 * sea-view.ts does; the mount wires one set of delegated listeners and
 * holds what is his alone: open or not, the step picked, the reason being
 * typed. Overrides go to the hub (`loop.action`), which records them as his
 * in cuddy.db and types into no terminal.
 */
import type { ChromeTaskSummary, LoopAmendOp, LoopNodeSnapshot, LoopSnapshot } from "../../src/core/chrome-protocol";
import { cls, html, type Html } from "../../src/web/html";
import {
  formatEvidenceChip,
  isWebUrl,
  LOOP_CLOCK_MS,
  LOOP_STATE_LABEL,
  LOOP_STATE_MARK,
  loopLayers,
  loopStripSummary,
  plainWarning,
  taskCountLabel,
  warningsFor,
} from "./loop-view";

export { LOOP_CLOCK_MS, LOOP_STATE_LABEL };

/** What the strip draws: a ticket's loop and its tasks. */
export interface LoopStripModel {
  ticketSlug: string;
  /** Null when the hub sent none for the ticket (an older hub): the strip is hidden. */
  loop: LoopSnapshot | null;
  /** The ticket's tasks, for each step's linked ones. */
  tasks: readonly ChromeTaskSummary[];
}

/** What only the panel knows of the strip. */
export interface LoopStripUi {
  open: boolean;
  /** The step inspected below the rail. */
  selected: string | null;
  /** The step whose Skip is asking for a reason, with what is typed so far. */
  skipping: { id: string; reason: string } | null;
  /** An override is on its way to the hub. */
  busy: boolean;
}

/** His override or amendment of a ticket's loop, as the panel asks the hub for it. */
export type LoopStripAction =
  | { action: "skip"; stepId: string; reason: string }
  | { action: "require"; stepId: string }
  | { action: "amend"; ops: LoopAmendOp[]; reason: string; expectedRevision?: number };

const SOURCE_LABEL: Record<LoopNodeSnapshot["source"], string> = { default: "The default loop", agent: "Added by the agent", human: "Added by you" };

function head(loop: LoopSnapshot, ui: LoopStripUi, nowMs: number): Html {
  const s = loopStripSummary(loop, nowMs);
  return html`<button type="button" class="loop-head" aria-expanded="${String(ui.open)}" aria-controls="loop-rail" data-loop-toggle title="${ui.open ? "Hide the loop" : "Show the loop"}">
  <span class="${cls("loop-dot", s.current ? (s.active ? "active" : "pending") : "done")}" aria-hidden="true"></span>
  <span class="loop-current" data-role="loop-current">${s.current ? s.current.label : "Loop settled"}${s.current && !s.active && html`<span class="loop-next"> next</span>`}</span>
  <span class="loop-progress" data-role="loop-progress" title="${`${s.done} of ${s.applicable} steps done`}">${s.progress}</span>
  ${s.elapsed && html`<span class="loop-elapsed" data-role="loop-elapsed" title="On this step for">${s.elapsed}</span>`}
  <span class="loop-pills" aria-hidden="true">${loop.nodes.map((n) => html`<span class="${cls("loop-pill", n.state)}" title="${`${n.label}: ${LOOP_STATE_LABEL[n.state]}`}"></span>`)}</span>
  ${s.warnings > 0 && html`<span class="loop-warn" data-role="loop-warnings" title="${loop.warnings.map(plainWarning).join("\n")}">⚠ ${s.warnings}</span>`}
  <span class="loop-chevron" aria-hidden="true">▾</span>
</button>`;
}

function nodeCard(n: LoopNodeSnapshot, ui: LoopStripUi): Html {
  const evidence = n.evidence && formatEvidenceChip(n.evidence);
  const count = taskCountLabel(n.taskCounts);
  const picked = ui.selected === n.id;
  return html`<button type="button" class="${cls("loop-node", n.state, picked && "selected")}" data-loop-step="${n.id}" aria-pressed="${String(picked)}" title="${`${n.label}: ${LOOP_STATE_LABEL[n.state]}`}">
  <span class="${cls("loop-mark", n.state)}" aria-hidden="true">${LOOP_STATE_MARK[n.state]}</span>
  <span class="loop-node-label">${n.label}</span>
  <span class="loop-node-chips">${evidence && html`<span class="${cls("loop-chip", "evidence", evidence.tone)}" data-role="evidence" title="${n.evidence?.summary ?? ""}">${evidence.text}</span>`}${count && html`<span class="loop-chip" data-role="task-count">${count}</span>`}</span>
</button>`;
}

const row = (label: string, value: Html | string): Html => html`<dt>${label}</dt><dd>${value}</dd>`;

/** Skip with a reason, or Restore a skipped step: his override. */
function override(n: LoopNodeSnapshot, model: LoopStripModel, ui: LoopStripUi): Html | null {
  if (n.state === "skipped") {
    return html`<div class="loop-override"><button type="button" class="btn sm" data-loop-restore="${n.id}"${ui.busy ? html` disabled` : ""}>Restore</button></div>`;
  }
  if (n.state !== "pending" && n.state !== "active") return null;
  if (ui.skipping?.id !== n.id) {
    return html`<div class="loop-override"><button type="button" class="btn sm ghost" data-loop-skip="${n.id}"${ui.busy ? html` disabled` : ""}>Skip…</button></div>`;
  }
  // The form names its ticket: a submit after the panel moved to another workspace's is dropped, never sent to the wrong loop.
  return html`<form class="loop-skip" data-role="skip-form" data-loop-ticket="${model.ticketSlug}" data-loop-step-form="${n.id}">
  <input class="loop-skip-reason" data-role="skip-reason" aria-label="Why skip this step" placeholder="Why this work doesn't need it" value="${ui.skipping.reason}" />
  <div class="loop-skip-actions">
    <button type="button" class="btn sm ghost" data-loop-cancel>Cancel</button>
    <button type="submit" class="btn sm" data-loop-confirm${ui.busy ? html` disabled` : ""}>${ui.busy ? "Skipping…" : "Skip step"}</button>
  </div>
</form>`;
}

function inspector(n: LoopNodeSnapshot, model: LoopStripModel, ui: LoopStripUi): Html {
  const loop = model.loop!;
  const linked = model.tasks.filter((t) => t.loopStepId === n.id);
  const notes = warningsFor(loop, n.id);
  const evidence = n.evidence && formatEvidenceChip(n.evidence);
  const artifact = n.evidence?.artifact;
  return html`<div class="loop-inspect" data-role="loop-inspect" data-step="${n.id}">
  <div class="loop-inspect-head"><strong>${n.label}</strong><code>${n.id}</code><span class="${cls("loop-chip", "loop-state", n.state)}">${LOOP_STATE_LABEL[n.state]}</span></div>
  <dl class="loop-meta">${[
    row("Source", SOURCE_LABEL[n.source]),
    n.note && row("Note", n.note),
    n.skipReason && row("Skipped", `${n.skipReason}${n.skippedBy ? ` (by ${n.skippedBy === "human" ? "you" : "the agent"})` : ""}`),
    evidence &&
      n.evidence &&
      row(
        "Evidence",
        html`${[evidence.text, n.evidence.summary].filter(Boolean).join(" · ")}${artifact && (isWebUrl(artifact) ? html` · <a href="${artifact}" target="_blank" rel="noopener noreferrer">${artifact}</a>` : ` · ${artifact}`)}`,
      ),
  ]}</dl>
  ${notes.length > 0 && html`<ul class="loop-warnings">${notes.map((w) => html`<li>⚠ ${plainWarning(w)}</li>`)}</ul>`}
  <div class="loop-linked" data-role="linked-tasks">
    <h4>Linked tasks (${linked.length})</h4>
    ${
      linked.length > 0
        ? html`<ul>${linked.map(
            (t) =>
              html`<li><button type="button" class="loop-task" data-loop-task="${t.id}" title="Show this task"><span class="${cls("loop-task-state", t.blockedReason !== null && t.status !== "done" ? "blocked" : t.status)}" aria-hidden="true"></span><span class="loop-task-title">${t.title}</span></button></li>`,
          )}</ul>`
        : html`<p class="loop-muted">No tasks are linked to this step.</p>`
    }
  </div>
  ${override(n, model, ui)}
</div>`;
}

function rail(model: LoopStripModel, ui: LoopStripUi): Html {
  const loop = model.loop!;
  const picked = loop.nodes.find((n) => n.id === ui.selected) ?? null;
  return html`<div class="loop-rail" id="loop-rail" data-role="loop-rail">
  ${loop.warnings.length > 0 && html`<ul class="loop-warnings" data-role="loop-warning-list">${loop.warnings.map((w) => html`<li>⚠ ${plainWarning(w)}</li>`)}</ul>`}
  ${loopLayers(loop.nodes).map((layer, i) => html`<div class="${cls("loop-stage", layer.length > 1 && "lanes")}" data-role="loop-stage" data-stage="${String(i)}">${layer.map((n) => nodeCard(n, ui))}</div>`)}
  ${picked && inspector(picked, model, ui)}
</div>`;
}

/** The strip's markup for a ticket's loop; "" when there is none to draw. Pure. */
export function loopStripHtml(model: LoopStripModel | null, ui: LoopStripUi, nowMs: number): string {
  if (!model?.loop) return "";
  return html`${head(model.loop, ui, nowMs)}${ui.open && rail(model, ui)}`.text;
}

// ── Mounting ────────────────────────────────────────────────────────────────

export interface LoopStripDeps {
  /** Send his override to the hub; its answer, or why it failed. */
  act(ticketSlug: string, action: LoopStripAction): Promise<{ ok: boolean; error?: string }>;
  toast(text: string): void;
  /** Show a linked task where the Tasks tab shows it, and mark it. */
  openTask(taskId: string): void;
  /** Default Date.now. */
  now?: () => number;
}

export interface LoopStrip {
  /** Draw `model` (null hides the strip). A new ticket starts closed, with nothing picked or typed. */
  update(model: LoopStripModel | null): void;
  /** Stop its clock: the panel is going away. */
  destroy(): void;
}

const FRESH: LoopStripUi = { open: false, selected: null, skipping: null, busy: false };

export function mountLoopStrip(root: HTMLElement, deps: LoopStripDeps): LoopStrip {
  const now = deps.now ?? Date.now;
  let model: LoopStripModel | null = null;
  let ui: LoopStripUi = { ...FRESH };
  let shown = "";
  let deferred = false;
  let pointerDownInside = false;
  let clock: ReturnType<typeof setInterval> | null = null;

  /** Typing his reason or pressing a button inside the strip: a redraw now would take the control from under him. */
  const editing = () =>
    pointerDownInside || (document.activeElement instanceof HTMLInputElement && root.contains(document.activeElement));

  function draw(force = false): void {
    if (!force && editing()) {
      deferred = true;
      return;
    }
    deferred = false;
    const markup = loopStripHtml(model, ui, now());
    root.hidden = markup === "";
    if (markup === shown) return;
    shown = markup;
    root.innerHTML = markup;
    root.classList.toggle("open", ui.open);
    if (ui.skipping) {
      const input = root.querySelector<HTMLInputElement>("[data-role=skip-reason]");
      if (input && document.activeElement !== input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  }

  function stopClock(): void {
    if (clock !== null) clearInterval(clock);
    clock = null;
  }

  /** Tick while a step is under way and the strip is on the page; stop otherwise. */
  function syncClock(): void {
    const ticking = Boolean(model?.loop?.activeStepId);
    if (ticking && clock === null) {
      clock = setInterval(() => {
        if (!root.isConnected || !model?.loop?.activeStepId) return stopClock();
        draw();
      }, LOOP_CLOCK_MS);
    } else if (!ticking) stopClock();
  }

  async function act(action: LoopStripAction): Promise<void> {
    if (!model || ui.busy) return;
    const ticketSlug = model.ticketSlug;
    ui = { ...ui, busy: true };
    draw(true);
    const res = await deps.act(ticketSlug, action);
    // He moved to another ticket meanwhile: that strip's state is fresh, and this answer is not its.
    if (model?.ticketSlug !== ticketSlug) return;
    ui = { ...ui, busy: false, ...(res.ok ? { skipping: null } : {}) };
    if (!res.ok) deps.toast(res.error ?? "The hub didn't take that change to the loop.");
    draw(true);
  }

  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-loop-toggle],[data-loop-step],[data-loop-skip],[data-loop-restore],[data-loop-cancel],[data-loop-task]") : null;
    if (!el || !root.contains(el) || (el as HTMLButtonElement).disabled) return;
    const d = el.dataset;
    if (el.hasAttribute("data-loop-toggle")) ui = { ...ui, open: !ui.open };
    else if (d.loopStep) ui = { ...ui, selected: ui.selected === d.loopStep ? null : d.loopStep, skipping: ui.skipping?.id === d.loopStep ? ui.skipping : null };
    else if (d.loopSkip) ui = { ...ui, skipping: { id: d.loopSkip, reason: "" } };
    else if (d.loopRestore) return void act({ action: "require", stepId: d.loopRestore });
    else if (el.hasAttribute("data-loop-cancel")) ui = { ...ui, skipping: null };
    else if (d.loopTask) return deps.openTask(d.loopTask);
    draw(true);
  });

  root.addEventListener("input", (e) => {
    const input = e.target instanceof HTMLInputElement && e.target.dataset.role === "skip-reason" ? e.target : null;
    if (input && ui.skipping) ui = { ...ui, skipping: { ...ui.skipping, reason: input.value } };
  });

  root.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !(e.target instanceof HTMLInputElement) || !ui.skipping) return;
    e.preventDefault();
    e.stopPropagation();
    ui = { ...ui, skipping: null };
    draw(true);
  });

  root.addEventListener("submit", (e) => {
    const form = e.target instanceof HTMLFormElement && e.target.dataset.role === "skip-form" ? e.target : null;
    if (!form) return;
    e.preventDefault();
    const stepId = form.dataset.loopStepForm;
    const reason = ui.skipping?.reason.trim() ?? "";
    // A form drawn for another ticket's loop never writes to this one's.
    if (!model || form.dataset.loopTicket !== model.ticketSlug || !stepId || ui.skipping?.id !== stepId) return;
    if (!reason) return form.querySelector<HTMLInputElement>("[data-role=skip-reason]")?.focus();
    void act({ action: "skip", stepId, reason });
  });

  const onPointerRelease = () => {
    if (!pointerDownInside) return;
    pointerDownInside = false;
    if (deferred) {
      setTimeout(() => {
        if (deferred && !editing()) draw();
      }, 0);
    }
  };

  root.addEventListener("pointerdown", () => {
    pointerDownInside = true;
  });
  if (typeof window !== "undefined") {
    window.addEventListener("pointerup", onPointerRelease);
    window.addEventListener("pointercancel", onPointerRelease);
  }

  // A push that landed while he typed is drawn once he leaves the strip — never
  // mid-click while focus moves to Skip or Cancel inside it.
  root.addEventListener("focusout", (e) => {
    const nextTarget = (e as FocusEvent).relatedTarget;
    if (nextTarget && root.contains(nextTarget as Node)) return;
    queueMicrotask(() => {
      if (deferred && !editing()) draw();
    });
  });

  return {
    update(next) {
      const switched = (next?.ticketSlug ?? null) !== (model?.ticketSlug ?? null);
      model = next;
      if (switched) ui = { ...FRESH };
      else if (ui.selected && !next?.loop?.nodes.some((n) => n.id === ui.selected)) ui = { ...ui, selected: null, skipping: null };
      syncClock();
      // A switch redraws even under his cursor, so a reason typed for the old ticket's loop can't be sent to the new one's.
      draw(switched);
    },
    destroy() {
      stopClock();
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerup", onPointerRelease);
        window.removeEventListener("pointercancel", onPointerRelease);
      }
    },
  };
}
