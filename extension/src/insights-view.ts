/**
 * The full tab's Insights (app.ts, `#/insights`) and the Ticket view's
 * Timeline (sea-nav.ts): what cuddy.db says about how the work went, drawn
 * as the hub counted it (core/insights.ts).
 *
 * - Insights: a range and project, what each source can see, the summary
 *   figures, the leads whose fixed thresholds the data crossed, time agents
 *   waited on him, tool friction and adoption, loop rework, and the
 *   tool-call recording he opts into, excludes projects from and clears.
 * - Timeline: one ticket's runs, stops for him, loop changes, task moves and
 *   triage on one axis, oldest first.
 *
 * Every figure is the hub's count; a section with nothing to count says
 * why (nothing happened, nothing recorded, recording off), never a
 * placeholder number. Built as escaped strings (pure, testable without a
 * DOM), as sea-view.ts is: nothing he or an agent typed becomes markup.
 */
import {
  INSIGHTS_RANGE_DAYS,
  type ChromeInsightsAttentionRow,
  type ChromeInsightsLead,
  type ChromeInsightsLoopStage,
  type ChromeInsightsSnapshot,
  type ChromeInsightsToolRow,
  type ChromeTicketTimelineItem,
  type ChromeTicketTimelineKind,
  type InsightsRangeDays,
} from "../../src/core/chrome-protocol";
import { formatDuration, formatStamp, formatWhen } from "../../src/core/when";
import { cls, html, type Html, type Value } from "../../src/web/html";
import { dotted } from "./sea-view";

// ── Words for figures ───────────────────────────────────────────────────────

/**
 * A duration as long as a tool call's or a day's: `0 ms`, `420 ms`, `1.5 s`,
 * `42 s`, then as cuddy writes longer ones (`3 min`, `1 h 12`, `2 d`).
 * Never rounded up into the next unit.
 */
export function formatDurationMs(ms: number): string {
  const v = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  if (v < 1000) return `${v} ms`;
  if (v < 10_000) return `${(Math.floor(v / 100) / 10).toFixed(1)} s`;
  if (v < 60_000) return `${Math.floor(v / 1000)} s`;
  return formatDuration(v);
}

/**
 * A rate from 0 to 1 as a whole percent that never claims more than it
 * is: `<1%` for a few, `>99%` short of all, and `—` with nothing to rate.
 */
export function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  if (rate > 0 && rate < 0.005) return "<1%";
  if (rate < 1 && rate >= 0.995) return ">99%";
  return `${Math.round(rate * 100)}%`;
}

const COUNT = new Intl.NumberFormat("en-US");

/** A count with its thousands marked: `1,204`. */
export const formatCount = (n: number): string => COUNT.format(n);

/** A count and what it counts: `1 stop`, `1,204 tool calls`. */
export const countOf = (n: number, word: string): string => `${formatCount(n)} ${word}${n === 1 ? "" : "s"}`;

/** `part` of `whole`, or null when there is no whole to be a part of. */
const share = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);

/** A range as the page says it: `Last 30 days`. */
export const rangeLabel = (days: InsightsRangeDays): string => `Last ${days} days`;

// ── Insights ────────────────────────────────────────────────────────────────

/** The snapshot as read: on its way, read, or why not. */
export type InsightsLoad = { state: "loading" } | { state: "error"; error: string } | { state: "ok"; insights: ChromeInsightsSnapshot };

/** His change on its way to the hub: telemetry settings (drawn as asked until it answers), or his confirmed Delete. */
export type InsightsSaving = { op: "config"; enabled?: boolean; excludedProjects?: readonly string[] } | { op: "clear" };

export interface InsightsViewModel {
  rangeDays: InsightsRangeDays;
  /** null: every project. */
  project: string | null;
  /** Every project he can filter by or exclude (insightsProjectsOf). */
  projects: readonly string[];
  load: InsightsLoad;
  /** A read of the same range and project is on its way: what is shown stays until it lands. */
  refreshing: boolean;
  saving: InsightsSaving | null;
  /** His first press on Delete collected metrics: the inline confirm shows. */
  confirmingClear: boolean;
  connected: boolean;
  now: number;
}

