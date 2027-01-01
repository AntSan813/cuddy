/**
 * The full tab's Insights page and the Ticket view's Timeline
 * (extension/src/insights-view.ts), as pure renderers: the words for
 * durations, rates and counts; every state the page can be in (reading,
 * offline, refused, nothing in range, nothing crossing a threshold, full,
 * recording off or excluded, a change on its way, the two-step Delete); the
 * timeline's five kinds, spans open and closed, and its own states; and
 * that nothing a project, tool, hub error or label says becomes markup.
 */
import { describe, expect, test } from "bun:test";
import {
  countOf,
  formatCount,
  formatDurationMs,
  formatPercent,
  hadActivity,
  insightsProjectsOf,
  insightsViewHtml,
  listWords,
  ticketTimelineHtml,
  timelineSpanText,
  type InsightsViewModel,
  type TicketTimelineModel,
} from "../extension/src/insights-view";
import type { ChromeInsightsSnapshot, ChromeTicketTimelineItem } from "../src/core/chrome-protocol";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A fixed local noon: a timeline item at NOW - 5 min reads as a clock time today. */
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();

/** Nothing in range, recording off, nothing stored. */
function emptySnapshot(over: Partial<ChromeInsightsSnapshot> = {}): ChromeInsightsSnapshot {
  return {
    rangeDays: 30,
    project: null,
    generatedAt: NOW,
    telemetry: { enabled: false, excludedProjects: [], totalToolCalls: 0, oldestCallAt: null },
    coverage: { statusHarnesses: ["claude", "agy"], transcriptHarnesses: ["claude", "codex"], toolCallsEnabled: false },
    summary: {
      ticketsTouched: 0,
      runsCount: 0,
      blockedSpansCount: 0,
      totalBlockedMs: 0,
      tasksCompleted: 0,
      tasksReopened: 0,
      annotationsTriaged: 0,
      toolCallsCount: 0,
      toolRefusalRate: null,
    },
    leads: [],
    attention: { byKind: [], byProject: [] },
    toolFriction: { rows: [], adoption: { totalRuns: 0, runsWithTasks: 0, runsWithLoop: 0 } },
    loopRework: { stages: [], tasksReopened: 0, postHandoffAnnotations: 0 },
    ...over,
  };
}

/** A month of work: leads, stops, tools with refusals, a loop that went back, recording on. */
function fullSnapshot(over: Partial<ChromeInsightsSnapshot> = {}): ChromeInsightsSnapshot {
  return emptySnapshot({
    telemetry: { enabled: true, excludedProjects: [], totalToolCalls: 1204, oldestCallAt: NOW - 20 * DAY },
    coverage: { statusHarnesses: ["claude", "agy"], transcriptHarnesses: ["claude", "codex"], toolCallsEnabled: true },
    summary: {
      ticketsTouched: 12,
      runsCount: 7,
      blockedSpansCount: 5,
      totalBlockedMs: 2 * HOUR + 7 * MIN,
      tasksCompleted: 18,
      tasksReopened: 4,
      annotationsTriaged: 9,
      toolCallsCount: 1204,
      toolRefusalRate: 0.12,
    },
    leads: [
      { id: "tool-refusals:mcp:task_update", severity: "warn", title: "task_update was refused in 33% of its calls", detail: "3 of 9 agent tool calls were refused.", targetHint: "task_update", metric: 0.33 },
      { id: "blocked-wait", severity: "warn", title: "Agents waited 25 min on average for you", detail: "5 stops for you, 2.1 h in all.", targetHint: null, metric: 25 * MIN },
      { id: "loop-skips:plan", severity: "info", title: "The plan step was skipped 3 times", detail: "Across tickets in this range, plan was skipped 3 times.", targetHint: "plan", metric: 3 },
    ],
    attention: {
      byKind: [
        { kind: "question", count: 3, totalMs: 90 * MIN, avgMs: 30 * MIN },
        { kind: "permission", count: 2, totalMs: 30 * MIN, avgMs: 15 * MIN },
      ],
      byProject: [{ project: "cuddy", count: 5, totalMs: 120 * MIN, avgMs: 24 * MIN }],
    },
    toolFriction: {
      rows: [
        { tool: "task_update", surface: "mcp", calls: 9, refusals: 3, topCode: "TASK_NOT_FOUND", topField: "taskId", avgDurationMs: 51 },
        { tool: "svc", surface: "cli", calls: 6, refusals: 1, topCode: "SERVICE_NOT_FOUND", topField: null, avgDurationMs: 1_730 },
        { tool: "ticket", surface: "cli", calls: 1189, refusals: 0, topCode: null, topField: null, avgDurationMs: 305 },
      ],
      adoption: { totalRuns: 7, runsWithTasks: 3, runsWithLoop: 4 },
    },
    loopRework: {
      stages: [
        { stepId: "build", entries: 4, completions: 2, skips: 0, backwardReturns: 1, avgDurationMs: 2 * DAY },
        { stepId: "plan", entries: 0, completions: 1, skips: 3, backwardReturns: 0, avgDurationMs: null },
      ],
      tasksReopened: 4,
      postHandoffAnnotations: 2,
    },
    ...over,
  });
}

