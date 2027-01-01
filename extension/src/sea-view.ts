/**
 * The Side Panel's Sea tab overview (redesigned in tsk-bc2aef):
 * the Deck's "At sea" in a narrow column, from the one ChromeSeaSnapshot the
 * hub builds (core/sea-snapshot.ts). Two tiers that read as different jobs:
 * live agents on top (Live now, with the Harbor right under it), and below
 * a rule, a quiet portfolio of projects whose names, counts and priority
 * ticket open the in-panel project and ticket views (sea-nav.ts).
 *
 * It draws with the Deck's own pieces: the boats from web/marks.ts, the
 * machine icons from core/machine-icon.ts, the state words from
 * core/state-words.ts, all escaped through web/html.ts. Markup is built as
 * escaped strings (pure, testable without a DOM); sea-nav.ts mounts it.
 */
import type { ChromeSeaProject, ChromeSeaSession, ChromeSeaSnapshot, ChromeTab, ChromeTicketCounts } from "../../src/core/chrome-protocol";
import { MACHINE_ICON_PATHS, type MachineIconKind } from "../../src/core/machine-icon";
import { WORDS } from "../../src/core/state-words";
import { cls, html, type Html } from "../../src/web/html";
import { lookOf, SYMBOLS, vesselClass, vesselInner } from "../../src/web/marks";
import { lineageBadgesHtml } from "./lineage-badge";
import { groupableTabCount, projectCardTabs, tabPillLabel, type OpenTabIndex } from "./tab-focus";