/**
 * Every project the page offers, by name: the ones the hub knows, every one
 * excluded (so a stale exclusion can always be unchecked), and the one
 * picked. Blank names are dropped. Pure.
 */
export function insightsProjectsOf(sources: { known: readonly string[]; excluded: readonly string[]; selected: string | null }): string[] {
  const names = [...sources.known, ...sources.excluded, ...(sources.selected === null ? [] : [sources.selected])].map((n) => n.trim()).filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/** His telemetry settings as drawn: the hub's, with any change on its way laid over them. */
function shownSettings(s: ChromeInsightsSnapshot, saving: InsightsSaving | null): { enabled: boolean; excludedProjects: readonly string[] } {
  const asked = saving?.op === "config" ? saving : null;
  return { enabled: asked?.enabled ?? s.telemetry.enabled, excludedProjects: asked?.excludedProjects ?? s.telemetry.excludedProjects };
}

/** Whether anything at all was counted in the range: else every section is empty for the same reason. */
export function hadActivity(s: ChromeInsightsSnapshot): boolean {
  const n = s.summary;
  return n.ticketsTouched + n.runsCount + n.blockedSpansCount + n.tasksCompleted + n.tasksReopened + n.annotationsTriaged + n.toolCallsCount > 0 || s.loopRework.stages.length > 0;
}

/** Where tool calls stand for the snapshot's project: recorded, off, or on but never for this (excluded) project. */
function toolCoverage(s: ChromeInsightsSnapshot): { state: "on" | "off" | "excluded"; word: string } {
  if (s.coverage.toolCallsEnabled) return { state: "on", word: "On" };
  if (!s.telemetry.enabled || s.project === null) return { state: "off", word: "Off" };
  return { state: "excluded", word: `Excluded for ${s.project}` };
}

const inScope = (s: ChromeInsightsSnapshot): string => `${rangeLabel(s.rangeDays).toLowerCase()}${s.project ? ` in ${s.project}` : ""}`;

const harnesses = (ids: readonly string[]): string => (ids.length > 0 ? ids.join(" · ") : "none");

/** Names as a sentence lists them: `claude`, `claude and agy`, `claude, codex and agy`; `none` for none. */
export function listWords(names: readonly string[]): string {
  if (names.length === 0) return "none";
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function header(m: InsightsViewModel, s: ChromeInsightsSnapshot | null): Html {
  const busy = m.load.state === "loading" || m.refreshing;
  return html`<header class="ins-head">
    <div class="app-page-h"><p class="sv-kicker">Insights</p><h1 id="app-insights-h">How the work went</h1>
      <p class="ins-scope">${dotted([rangeLabel(m.rangeDays), m.project ?? "All projects", m.connected && (busy ? html`<span aria-live="polite">Reading…</span>` : s && `counted ${formatWhen(s.generatedAt, m.now)}`)])}</p></div>
    <div class="ins-controls">
      <div class="ins-range" role="group" aria-label="Range">${INSIGHTS_RANGE_DAYS.map(
        (d) => html`<button type="button" class="ins-seg" data-ins-range="${d}" aria-pressed="${String(m.rangeDays === d)}" title="${rangeLabel(d)}">${d}d</button>`,
      )}</div>
      <label class="ins-pick"><span>Project</span><select data-ins-project>
        <option value=""${m.project === null ? html` selected` : null}>All projects</option>${m.projects.map(
          (p) => html`<option value="${p}"${m.project === p ? html` selected` : null}>${p}</option>`,
        )}
      </select></label>
      <button type="button" class="btn sm ghost" data-ins-refresh${!m.connected || busy ? html` disabled` : null}>Refresh</button>
    </div>
  </header>`;
}

function coverageBar(s: ChromeInsightsSnapshot): Html {
  const tools = toolCoverage(s);
  return html`<section class="ins-coverage" aria-label="What is counted">
    <span class="ins-cov-l">Counted from</span>
    <span class="ins-badge" data-cov="status"><b>Status:</b> ${harnesses(s.coverage.statusHarnesses)}</span>
    <span class="ins-badge" data-cov="transcripts"><b>Transcripts:</b> ${harnesses(s.coverage.transcriptHarnesses)}</span>
    <span class="${cls("ins-badge", tools.state === "on" && "is-on")}" data-cov="tools"><b>Tool calls:</b> ${tools.word}</span>
    <p class="ins-cov-note">A harness is only counted for the signals it reports: blocked time comes from ${listWords(s.coverage.statusHarnesses)}, whose terminals say when they stop for you, and transcripts from ${listWords(s.coverage.transcriptHarnesses)}. A harness is never ranked on what cuddy can't see.</p>
  </section>`;
}

const kpi = (key: string, label: string, value: string, unit: Value): Html =>
  html`<div class="ins-kpi" data-kpi="${key}"><span class="ins-kpi-l">${label}</span><b class="ins-kpi-n tnum">${value}</b><span class="ins-kpi-u">${unit}</span></div>`;

function kpiStrip(s: ChromeInsightsSnapshot): Html {
  const n = s.summary;
  const tools = toolCoverage(s);
  const toolUnit = dotted([`Refused ${formatPercent(n.toolRefusalRate)}`, tools.state === "off" ? "recording off" : tools.state === "excluded" && `not recorded for ${s.project}`]);
  return html`<section class="ins-kpis" aria-label="Summary">
    ${kpi("tickets", "Tickets touched", formatCount(n.ticketsTouched), "with work logged")}
    ${kpi("runs", "Runs", formatCount(n.runsCount), "agent runs started")}
    ${kpi("blocked", "Blocked time", n.blockedSpansCount === 0 ? "—" : formatDurationMs(n.totalBlockedMs), n.blockedSpansCount === 0 ? "no stops for you" : `${countOf(n.blockedSpansCount, "stop")} for you`)}
    ${kpi("tasks", "Tasks completed", formatCount(n.tasksCompleted), `${formatCount(n.tasksReopened)} reopened`)}
    ${kpi("triaged", "Annotations triaged", formatCount(n.annotationsTriaged), "attached, tasked or dismissed")}
    ${kpi("tools", "Tool calls", formatCount(n.toolCallsCount), toolUnit)}
  </section>`;
}

const SEVERITY_WORD: Readonly<Record<ChromeInsightsLead["severity"], string>> = { warn: "Warn", info: "Info" };

function leadsCard(s: ChromeInsightsSnapshot): Html {
  const warns = s.leads.filter((l) => l.severity === "warn").length;
  const body =
    s.leads.length > 0
      ? html`<ol class="ins-leads-list">${s.leads.map(
          (l) =>
            html`<li class="ins-lead" data-severity="${l.severity}" data-lead="${l.id}"><span class="ins-sev">${SEVERITY_WORD[l.severity]}</span><div class="ins-lead-b"><p class="ins-lead-t">${l.title}</p><p class="ins-lead-d">${l.detail}</p></div>${
              l.targetHint && html`<code class="ins-hint">${l.targetHint}</code>`
            }</li>`,
        )}</ol>`
      : html`<p class="ins-empty">${
          hadActivity(s)
            ? `No lead fired: nothing in the ${inScope(s)} crossed a lead's threshold, so nothing is flagged.`
            : `Nothing happened in the ${inScope(s)}: no runs, stops, task moves, triage or tool calls to read.`
        }</p>`;
  return html`<section class="app-card ins-card ins-leads" aria-labelledby="ins-leads-h">
    <div class="app-card-h"><h2 id="ins-leads-h">Leads</h2><span class="sv-tier-meta">${s.leads.length > 0 && dotted([warns > 0 && countOf(warns, "warning"), s.leads.length - warns > 0 && countOf(s.leads.length - warns, "note")])}</span></div>
    ${body}
    <p class="ins-fine">Each lead is a fixed rule whose threshold this range's data crossed. With little data there are none; a lead is never guessed.</p>
  </section>`;
}

function telemetryCard(m: InsightsViewModel, s: ChromeInsightsSnapshot): Html {
  const shown = shownSettings(s, m.saving);
  const locked = !m.connected || m.saving !== null;
  const off = locked ? html` disabled` : null;
  const total = s.telemetry.totalToolCalls;
  const calls = countOf(total, "tool call");
  const confirming = m.confirmingClear && total > 0;
  return html`<section class="app-card ins-card ins-telemetry" aria-labelledby="ins-tel-h">
    <div class="app-card-h"><h2 id="ins-tel-h">Tool-call recording</h2><span class="${cls("ins-onoff", shown.enabled && "is-on")}">${shown.enabled ? "On" : "Off"}</span></div>
    <label class="ins-switch"><input type="checkbox" role="switch" data-ins-enabled${shown.enabled ? html` checked` : null}${off}><span>Record tool calls</span></label>
    <p class="ins-fine">Off unless you turn it on, and local only: each command-line verb and agent tool call is written to cuddy.db on this machine as the tool's name, whether it was refused, its outcome code and field, and how long it took. Never a prompt, a ticket's title, a comment, or what a tool was given or answered.</p>
    <fieldset class="ins-excl"${off}><legend>Never record</legend>${
      m.projects.length > 0
        ? m.projects.map(
            (p) =>
              html`<label class="ins-check"><input type="checkbox" data-ins-exclude="${p}"${shown.excludedProjects.includes(p) ? html` checked` : null}><span>${p}</span></label>`,
          )
        : html`<p class="ins-fine">No projects registered yet.</p>`
    }</fieldset>
    <div class="ins-clear">${
      confirming
        ? html`<p class="ins-confirm" role="alert">Delete all ${calls} recorded on this machine? This can't be undone.</p><div class="ins-clear-row"><button type="button" class="btn sm ins-danger" data-ins-clear-confirm${off}>${
            m.saving?.op === "clear" ? "Deleting…" : `Delete ${calls}`
          }</button><button type="button" class="btn sm ghost" data-ins-clear-cancel${off}>Cancel</button></div>`
        : html`<div class="ins-clear-row"><button type="button" class="btn sm danger-ghost" data-ins-clear${locked || total === 0 ? html` disabled` : null}>Delete collected metrics (${formatCount(total)})</button><span class="ins-fine">${
            total === 0 ? "Nothing stored." : dotted([`${calls} stored`, s.telemetry.oldestCallAt !== null && `since ${formatStamp(s.telemetry.oldestCallAt)}`])
          }</span></div>`
    }</div>
  </section>`;
}

/** One breakdown's table: each row's stops, total and average, and its share of the stopped time as a bar. */
function attentionTable(label: string, rows: readonly (ChromeInsightsAttentionRow & { name: string })[]): Html {
  const whole = rows.reduce((sum, r) => sum + r.totalMs, 0);
  return html`<table class="ins-table">
    <thead><tr><th scope="col">${label}</th><th scope="col" class="num">Stops</th><th scope="col" class="num">Total</th><th scope="col" class="num">Average</th><th scope="col" class="ins-bar-col"><span class="sr">Share of the time</span></th></tr></thead>
    <tbody>${rows.map((r) => {
      const part = formatPercent(share(r.totalMs, whole));
      return html`<tr><th scope="row">${r.name}</th><td class="num tnum">${formatCount(r.count)}</td><td class="num tnum">${formatDurationMs(r.totalMs)}</td><td class="num tnum">${formatDurationMs(r.avgMs)}</td><td class="ins-bar-col" title="${part} of the time stopped"><span class="ins-bar" style="--share:${Math.round((share(r.totalMs, whole) ?? 0) * 100)}%"></span></td></tr>`;
    })}</tbody>
  </table>`;
}

function attentionCard(s: ChromeInsightsSnapshot): Html {
  const n = s.summary;
  return html`<section class="app-card ins-card ins-attention" aria-labelledby="ins-att-h">
    <div class="app-card-h"><h2 id="ins-att-h">Attention &amp; blocking</h2><span class="sv-tier-meta">${n.blockedSpansCount > 0 && dotted([countOf(n.blockedSpansCount, "stop"), `${formatDurationMs(n.totalBlockedMs)} in all`])}</span></div>
    ${
      n.blockedSpansCount === 0
        ? html`<p class="ins-empty">No agent stopped for you in the ${inScope(s)}. Only ${listWords(s.coverage.statusHarnesses)} say when they are blocked, so other harnesses' waits aren't seen.</p>`
        : html`<h3 class="ins-sub">By kind</h3>${attentionTable("Kind", s.attention.byKind.map((r) => ({ ...r, name: r.kind })))}<h3 class="ins-sub">By project</h3>${attentionTable(
            "Project",
            s.attention.byProject.map((r) => ({ ...r, name: r.project })),
          )}`
    }
  </section>`;
}

function adoptionMeter(key: string, label: string, part: number, whole: number): Html {
  const rate = share(part, whole);
  return html`<div class="ins-meter" data-adoption="${key}"><span class="ins-meter-l">${label}</span><span class="ins-meter-n tnum">${formatCount(part)} of ${formatCount(whole)}<span class="ins-meter-p"> · ${formatPercent(rate)}</span></span><span class="ins-meter-track" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="${whole}" aria-valuenow="${part}"><span class="ins-meter-fill" style="--share:${Math.round((rate ?? 0) * 100)}%"></span></span></div>`;
}

const toolRow = (t: ChromeInsightsToolRow): Html =>
  html`<tr${t.refusals > 0 ? html` class="has-refusals"` : null}><th scope="row"><code>${t.tool}</code></th><td><span class="ins-surface">${t.surface}</span></td><td class="num tnum">${formatCount(t.calls)}</td><td class="num tnum ins-refused">${formatCount(t.refusals)}<span class="ins-rate"> · ${formatPercent(share(t.refusals, t.calls))}</span></td><td>${
    t.topCode ? html`<code>${t.topCode}</code>${t.topField && html` on <code>${t.topField}</code>`}` : html`<span class="ins-none">—</span>`
  }</td><td class="num tnum">${formatDurationMs(t.avgDurationMs)}</td></tr>`;

function toolsCard(s: ChromeInsightsSnapshot): Html {
  const a = s.toolFriction.adoption;
  const rows = s.toolFriction.rows;
  const tools = toolCoverage(s);
  const why = {
    off: "Tool-call recording is off, so there are no tool calls to show. Turn it on under Tool-call recording to see which tools agents are refused.",
    excluded: `Tool calls aren't recorded for ${s.project}: it is excluded under Tool-call recording.`,
    on: `No tool calls were recorded in the ${inScope(s)}.`,
  }[tools.state];
  return html`<section class="app-card ins-card ins-tools" aria-labelledby="ins-tools-h">
    <div class="app-card-h"><h2 id="ins-tools-h">Tool friction &amp; adoption</h2><span class="sv-tier-meta">${rows.length > 0 && countOf(rows.length, "tool")}</span></div>
    <h3 class="ins-sub">Adoption</h3>
    ${
      a.totalRuns > 0
        ? html`<div class="ins-adoption">${adoptionMeter("tasks", "Runs that used tasks", a.runsWithTasks, a.totalRuns)}${adoptionMeter("loop", "Runs that moved the loop", a.runsWithLoop, a.totalRuns)}</div>`
        : html`<p class="ins-empty">No runs started in the ${inScope(s)}, so there is no adoption to measure.</p>`
    }
    <h3 class="ins-sub">Tool friction</h3>
    ${
      rows.length > 0
        ? html`${tools.state !== "on" && html`<p class="ins-fine">${tools.state === "off" ? "Recording is off now: these calls were recorded while it was on." : `${s.project} is excluded now: these calls were recorded before.`}</p>`}<div class="ins-table-wrap"><table class="ins-table ins-tools-table">
      <thead><tr><th scope="col">Tool</th><th scope="col">Surface</th><th scope="col" class="num">Calls</th><th scope="col" class="num">Refused</th><th scope="col">Most often refused with</th><th scope="col" class="num">Average time</th></tr></thead>
      <tbody>${rows.map(toolRow)}</tbody>
    </table></div>`
        : html`<p class="ins-empty" data-ins-tools-empty="${tools.state}">${why}</p>`
    }
  </section>`;
}