function model(over: Partial<InsightsViewModel> = {}): InsightsViewModel {
  return {
    rangeDays: 30,
    project: null,
    projects: ["cuddy", "payroll-api"],
    load: { state: "ok", insights: fullSnapshot() },
    refreshing: false,
    saving: null,
    confirmingClear: false,
    connected: true,
    now: NOW,
    ...over,
  };
}

const view = (over: Partial<InsightsViewModel> = {}) => insightsViewHtml(model(over));
const ENTITY: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
/** The page's words, its tags dropped and its entities read: what he reads. */
const words = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITY[e]!)
    .replace(/\s+/g, " ");

describe("words for figures", () => {
  test("durations: milliseconds for a tool call, seconds under a minute, then cuddy's own words, never rounded into the next unit", () => {
    expect(formatDurationMs(0)).toBe("0 ms");
    expect(formatDurationMs(420)).toBe("420 ms");
    expect(formatDurationMs(999.4)).toBe("999 ms");
    expect(formatDurationMs(1_530)).toBe("1.5 s");
    expect(formatDurationMs(9_999)).toBe("9.9 s");
    expect(formatDurationMs(42_400)).toBe("42 s");
    expect(formatDurationMs(59_999)).toBe("59 s");
    expect(formatDurationMs(MIN)).toBe("1 min");
    expect(formatDurationMs(72 * MIN)).toBe("1 h 12");
    expect(formatDurationMs(2 * HOUR)).toBe("2 h");
    expect(formatDurationMs(2 * DAY + HOUR)).toBe("2 d");
    expect(formatDurationMs(-5)).toBe("0 ms");
    expect(formatDurationMs(Number.NaN)).toBe("0 ms");
  });

  test("percentages: whole, `—` with nothing to rate, and never 0% for some or 100% short of all", () => {
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(Number.NaN)).toBe("—");
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(0.004)).toBe("<1%");
    expect(formatPercent(0.005)).toBe("1%");
    expect(formatPercent(1 / 3)).toBe("33%");
    expect(formatPercent(0.996)).toBe(">99%");
    expect(formatPercent(1)).toBe("100%");
  });

  test("counts carry their thousands and their noun; names list as a sentence says them", () => {
    expect(formatCount(1204)).toBe("1,204");
    expect(countOf(1, "stop")).toBe("1 stop");
    expect(countOf(0, "tool call")).toBe("0 tool calls");
    expect(countOf(1204, "tool call")).toBe("1,204 tool calls");
    expect(listWords([])).toBe("none");
    expect(listWords(["claude"])).toBe("claude");
    expect(listWords(["claude", "agy"])).toBe("claude and agy");
    expect(listWords(["claude", "codex", "agy"])).toBe("claude, codex and agy");
  });

  test("the projects offered: known ones, every excluded one (stale too) and the one picked, once each, sorted, blanks dropped", () => {
    expect(insightsProjectsOf({ known: ["payroll-api", "cuddy", "app", " "], excluded: ["gone-project", "cuddy"], selected: "renamed-away" })).toEqual([
      "app",
      "cuddy",
      "gone-project",
      "payroll-api",
      "renamed-away",
    ]);
    expect(insightsProjectsOf({ known: [], excluded: [], selected: null })).toEqual([]);
  });

  test("whether anything was counted at all: any summary figure, or a loop that moved", () => {
    expect(hadActivity(emptySnapshot())).toBe(false);
    expect(hadActivity(emptySnapshot({ summary: { ...emptySnapshot().summary, annotationsTriaged: 1 } }))).toBe(true);
    expect(hadActivity(emptySnapshot({ loopRework: { stages: fullSnapshot().loopRework.stages, tasksReopened: 0, postHandoffAnnotations: 0 } }))).toBe(true);
  });
});