/** What the panel knows that the snapshot doesn't. */
export interface SeaViewContext {
  connected: boolean;
  /** The session attached to the active tab, outlined and marked Attached. */
  attachedKey: string | null;
  /** Session keys the panel can attach a terminal to. */
  attachable: ReadonlySet<string>;
  /** Terminals whose project change is on its way to the hub. */
  mapping: ReadonlySet<string>;
  /** The open Chrome tabs each chat and project has (tab-focus.ts). */
  openTabs: OpenTabIndex;
  /** Live now's fold: folded, its counts still show, so a busy fleet can't bury Projects. */
  liveOpen: boolean;
  harborOpen: boolean;
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ── The tab's badge ─────────────────────────────────────────────────────────

/** The SEA tab's count and tone: sessions sailing now, magenta while something waits on him. */
export function seaTabBadge(sea: ChromeSeaSnapshot | null): { count: number; tone: "sailing" | "attn" | null; title: string } {
  if (!sea) return { count: 0, tone: null, title: "The sea: what every agent is doing" };
  const { waiting, sailing, anchored, shippedToday } = sea.summary;
  const title = `${waiting} waiting · ${sailing} sailing · ${anchored} anchored${shippedToday > 0 ? ` · +${shippedToday} shipped today` : ""}`;
  return { count: sailing, tone: waiting > 0 ? "attn" : sailing > 0 ? "sailing" : null, title };
}

// ── Counts in one unit each ─────────────────────────────────────────────────

/** A live session that waits on him: blocked, died, or finished and not yet looked at. */
export const waitsOnHim = (s: Pick<ChromeSeaSession, "attention" | "status">): boolean => s.attention || s.status === "finished";

/**
 * The summary strip's figures, each in one unit: sessions waiting on him
 * and sailing (Live now's rows), sessions in the Harbor (and how many of
 * them are out of reach), and tickets shipped today.
 */
export function seaCounts(sea: ChromeSeaSnapshot): { waiting: number; sailing: number; harbor: number; unavailable: number; shipped: number } {
  const waiting = sea.liveNow.filter(waitsOnHim).length;
  return {
    waiting,
    sailing: sea.liveNow.length - waiting,
    harbor: sea.harbor.length,
    unavailable: sea.harbor.filter((s) => s.outOfReach).length,
    shipped: sea.summary.shippedToday,
  };
}

/** A project card's counts in the shape the project view's filters use. */
export function portfolioCounts(c: ChromeSeaProject["counts"]): ChromeTicketCounts {
  return {
    open: c.todo + c.ready + c.inProgress + c.inReview + c.blocked,
    blocked: c.blocked,
    doing: c.inProgress,
    review: c.inReview,
    queued: c.todo + c.ready,
    doneToday: c.doneToday,
  };
}

// ── Pieces shared by the rows ───────────────────────────────────────────────

/** The boat itself, as the Deck draws it: under sail while it works (bobbing unless motion is reduced), anchored otherwise. */
function vessel(s: ChromeSeaSession, size: "live" | "harbor"): Html {
  const v = { look: lookOf(s.status, s.outOfReach ? "out-of-reach" : "reachable"), letter: s.letter };
  return html`<span class="${cls("sea-boat", `is-${size}`, vesselClass(v))}" aria-hidden="true">${vesselInner(v)}</span>`;
}

/** A machine as its 16px line icon, its full name in the hover tooltip and as its accessible name. */
export function machineIconHtml(kind: MachineIconKind, title: string, machine: string, focusable = true): Html {
  return html`<span class="${cls("mico", `mico-${kind}`, kind === "home" && "is-home")}" role="img" aria-label="${title}" data-tip="${title}" data-machine="${machine}"${focusable ? html` tabindex="0"` : null}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="${MACHINE_ICON_PATHS[kind]}"/></svg></span>`;
}

/** The one-change project picker on a chat that can be mapped; its project's name otherwise. */
function projectPicker(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (!s.canMapProject || !ctx.connected || sea.availableProjects.length === 0) {
    return s.project && s.project !== s.name ? html`<span class="pchip">${s.project}</span>` : null;
  }
  const current = s.project;
  const options = current !== null && !sea.availableProjects.includes(current) ? [current, ...sea.availableProjects] : sea.availableProjects;
  const busy = ctx.mapping.has(s.target);
  return html`<span class="${cls("pmap", current === null && "is-none", busy && "busy")}"><select class="pmap-sel" data-sv-map="${s.target}" aria-label="Project for ${s.name}" title="${current === null ? "Map this chat to a project" : `Mapped to ${current}: change it`}"${busy ? html` disabled` : null}><option value=""${current === null ? html` selected` : null}>No project</option>${options.map(
    (p) => html`<option value="${p}"${p === current ? html` selected` : null}>${p}</option>`,
  )}</select></span>`;
}

/** The one control that binds a chat to this tab: Attach, Attached on the bound one, Unavailable out of reach. */
function attachControl(s: ChromeSeaSession, ctx: SeaViewContext): Html {
  if (s.key === ctx.attachedKey) return html`<span class="sv-attached" title="Attached to this tab's Terminal">Attached</span>`;
  if (s.outOfReach) return html`<span class="sv-unavailable" title="Its machine is out of reach: nothing to attach to">Unavailable</span>`;
  const can = ctx.attachable.has(s.key);
  return html`<button type="button" class="sv-attach" data-sv-attach="${s.key}"${can ? null : html` disabled`} title="${can ? "Attach this chat to this tab and open its Terminal" : "No live terminal to attach"}">Attach</button>`;
}

/** A pill that brings a chat's or project's open tab forward; several tabs take turns on repeated clicks. */
function tabPill(tabs: readonly ChromeTab[], whose: string): Html | null {
  if (tabs.length === 0) return null;
  const list = tabs.map((t) => `${t.title || t.url} — ${t.url}`).join("\n");
  const tip = `${tabs.length === 1 ? `Go to ${whose}'s tab` : `Go to ${whose}'s tabs, one per click`}\n${list}`;
  return html`<button type="button" class="sv-tabpill" data-sv-tabs="${tabs.map((t) => t.tabId).join(",")}" title="${tip}" aria-label="${tabs.length === 1 ? `Go to ${whose}'s open tab` : `Go to ${whose}'s ${tabs.length} open tabs`}"><span aria-hidden="true">↗</span> ${tabPillLabel(tabs)}</button>`;
}

/** Its ticket's slug, opening the ticket in the panel. */
const ticketLink = (s: ChromeSeaSession): Html | null =>
  s.ticketSlug === null ? null : html`<button type="button" class="ctx-ticket typed" data-sv-ticket="${s.ticketSlug}" title="Open ${s.ticketSlug}${s.ticketTitle ? ` · ${s.ticketTitle}` : ""}">${s.ticketSlug}</button>`;

/** Bits of a line, dot-separated, the empty ones left out. */
export const dotted = (bits: readonly (Html | string | null | false | undefined)[]): Html[] =>
  bits.filter((b): b is Html | string => Boolean(b)).flatMap((b, i) => (i === 0 ? [html`${b}`] : [html`<span class="sv-dot" aria-hidden="true">·</span>`, html`${b}`]));

const machineBit = (s: ChromeSeaSession): Html => html`<span class="sv-machine">${machineIconHtml(s.machineIconKind, s.machineTitle, s.machine)}<span>${s.machine}</span></span>`;

// ── Tier 1: Live now, and the Harbor right under it ─────────────────────────

function summaryStrip(sea: ChromeSeaSnapshot): Html {
  const c = seaCounts(sea);
  const cell = (key: string, label: string, n: number, unit: string, dot: string) =>
    html`<div class="${cls("sv-stat", `is-${key}`)}" title="${n} ${unit}"><span class="${cls("sdot", dot, "static")}" aria-hidden="true"></span><span class="sv-stat-l">${label}</span><b class="sv-stat-n tnum">${n}</b><span class="sv-stat-u">${unit}</span></div>`;
  const sessions = (n: number) => (n === 1 ? "session" : "sessions");
  return html`<div class="sv-summary" role="group" aria-label="Sea summary">${cell("waiting", "Waiting", c.waiting, sessions(c.waiting), c.waiting > 0 ? "attn" : "none")}${cell("sailing", "Sailing", c.sailing, sessions(c.sailing), "sailing")}${cell(
    "harbor",
    "Harbor",
    c.harbor,
    sessions(c.harbor),
    "anchored",
  )}${cell("shipped", "Shipped", c.shipped, c.shipped === 1 ? "ticket today" : "tickets today", "done")}</div>`;
}

function liveRow(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html {
  const waits = waitsOnHim(s);
  const lineage = lineageBadgesHtml({ kind: s.lineageKind, label: s.lineageLabel, orchestratorGone: s.orchestratorGone });
  return html`<article class="${cls("sv-live", s.key === ctx.attachedKey && "is-attached")}" data-state="${s.status}" data-tone="${waits ? "attn" : s.status === "quiet" ? "quiet" : "sail"}" data-sv-key="${s.key}">
  ${vessel(s, "live")}
  <div class="sv-live-body">
    <p class="sv-live-title">${s.role === "orchestrator" && html`<span class="pill-orch">ORCH</span> `}${s.name}</p>
    <p class="sv-live-status"><b class="${cls("live-word", waits && "attn")}">${capital(WORDS[s.status].text)}</b>${s.message && html` <span class="sv-dot" aria-hidden="true">·</span> <span class="ctx-msg">${s.message}</span>`}</p>
    <p class="sv-live-meta">${dotted([projectPicker(s, sea, ctx), ticketLink(s), machineBit(s), s.ageLabel && html`<span class="tnum" title="${s.turns !== null ? `turn ${s.turns} · ` : ""}in this state for ${s.ageLabel}">${s.ageLabel}</span>`])}${lineage}${tabPill(ctx.openTabs.bySession.get(s.key) ?? [], s.name)}</p>
  </div>
  <div class="sv-act">${attachControl(s, ctx)}</div>
</article>`;
}

const ANCHOR_ICON = html`<svg class="harbor-ico" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="3.2" r="1.7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 5v8.5M5 7h6M3.2 10.2a4.8 4.8 0 0 0 9.6 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

const CARET = html`<span class="sv-caret" aria-hidden="true"><svg viewBox="0 0 12 12" width="12" height="12"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></span>`;

function harborRow(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html {
  const word = s.outOfReach ? "Out of reach" : capital(WORDS[s.status].text);
  const lineage = lineageBadgesHtml({ kind: s.lineageKind, label: s.lineageLabel, orchestratorGone: s.orchestratorGone });
  return html`<div class="${cls("sv-harbor-row", s.key === ctx.attachedKey && "is-attached", s.outOfReach && "is-far")}" data-sv-key="${s.key}">${vessel(s, "harbor")}<div class="sv-hb-body">
    <p class="sv-hb-title">${s.role === "orchestrator" && html`<span class="pill-orch">ORCH</span> `}${s.name}</p>
    <p class="sv-hb-meta">${dotted([html`<b class="hb-word">${word}</b>`, projectPicker(s, sea, ctx), ticketLink(s), machineBit(s), s.ageLabel && html`<span class="tnum">${s.ageLabel}</span>`])}${lineage}${tabPill(ctx.openTabs.bySession.get(s.key) ?? [], s.name)}</p>
  </div><div class="sv-act">${attachControl(s, ctx)}</div></div>`;
}

function liveTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html {
  const c = seaCounts(sea);
  const meta = [c.waiting > 0 && html`<span class="lc-attn">${c.waiting} waiting</span>`, c.sailing > 0 && html`<span class="lc-sail">${c.sailing} sailing</span>`];
  return html`<details class="sv-tier sv-tier-live" data-sv-live${ctx.liveOpen ? html` open` : null}>
  <summary class="sv-tier-h"><h2>Live now</h2><span class="sv-tier-meta">${meta.some(Boolean) ? dotted(meta) : "none"}</span>${CARET}</summary>
  ${
    sea.liveNow.length > 0
      ? html`<div class="sv-live-list">${sea.liveNow.map((s) => liveRow(s, sea, ctx))}</div>`
      : html`<p class="sv-quiet">No agent is working right now.</p>`
  }
</details>`;
}

function harborTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (sea.harbor.length === 0) return null;
  const { harbor, unavailable } = seaCounts(sea);
  return html`<details class="sv-tier sv-tier-harbor" data-sv-harbor${ctx.harborOpen ? html` open` : null}>
  <summary class="sv-tier-h">${ANCHOR_ICON}<h3>Harbor</h3><span class="sv-tier-meta">${plural(harbor, "session")}${unavailable > 0 && ` · ${unavailable} unavailable`}</span>${CARET}</summary>
  <div class="sv-harbor-list">${sea.harbor.map((s) => harborRow(s, sea, ctx))}</div>
</details>`;
}

// ── Tier 2: the portfolio ───────────────────────────────────────────────────

/** The counts a card shows, in the order he acts on them; a zero is muted so the live ones scan first. */
const CARD_COUNTS: readonly { key: keyof ChromeTicketCounts & ("blocked" | "doing" | "review" | "queued"); label: string }[] = [
  { key: "blocked", label: "Blocked" },
  { key: "doing", label: "Doing" },
  { key: "review", label: "Review" },
  { key: "queued", label: "Queued" },
];

const FLAG = html`<svg class="flag-ico" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 11V1.5h6.5L8 4l1.5 2.5H3" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;
const CHEVRON = html`<span class="proj-chev" aria-hidden="true">›</span>`;
const FOLDER = html`<svg class="folder-ico" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1.5 3.5h4.5l1.5 1.5h7v8H1.5z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;

function projectCard(p: ChromeSeaProject, ctx: SeaViewContext): Html {
  const counts = portfolioCounts(p.counts);
  const top = p.activeTickets[0] ?? null;
  const proposed = p.agentInboxCount ?? 0;
  return html`<article class="proj-card" data-route-key="${p.key}">
  <h3 class="proj-name"><button type="button" data-sv-project="${p.name}" title="Open ${p.name}'s tickets">${p.name}</button></h3>
  <div class="proj-counts">${CARD_COUNTS.map(
    (c) =>
      html`<button type="button" class="${cls("pcount", `is-${c.key}`, counts[c.key] === 0 && "is-zero")}" data-sv-project="${p.name}" data-sv-filter="${c.key}" title="${p.name}: ${plural(counts[c.key], `${c.label.toLowerCase()} ticket`)}">${c.label} <b class="tnum">${counts[c.key]}</b></button>`,
  )}</div>
  <span class="proj-badges">${tabPill(projectCardTabs(ctx.openTabs, p), p.name)}${
    proposed > 0 && html`<span class="sv-proposed-pill" data-project-proposed title="Agent-proposed tickets waiting in Inbox">${proposed} proposed</span>`
  }${
    p.threadCount > 0 &&
    html`<button type="button" class="${cls("badge-threads", p.readyThreadCount > 0 && "has-ready")}" data-sv-project="${p.name}" title="Annotation threads on ${p.name}'s tickets">${plural(p.threadCount, "thread")}${p.readyThreadCount > 0 ? ` · ${p.readyThreadCount} ready` : ""}</button>`
  }${
    counts.doneToday > 0 && html`<button type="button" class="proj-shipped" data-sv-project="${p.name}" data-sv-filter="done-today">${counts.doneToday} shipped today</button>`
  }<button type="button" class="proj-go" data-sv-project="${p.name}" aria-label="Open ${p.name}">${CHEVRON}</button></span>
  ${
    top &&
    html`<button type="button" class="proj-top" data-sv-ticket="${top.slug}" data-status="${top.status}" title="${top.slug} · ${top.title}">${FLAG}<code class="proj-top-slug">${top.slug}</code><span class="proj-top-title">${top.title}</span>${
      top.waiting > 0 && html`<span class="ptix-buoy" title="${plural(top.waiting, "thing")} waiting, no agent on it">${top.waiting} waiting</span>`
    }</button>`
  }
</article>`;
}

/** A registered project with no ticket on the route: a quiet row, still a way into its tickets. */
const quietProject = (name: string): Html =>
  html`<button type="button" class="proj-quiet" data-sv-project="${name}" title="Open ${name}'s tickets">${FOLDER}<span class="proj-quiet-name">${name}</span><span class="proj-quiet-meta">No open tickets</span>${CHEVRON}</button>`;

function projectsTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  const carded = new Set(sea.projects.map((p) => p.name));
  const quiet = sea.availableProjects.filter((name) => !carded.has(name)).sort((a, b) => a.localeCompare(b));
  if (sea.projects.length + quiet.length === 0) return null;
  const groupable = groupableTabCount(ctx.openTabs) >= 2;
  return html`<section class="sv-tier sv-tier-projects" aria-label="Projects">
  <div class="sv-tier-h"><h2>Projects</h2><span class="sv-tier-meta">${plural(sea.projects.length + quiet.length, "project")}</span>${
    groupable && html`<button type="button" class="sv-group" data-sv-group title="Group open Chrome tabs by cuddy project">Group tabs</button>`
  }</div>
  <div class="proj-grid">${sea.projects.map((p) => projectCard(p, ctx))}${quiet.length > 0 && html`<div class="proj-quiet-list">${quiet.map(quietProject)}</div>`}</div>
</section>`;
}

/** The overview's markup for a snapshot (or its empty states). */
export function seaViewHtml(sea: ChromeSeaSnapshot | null, ctx: SeaViewContext): string {
  if (!sea) {
    return html`<p class="sv-empty">${ctx.connected ? "Waiting for the hub's sea…" : "Connect to cuddy serve in Settings (⚙) to see the sea."}</p>`.text;
  }
  const projects = projectsTier(sea, ctx);
  const sessions = sea.liveNow.length + sea.harbor.length > 0;
  return html`${SYMBOLS}${summaryStrip(sea)}${!ctx.connected && html`<p class="sv-stale">Offline: showing the sea as it was last seen.</p>`}${
    !sessions && !projects
      ? html`<p class="sv-empty">Nothing at sea. A project appears once it has an open ticket or a live agent.</p>`
      : html`<div class="sv-tier1">${liveTier(sea, ctx)}${harborTier(sea, ctx)}</div>${projects && html`<hr class="sv-break" />${projects}`}`
  }`.text;
}