const stageRow = (st: ChromeInsightsLoopStage): Html =>
  html`<tr${st.backwardReturns > 0 ? html` class="went-back"` : null}><th scope="row"><code>${st.stepId}</code></th><td class="num tnum">${formatCount(st.entries)}</td><td class="num tnum">${formatCount(st.completions)}</td><td class="num tnum">${formatCount(st.skips)}</td><td class="num tnum ins-back">${formatCount(st.backwardReturns)}</td><td class="num tnum">${
    st.avgDurationMs === null ? html`<span class="ins-none">—</span>` : formatDurationMs(st.avgDurationMs)
  }</td></tr>`;

function loopCard(s: ChromeInsightsSnapshot): Html {
  const r = s.loopRework;
  return html`<section class="app-card ins-card ins-loop" aria-labelledby="ins-loop-h">
    <div class="app-card-h"><h2 id="ins-loop-h">Loop &amp; rework</h2></div>
    <div class="ins-pills"><span class="${cls("ins-pill", r.tasksReopened > 0 && "is-hot")}" data-rework="reopened"><b class="tnum">${formatCount(r.tasksReopened)}</b> tasks reopened</span><span class="${cls("ins-pill", r.postHandoffAnnotations > 0 && "is-hot")}" data-rework="post-handoff"><b class="tnum">${formatCount(r.postHandoffAnnotations)}</b> annotations after hand-off</span></div>
    ${
      r.stages.length > 0
        ? html`<div class="ins-table-wrap"><table class="ins-table ins-stages">
      <thead><tr><th scope="col">Step</th><th scope="col" class="num">Entered</th><th scope="col" class="num">Completed</th><th scope="col" class="num">Skipped</th><th scope="col" class="num">Went back</th><th scope="col" class="num">Average time</th></tr></thead>
      <tbody>${r.stages.map(stageRow)}</tbody>
    </table></div>`
        : html`<p class="ins-empty">No loop events in the ${inScope(s)}: no ticket's dev loop moved.</p>`
    }
  </section>`;
}

function insightsBody(m: InsightsViewModel): Html {
  if (!m.connected) return html`<p class="sv-stale ins-offline">Offline: connect to cuddy serve to read insights from its cuddy.db.</p>`;
  if (m.load.state === "loading")
    return html`<div class="ins-loading" aria-live="polite"><span class="ins-loading-bar" aria-hidden="true"></span><p>Counting ${rangeLabel(m.rangeDays).toLowerCase()} from cuddy.db…</p></div>`;
  if (m.load.state === "error")
    return html`<div class="sv-error ins-error" role="alert"><p>Couldn't read insights: ${m.load.error}</p><button type="button" class="btn sm ghost" data-ins-retry>Try again</button></div>`;
  const s = m.load.insights;
  return html`${coverageBar(s)}${kpiStrip(s)}<div class="ins-grid">${leadsCard(s)}${telemetryCard(m, s)}${attentionCard(s)}${loopCard(s)}${toolsCard(s)}</div>`;
}