describe("the Insights page", () => {
  test("its controls: the range picked pressed, the project picked selected, every project offered", () => {
    const out = view({ rangeDays: 7, project: "payroll-api" });
    expect(out).toContain('data-app-view="insights"');
    expect(out).toContain('data-ins-range="7" aria-pressed="true"');
    expect(out).toContain('data-ins-range="30" aria-pressed="false"');
    expect(out).toContain('data-ins-range="90" aria-pressed="false"');
    expect(out).toContain('<option value="">All projects</option>');
    expect(out).toContain('<option value="payroll-api" selected>payroll-api</option>');
    expect(out).toContain('<option value="cuddy">cuddy</option>');
    expect(out).toMatch(/data-ins-refresh>Refresh/);
    expect(words(out)).toContain("Last 7 days");
    expect(words(out)).toContain("counted 12:00");
  });

  test("reading: a loading state, no figures, Refresh held; a read again keeps what shows and marks the page busy", () => {
    const loading = view({ load: { state: "loading" } });
    expect(loading).toContain('class="ins-loading" aria-live="polite"');
    expect(loading).toContain("Counting last 30 days from cuddy.db…");
    expect(loading).not.toContain("ins-kpis");
    expect(loading).toMatch(/data-ins-refresh disabled/);
    const again = view({ refreshing: true });
    expect(again).toContain('aria-busy="true"');
    expect(again).toContain("ins-kpis");
    expect(again).toContain("Reading…");
    expect(again).toMatch(/data-ins-refresh disabled/);
  });

  test("offline: says so, reads nothing and offers nothing to change, even with a read in hand", () => {
    const out = view({ connected: false });
    expect(out).toContain("Offline: connect to cuddy serve to read insights");
    expect(out).not.toContain("ins-kpis");
    expect(out).not.toContain("data-ins-enabled");
    expect(out).toMatch(/data-ins-refresh disabled/);
  });

  test("refused: the hub's reason, escaped, and Try again", () => {
    const out = view({ load: { state: "error", error: "Timed out <waiting> & gave up" } });
    expect(out).toContain('role="alert"');
    expect(out).toContain("Couldn't read insights: Timed out &lt;waiting&gt; &amp; gave up");
    expect(out).toContain("data-ins-retry>Try again");
  });

  test("nothing in range, recording off: every section says why it is empty, and not one made-up figure", () => {
    const out = view({ load: { state: "ok", insights: emptySnapshot() } });
    const text = words(out);
    expect(text).toContain("Nothing happened in the last 30 days: no runs, stops, task moves, triage or tool calls to read.");
    expect(text).toContain("No agent stopped for you in the last 30 days. Only claude and agy say when they are blocked");
    expect(text).toContain("No runs started in the last 30 days, so there is no adoption to measure.");
    expect(text).toContain("No loop events in the last 30 days");
    expect(out).toContain('data-ins-tools-empty="off"');
    expect(text).toContain("Tool-call recording is off, so there are no tool calls to show.");
    expect(out).toContain('<span class="ins-badge" data-cov="tools"><b>Tool calls:</b> Off</span>');
    expect(out).toMatch(/data-kpi="blocked"><span class="ins-kpi-l">Blocked time<\/span><b class="ins-kpi-n tnum">—<\/b><span class="ins-kpi-u">no stops for you/);
    expect(text).toContain("Refused — · recording off");
    expect(out).toContain('<input type="checkbox" role="switch" data-ins-enabled>');
    expect(out).toContain("data-ins-clear disabled>Delete collected metrics (0)</button>");
    expect(text).toContain("Nothing stored.");
    expect(out).not.toContain("ins-lead ");
    expect(out).not.toContain("<table");
  });

  test("activity that crossed no threshold: no lead, said as such — not as nothing happening", () => {
    const quiet = emptySnapshot({ summary: { ...emptySnapshot().summary, runsCount: 2, ticketsTouched: 1 } });
    const text = words(view({ load: { state: "ok", insights: quiet } }));
    expect(text).toContain("No lead fired: nothing in the last 30 days crossed a lead's threshold");
    expect(text).not.toContain("Nothing happened");
  });

  test("the coverage bar: which harness each signal comes from, recording on, and the note that none is ranked on what it can't report", () => {
    const out = view();
    expect(out).toContain("<b>Status:</b> claude · agy");
    expect(out).toContain("<b>Transcripts:</b> claude · codex");
    expect(out).toContain('<span class="ins-badge is-on" data-cov="tools"><b>Tool calls:</b> On</span>');
    expect(words(out)).toContain("A harness is only counted for the signals it reports: blocked time comes from claude and agy");
    expect(words(out)).toContain("never ranked on what cuddy can't see");
  });

  test("the summary strip: each figure counted, blocked time as a duration with its stops, refusals as a rate", () => {
    const text = words(view());
    expect(text).toContain("Tickets touched 12 with work logged");
    expect(text).toContain("Runs 7 agent runs started");
    expect(text).toContain("Blocked time 2 h 07 5 stops for you");
    expect(text).toContain("Tasks completed 18 4 reopened");
    expect(text).toContain("Annotations triaged 9");
    expect(text).toContain("Tool calls 1,204 Refused 12%");
    expect(text).not.toContain("recording off");
  });

  test("leads: severity badge, title, detail and the target as a pill, in the hub's order (warnings first)", () => {
    const out = view();
    const ids = [...out.matchAll(/data-lead="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["tool-refusals:mcp:task_update", "blocked-wait", "loop-skips:plan"]);
    expect(out).toContain('<li class="ins-lead" data-severity="warn" data-lead="tool-refusals:mcp:task_update"><span class="ins-sev">Warn</span>');
    expect(out).toContain('data-severity="info" data-lead="loop-skips:plan"><span class="ins-sev">Info</span>');
    expect(out).toContain('<code class="ins-hint">task_update</code>');
    // A lead with no target has no pill.
    expect(out).toMatch(/data-lead="blocked-wait">(?:(?!<\/li>).)*<\/div><\/li>/);
    expect(words(out)).toContain("2 warnings · 1 note");
  });

  test("attention: by kind and by project, each row's stops, total and average, with a bar for its share", () => {
    const out = view();
    expect(out).toContain("By kind");
    expect(out).toContain("By project");
    expect(out).toContain('<tr><th scope="row">question</th><td class="num tnum">3</td><td class="num tnum">1 h 30</td><td class="num tnum">30 min</td><td class="ins-bar-col" title="75% of the time stopped"><span class="ins-bar" style="--share:75%"></span></td></tr>');
    expect(out).toContain('title="25% of the time stopped"><span class="ins-bar" style="--share:25%">');
    expect(out).toContain('<th scope="row">cuddy</th><td class="num tnum">5</td><td class="num tnum">2 h</td><td class="num tnum">24 min</td>');
    expect(words(out)).toContain("5 stops · 2 h 07 in all");
  });

  test("tool friction: adoption as two meters, then each tool's calls, refusals and rate, what it was refused with, and its average time", () => {
    const out = view();
    expect(out).toContain('data-adoption="tasks"');
    expect(words(out)).toContain("Runs that used tasks 3 of 7 · 43%");
    expect(words(out)).toContain("Runs that moved the loop 4 of 7 · 57%");
    expect(out).toContain('role="progressbar" aria-label="Runs that used tasks" aria-valuemin="0" aria-valuemax="7" aria-valuenow="3"');
    expect(out).toContain('style="--share:43%"');
    expect(out).toContain(
      '<tr class="has-refusals"><th scope="row"><code>task_update</code></th><td><span class="ins-surface">mcp</span></td><td class="num tnum">9</td><td class="num tnum ins-refused">3<span class="ins-rate"> · 33%</span></td><td><code>TASK_NOT_FOUND</code> on <code>taskId</code></td><td class="num tnum">51 ms</td></tr>',
    );
    expect(out).toContain("<td><code>SERVICE_NOT_FOUND</code></td><td class=\"num tnum\">1.7 s</td>");
    expect(out).toContain('<tr><th scope="row"><code>ticket</code></th>');
    expect(out).toContain("1,189");
    expect(out).toContain('0<span class="ins-rate"> · 0%</span></td><td><span class="ins-none">—</span></td><td class="num tnum">305 ms</td>');
  });

  test("loop and rework: reopened and after-hand-off pills, each step's passes, a step gone back to marked, no average as —", () => {
    const out = view();
    expect(out).toContain('<span class="ins-pill is-hot" data-rework="reopened"><b class="tnum">4</b> tasks reopened</span>');
    expect(out).toContain('data-rework="post-handoff"><b class="tnum">2</b> annotations after hand-off');
    expect(out).toContain(
      '<tr class="went-back"><th scope="row"><code>build</code></th><td class="num tnum">4</td><td class="num tnum">2</td><td class="num tnum">0</td><td class="num tnum ins-back">1</td><td class="num tnum">2 d</td></tr>',
    );
    expect(out).toContain('<tr><th scope="row"><code>plan</code></th><td class="num tnum">0</td><td class="num tnum">1</td><td class="num tnum">3</td><td class="num tnum ins-back">0</td><td class="num tnum"><span class="ins-none">—</span></td></tr>');
  });

  test("recording on: the switch on, its local-only promise, each project's exclusion box, and Delete with how many are stored", () => {
    const out = view();
    expect(out).toContain('<input type="checkbox" role="switch" data-ins-enabled checked>');
    expect(out).toContain('<span class="ins-onoff is-on">On</span>');
    const text = words(out);
    expect(text).toContain("Off unless you turn it on, and local only");
    expect(text).toContain("cuddy.db on this machine");
    expect(text).toContain("Never a prompt, a ticket's title, a comment, or what a tool was given or answered.");
    expect(out).toContain('<input type="checkbox" data-ins-exclude="cuddy"><span>cuddy</span>');
    expect(out).toContain('<input type="checkbox" data-ins-exclude="payroll-api"><span>payroll-api</span>');
    expect(out).toContain("data-ins-clear>Delete collected metrics (1,204)</button>");
    expect(text).toContain("1,204 tool calls stored · since");
  });

  test("recording off with calls kept from before: the table stays, and says they predate turning it off", () => {
    const off = fullSnapshot({ telemetry: { ...fullSnapshot().telemetry, enabled: false }, coverage: { ...fullSnapshot().coverage, toolCallsEnabled: false } });
    const out = view({ load: { state: "ok", insights: off } });
    expect(out).toContain("Recording is off now: these calls were recorded while it was on.");
    expect(out).toContain("<table class=\"ins-table ins-tools-table\">");
    expect(words(out)).toContain("Refused 12% · recording off");
    expect(out).toContain('data-cov="tools"><b>Tool calls:</b> Off');
    expect(out).toMatch(/data-ins-enabled>/);
  });

  test("an excluded project: the badge and summary say so, its tools section says why it is empty, and its box is checked", () => {
    const excluded = fullSnapshot({
      project: "payroll-api",
      telemetry: { ...fullSnapshot().telemetry, excludedProjects: ["payroll-api"] },
      coverage: { ...fullSnapshot().coverage, toolCallsEnabled: false },
      summary: { ...fullSnapshot().summary, toolCallsCount: 0, toolRefusalRate: null },
      toolFriction: { ...fullSnapshot().toolFriction, rows: [] },
    });
    const out = view({ project: "payroll-api", load: { state: "ok", insights: excluded } });
    expect(out).toContain("<b>Tool calls:</b> Excluded for payroll-api");
    expect(words(out)).toContain("Refused — · not recorded for payroll-api");
    expect(out).toContain('data-ins-tools-empty="excluded"');
    expect(words(out)).toContain("Tool calls aren't recorded for payroll-api: it is excluded under Tool-call recording.");
    expect(out).toContain('<input type="checkbox" data-ins-exclude="payroll-api" checked><span>payroll-api</span>');
    expect(out).toContain('<input type="checkbox" data-ins-exclude="cuddy"><span>cuddy</span>');
  });

  test("a settings change on its way: drawn as asked, every control held until the hub answers", () => {
    const out = view({ load: { state: "ok", insights: emptySnapshot() }, saving: { op: "config", enabled: true, excludedProjects: ["cuddy"] } });
    expect(out).toContain('<input type="checkbox" role="switch" data-ins-enabled checked disabled>');
    expect(out).toContain('<fieldset class="ins-excl" disabled>');
    expect(out).toContain('data-ins-exclude="cuddy" checked>');
    expect(out).toContain('<span class="ins-onoff is-on">On</span>');
  });

  test("Delete collected metrics: a second, inline step that names the count — never a browser confirm — and holds while it deletes", () => {
    const asking = view({ confirmingClear: true });
    expect(asking).toContain('<p class="ins-confirm" role="alert">Delete all 1,204 tool calls recorded on this machine? This can\'t be undone.</p>');
    expect(asking).toContain("data-ins-clear-confirm>Delete 1,204 tool calls</button>");
    expect(asking).toContain("data-ins-clear-cancel>Cancel</button>");
    expect(asking).not.toContain("data-ins-clear>");
    expect(asking).not.toMatch(/confirm\(/);
    const deleting = view({ confirmingClear: true, saving: { op: "clear" } });
    expect(deleting).toContain("data-ins-clear-confirm disabled>Deleting…</button>");
    expect(deleting).toContain("data-ins-clear-cancel disabled>");
    // Nothing stored: no confirm to show, only the held button.
    const none = view({ confirmingClear: true, load: { state: "ok", insights: emptySnapshot() } });
    expect(none).not.toContain("ins-confirm");
    expect(none).toContain("data-ins-clear disabled>");
  });

  test("escaping: project names, tool names, codes, leads, steps, kinds and errors never become markup", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const snap = fullSnapshot({
      project: evil,
      telemetry: { ...fullSnapshot().telemetry, excludedProjects: [evil] },
      leads: [{ id: `x"><script>`, severity: "warn", title: `<script>alert("t")</script>`, detail: "<b>d</b>", targetHint: "<i>hint</i>", metric: 1 }],
      attention: { byKind: [{ kind: "<u>kind</u>", count: 1, totalMs: MIN, avgMs: MIN }], byProject: [{ project: evil, count: 1, totalMs: MIN, avgMs: MIN }] },
      toolFriction: { rows: [{ tool: "<script>tool</script>", surface: "<s>mcp</s>", calls: 5, refusals: 5, topCode: "<b>CODE</b>", topField: `"field"`, avgDurationMs: 1 }], adoption: { totalRuns: 1, runsWithTasks: 1, runsWithLoop: 0 } },
      loopRework: { stages: [{ stepId: "<em>step</em>", entries: 1, completions: 0, skips: 0, backwardReturns: 1, avgDurationMs: null }], tasksReopened: 0, postHandoffAnnotations: 0 },
    });
    const outs = [
      view({ project: evil, projects: [evil, "cuddy"], load: { state: "ok", insights: snap } }),
      view({ load: { state: "error", error: `<script>alert("e")</script>` } }),
    ];
    for (const out of outs) {
      expect(out).not.toMatch(/<(script|img|u|em|s|i)[\s>]/);
      expect(out).not.toContain("<b>CODE</b>");
      expect(out).not.toContain("<b>d</b>");
    }
    expect(outs[0]).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(outs[0]).toContain('<option value="&lt;img src=x onerror=alert(1)&gt;" selected>');
    expect(outs[0]).toContain('data-ins-exclude="&lt;img src=x onerror=alert(1)&gt;" checked');
    expect(outs[0]).toContain("&lt;script&gt;tool&lt;/script&gt;");
    expect(outs[0]).toContain('data-lead="x&quot;&gt;&lt;script&gt;"');
    expect(outs[0]).toContain("&quot;field&quot;");
    expect(outs[1]).toContain("&lt;script&gt;alert(&quot;e&quot;)&lt;/script&gt;");
  });
});

// ── The Ticket view's Timeline ──────────────────────────────────────────────

const item = (over: Partial<ChromeTicketTimelineItem>): ChromeTicketTimelineItem => ({ kind: "loop", at: NOW - 5 * MIN, endAt: null, actor: "agent", runId: null, ref: null, label: "Started build", ...over });

const ITEMS: ChromeTicketTimelineItem[] = [
  item({ kind: "run", at: NOW - 3 * HOUR, endAt: NOW - HOUR, actor: "you", runId: 1, ref: "claude", label: "claude run, exited" }),
  item({ kind: "blocked", at: NOW - 2 * HOUR, endAt: NOW - 2 * HOUR + 18 * MIN, runId: 1, ref: "permission", label: "Stopped for you (permission)" }),
  item({ kind: "loop", at: NOW - 90 * MIN, ref: "build", label: "Went back to build", actor: "you" }),
  item({ kind: "task", at: NOW - 60 * MIN, ref: "tsk-1", label: "Task tsk-1: doing → done", actor: "agent" }),
  item({ kind: "annotation", at: NOW - 30 * MIN, ref: "ann-1", label: "Annotation ann-1 dismissed", actor: "daemon" }),
  item({ kind: "run", at: NOW - 20 * MIN, endAt: null, runId: 2, ref: "agy", label: "agy run, live" }),
  item({ kind: "blocked", at: NOW - 5 * MIN, endAt: null, runId: 2, ref: null, label: "Stopped for you", actor: null }),
];

const timeline = (over: Partial<TicketTimelineModel> = {}): string => ticketTimelineHtml({ open: true, load: { state: "ok", items: ITEMS, refreshing: false }, connected: true, now: NOW, ...over }).text;

describe("the Ticket view's Timeline", () => {
  test("a span lasts from its start to its end, a run or stop still going is ongoing, a moment has no length", () => {
    expect(timelineSpanText({ kind: "run", at: 0, endAt: 72 * MIN })).toBe("1 h 12");
    expect(timelineSpanText({ kind: "blocked", at: 0, endAt: 42_000 })).toBe("42 s");
    expect(timelineSpanText({ kind: "run", at: 0, endAt: null })).toBe("ongoing");
    expect(timelineSpanText({ kind: "blocked", at: 0, endAt: null })).toBe("ongoing");
    for (const kind of ["loop", "task", "annotation"] as const) expect(timelineSpanText({ kind, at: 0, endAt: null })).toBeNull();
  });

  test("every kind, oldest first: its badge, clock time, label, length, who acted and what it is about", () => {
    const out = timeline();
    expect(out).toContain('<details class="td-timeline" data-td-timeline open>');
    expect(words(out)).toContain("Timeline 7 events");
    expect([...out.matchAll(/class="tl-item" data-kind="(\w+)"/g)].map((m) => m[1])).toEqual(["run", "blocked", "loop", "task", "annotation", "run", "blocked"]);
    for (const word of ["Run", "Blocked", "Loop", "Task", "Annotation"]) expect(out).toContain(`<span class="tl-kind">${word}</span>`);
    expect(out).toContain(`<time class="tl-when tnum" datetime="${new Date(NOW - 3 * HOUR).toISOString()}" title="Mon 30 Nov 09:00">09:00</time>`);
    expect(out).toContain('<span class="tl-label">claude run, exited</span><span class="tl-meta"><span class="tl-span">2 h</span><span class="tl-actor" data-actor="you">you</span><code class="tl-ref">claude</code></span>');
    expect(out).toContain('<span class="tl-span">18 min</span>');
    expect(out).toContain('<span class="tl-label">agy run, live</span><span class="tl-meta"><span class="tl-span is-ongoing">ongoing</span>');
    // A stop still on, with no actor or ref recorded: ongoing, and nothing made up for the rest.
    expect(out).toContain('<span class="tl-label">Stopped for you</span><span class="tl-meta"><span class="tl-span is-ongoing">ongoing</span></span>');
    // A moment: who and what, no length.
    expect(out).toContain('<span class="tl-label">Task tsk-1: doing → done</span><span class="tl-meta"><span class="tl-actor" data-actor="agent">agent</span><code class="tl-ref">tsk-1</code></span>');
    expect(out).toContain('data-actor="daemon">daemon</span><code class="tl-ref">ann-1</code>');
    expect(out).toContain("data-td-timeline-refresh>Refresh</button>");
  });

  test("folded, it is closed; read again, Refresh holds while the items stay", () => {
    expect(timeline({ open: false })).toContain('<details class="td-timeline" data-td-timeline>');
    const again = timeline({ load: { state: "ok", items: ITEMS, refreshing: true } });
    expect(again).toContain("data-td-timeline-refresh disabled>Refreshing…</button>");
    expect(again).toContain('data-kind="annotation"');
  });

  test("empty: says nothing was recorded on the ticket, never an invented line", () => {
    const out = timeline({ load: { state: "ok", items: [], refreshing: false } });
    expect(words(out)).toContain("Timeline 0 events");
    expect(out).toContain("Nothing on this ticket's timeline yet");
    expect(out).not.toContain("tl-item");
  });

  test("loading, refused (with Try again), and offline before a read", () => {
    expect(timeline({ load: { state: "loading" } })).toContain("Loading the timeline…");
    expect(words(timeline({ load: { state: "loading" } }))).toContain("Timeline Loading…");
    expect(timeline({ load: null })).toContain("Loading the timeline…");
    const refused = timeline({ load: { state: "error", error: "No ticket with slug <x>." } });
    expect(refused).toContain("Couldn't read the timeline: No ticket with slug &lt;x&gt;.");
    expect(refused).toContain("data-td-timeline-retry>Try again</button>");
    expect(timeline({ connected: false, load: null })).toContain("Offline: connect to cuddy serve to read it.");
    // A read in hand stays readable offline; only Refresh waits for the hub.
    const offline = timeline({ connected: false });
    expect(offline).toContain('data-kind="run"');
    expect(offline).toContain("data-td-timeline-refresh disabled>");
  });

  test("escaping: a label or ref never becomes markup", () => {
    const out = timeline({ load: { state: "ok", items: [item({ label: `<img src=x onerror="alert(1)">`, ref: "<script>r</script>" })], refreshing: false } });
    expect(out).not.toMatch(/<(img|script)[\s>]/);
    expect(out).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(out).toContain("&lt;script&gt;r&lt;/script&gt;");
  });
});