/** The Insights page: its controls, then what the range's read says, or why there is nothing to say yet. Pure. */
export function insightsViewHtml(m: InsightsViewModel): string {
  const s = m.load.state === "ok" ? m.load.insights : null;
  return html`<section class="app-page ins" data-app-view="insights" aria-labelledby="app-insights-h"${m.refreshing ? html` aria-busy="true"` : null}>
  ${header(m, s)}
  ${insightsBody(m)}
</section>`.text;
}

// ── One ticket's timeline ───────────────────────────────────────────────────

/** A ticket's timeline as read: on its way, read (and maybe being read again), or why not. */
export type TimelineLoad = { state: "loading" } | { state: "error"; error: string } | { state: "ok"; items: readonly ChromeTicketTimelineItem[]; refreshing: boolean };

export interface TicketTimelineModel {
  /** Whether he unfolded it: it is read only then. */
  open: boolean;
  /** null until he first unfolds it. */
  load: TimelineLoad | null;
  connected: boolean;
  now: number;
}

const TIMELINE_KIND_WORD: Readonly<Record<ChromeTicketTimelineKind, string>> = { run: "Run", blocked: "Blocked", loop: "Loop", task: "Task", annotation: "Annotation" };

/** How long an item lasted: its span, `ongoing` for a run or stop nothing has ended yet, or nothing for a moment. Pure. */
export function timelineSpanText(item: Pick<ChromeTicketTimelineItem, "kind" | "at" | "endAt">): string | null {
  if (item.endAt !== null) return formatDurationMs(item.endAt - item.at);
  return item.kind === "run" || item.kind === "blocked" ? "ongoing" : null;
}

function timelineItem(item: ChromeTicketTimelineItem, now: number): Html {
  const span = timelineSpanText(item);
  return html`<li class="tl-item" data-kind="${item.kind}"><time class="tl-when tnum" datetime="${new Date(item.at).toISOString()}" title="${formatStamp(item.at)}">${formatWhen(item.at, now)}</time><span class="tl-kind">${TIMELINE_KIND_WORD[item.kind]}</span><span class="tl-label">${item.label}</span><span class="tl-meta">${
    span && html`<span class="${cls("tl-span", span === "ongoing" && "is-ongoing")}">${span}</span>`
  }${item.actor && html`<span class="tl-actor" data-actor="${item.actor}">${item.actor}</span>`}${item.ref && html`<code class="tl-ref">${item.ref}</code>`}</span></li>`;
}

function timelineBody(m: TicketTimelineModel): Html {
  const load = m.load;
  if (!m.connected && load?.state !== "ok") return html`<p class="sv-stale">Offline: connect to cuddy serve to read it.</p>`;
  if (!load || load.state === "loading") return html`<p class="sv-quiet" aria-live="polite">Loading the timeline…</p>`;
  if (load.state === "error")
    return html`<div class="sv-error" role="alert"><p>Couldn't read the timeline: ${load.error}</p><button type="button" class="btn sm ghost" data-td-timeline-retry>Try again</button></div>`;
  const bar = html`<div class="tl-bar"><span class="sv-tier-meta">Oldest first</span><button type="button" class="btn xs ghost" data-td-timeline-refresh${load.refreshing || !m.connected ? html` disabled` : null}>${
    load.refreshing ? "Refreshing…" : "Refresh"
  }</button></div>`;
  return load.items.length > 0
    ? html`${bar}<ol class="tl-list">${load.items.map((item) => timelineItem(item, m.now))}</ol>`
    : html`${bar}<p class="sv-quiet">Nothing on this ticket's timeline yet: no runs, stops for you, loop changes, task moves or triage recorded.</p>`;
}

/** The Ticket view's Timeline: a fold that reads the ticket's timeline the first time he opens it (sea-nav.ts). Pure. */
export function ticketTimelineHtml(m: TicketTimelineModel): Html {
  const meta = m.load?.state === "ok" ? countOf(m.load.items.length, "event") : m.load?.state === "loading" ? "Loading…" : "";
  return html`<details class="td-timeline" data-td-timeline${m.open ? html` open` : null}>
  <summary><span class="sv-caret-r" aria-hidden="true">›</span><span class="td-plan-title">Timeline</span><span class="sv-tier-meta">${meta}</span></summary>
  <div class="tl-body">${timelineBody(m)}</div>
</details>`;
}
