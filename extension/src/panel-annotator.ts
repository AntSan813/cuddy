/**
 * The Side Panel annotating itself: a developer switch in
 * Settings turns on an inspector over the panel's own document. Hovering
 * outlines an element and names it; clicking opens a comment box beside it;
 * sending files a pending annotation with the element's selector, bounds,
 * styles and HTML (dom-extract.ts, the same extraction the page picker uses),
 * for the agent it goes to to triage, through the background's feedback path.
 *
 * The pure helpers at the top are shared with the background worker; the
 * controller below them touches only the document it is given.
 */
import { isLocalOrLanUrl, type ChromeSessionSummary, type ElementRect } from "../../src/core/chrome-protocol";
import { extractElementTarget, rectOfElement } from "./dom-extract";
import type { AnnotationSendResponse, PanelAnnotationDraft } from "./messages";
import { captureSidePanelPng, type PanelCaptureResult } from "./panel-capture";
import { isPlainShellSession, sessionTitle } from "./session-format";

/** The project whose agents panel annotations go to first: the panel is cuddy's own UI. */
export const PANEL_HOME_PROJECT = "cuddy";

/** Where a panel annotation is pinned: a local hub path no real page shares, so its pin never lands on the Deck. */
export const PANEL_PAGE_PATH = "/cuddy-sidepanel/";

export function panelPageUrl(hubOrigin: string, view: string): string {
  const slug = view.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "panel";
  return `${hubOrigin.replace(/\/+$/, "")}${PANEL_PAGE_PATH}${slug}`;
}

/** What a panel annotation is on: the panel view its page names, and that as a badge. */
export interface PanelAnnotationPage {
  view: string;
  label: string;
}

/**
 * The panel view a page URL names when it is a panel annotation's
 * (panelPageUrl: the hub's local `/cuddy-sidepanel/<view>`); null for any
 * other page, which a browser tab can open and Locate as usual.
 */
export function parsePanelAnnotationPage(pageUrl: string | null | undefined): PanelAnnotationPage | null {
  if (!pageUrl || !isLocalOrLanUrl(pageUrl)) return null;
  const { pathname } = new URL(pageUrl);
  if (!pathname.startsWith(PANEL_PAGE_PATH)) return null;
  const view = pathname.slice(PANEL_PAGE_PATH.length);
  return /^[a-z0-9-]+$/.test(view) ? { view, label: `Side Panel · ${view}` } : null;
}

/** The longest excerpt of an annotated element's text a target card shows. */
const PANEL_TARGET_TEXT_MAX = 140;

/** An element's text as a target card quotes it: on one line, clipped with an ellipsis. */
export function panelTargetExcerpt(text: string | null | undefined, max = PANEL_TARGET_TEXT_MAX): string | null {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The card that says what a panel annotation is on, where a page's would
 * show its screenshots (Chrome can't capture the side panel): its view, its
 * selector and its text, all as text, never HTML, and Locate in panel.
 */
export function buildPanelTargetCard(
  doc: Document,
  page: PanelAnnotationPage,
  target: { selector: string | null; targetText: string | null },
  onLocate: () => void,
): HTMLDivElement {
  const card = doc.createElement("div");
  card.className = "panel-target";
  card.dataset.panelTarget = page.view;
  const head = doc.createElement("div");
  head.className = "panel-target-head";
  const badge = doc.createElement("span");
  badge.className = "panel-target-badge";
  badge.textContent = page.label;
  badge.title = "Annotated inside the cuddy Side Panel";
  const locate = doc.createElement("button");
  locate.type = "button";
  locate.className = "btn xs ghost panel-target-locate";
  locate.dataset.panelPinLocate = page.view;
  locate.textContent = "Locate in panel";
  locate.title = `Show it in the panel's ${page.view} view`;
  locate.disabled = !target.selector;
  locate.addEventListener("click", (e) => {
    e.stopPropagation();
    onLocate();
  });
  head.append(badge, locate);
  card.appendChild(head);
  if (target.selector) {
    const sel = doc.createElement("code");
    sel.className = "panel-target-sel";
    sel.textContent = target.selector;
    sel.title = target.selector;
    card.appendChild(sel);
  }
  const excerpt = panelTargetExcerpt(target.targetText);
  if (excerpt) {
    const text = doc.createElement("div");
    text.className = "panel-target-text";
    text.textContent = `“${excerpt}”`;
    card.appendChild(text);
  }
  return card;
}

/** How long a located panel element keeps its highlight. */
export const PANEL_LOCATE_FLASH_MS = 1_600;

/**
 * The element `selector` names in the panel's document, when it shows now:
 * null for a selector the document can't parse, one that matches nothing,
 * an element that takes no space or is hidden/inert (e.g. a closed view or
 * file drawer), or the annotator's own. Accepts any Element (HTML or SVG).
 */
export function findPanelTarget(doc: Document, selector: string): Element | null {
  let el: Element | null;
  try {
    el = doc.querySelector(selector);
  } catch {
    return null;
  }
  const win = doc.defaultView ?? window;
  if (!(el instanceof win.Element) || el.closest(`[${OWN_ATTR}]`) || el.closest("[inert]")) return null;
  if (el.getClientRects().length === 0) return null;
  if (win.getComputedStyle) {
    const own = win.getComputedStyle(el);
    if (own.display === "none" || own.visibility === "hidden" || own.visibility === "collapse") return null;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const op = win.getComputedStyle(cur).opacity;
      if (op !== "" && op !== undefined && Number(op) === 0) return null;
    }
  }
  return el;
}

/** The comment as the agent reads it: his words, where they came from, and an honest fallback note only when screenshot capture was unavailable. */
export function panelAnnotationMessage(
  note: string,
  view: string,
  opts?: { hasScreenshot?: boolean; screenshotWarning?: string | null },
): string {
  const warning = opts?.screenshotWarning?.trim() || null;
  if (opts?.hasScreenshot) {
    return warning
      ? `${note.trim()}\n\n(Annotated inside the cuddy Chrome Side Panel, ${view} view; screenshot warning: ${warning}; the panel's source is extension/src/.)`
      : `${note.trim()}\n\n(Annotated inside the cuddy Chrome Side Panel, ${view} view; the panel's source is extension/src/.)`;
  }
  const reason = warning
    ? `No screenshot (${warning})`
    : "No screenshot: Chrome's captureVisibleTab can't capture an extension's side panel";
  return `${note.trim()}\n\n(Annotated inside the cuddy Chrome Side Panel, ${view} view. ${reason}, so work from the element's selector, bounds, computed styles and HTML in the brief; the panel's source is extension/src/.)`;
}

/** Sessions a panel annotation can go to: AI agents whose terminal takes prompts. */
export function panelAnnotationTargets(sessions: readonly ChromeSessionSummary[]): ChromeSessionSummary[] {
  return sessions.filter((s) => s.controllable && !isPlainShellSession(s) && s.role !== "host-auth");
}

/**
 * Who a panel annotation goes to unless he picks another: the chosen
 * session when it works on cuddy, else cuddy's orchestrator, else any cuddy
 * agent, else the chosen session, else the first agent; null when none.
 */
export function pickPanelAnnotationTarget(sessions: readonly ChromeSessionSummary[], chosenKey: string | null): string | null {
  const targets = panelAnnotationTargets(sessions);
  const onHome = targets.filter((s) => s.project === PANEL_HOME_PROJECT);
  const chosen = targets.find((s) => s.key === chosenKey) ?? null;
  return (
    (chosen && chosen.project === PANEL_HOME_PROJECT ? chosen : null) ??
    onHome.find((s) => s.role === "orchestrator") ??
    onHome[0] ??
    chosen ??
    targets[0] ??
    null
  )?.key ?? null;
}

/** Where the comment box sits: below the element when it fits, else above, always inside the viewport. */
export function placePanelPopover(
  target: ElementRect,
  box: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const maxX = Math.max(margin, viewport.width - box.width - margin);
  const maxY = Math.max(margin, viewport.height - box.height - margin);
  const x = Math.min(Math.max(margin, target.x), maxX);
  const below = target.y + target.height + margin;
  const above = target.y - box.height - margin;
  const y = below + box.height <= viewport.height - margin ? below : above >= margin ? above : maxY;
  return { x, y: Math.min(Math.max(margin, y), maxY) };
}

// ── The inspector ───────────────────────────────────────────────────────────

/** Marks the annotator's own nodes, which it never outlines or lets through. */
const OWN_ATTR = "data-cuddy-pa";

export interface PanelAnnotatorDeps {
  doc: Document;
  /** The panel view showing now ("terminal", "threads", "sea", "settings"). */
  currentView: () => string;
  sessions: () => readonly ChromeSessionSummary[];
  chosenSessionKey: () => string | null;
  send: (sessionKey: string, draft: PanelAnnotationDraft) => Promise<AnnotationSendResponse>;
  toast: (tone: "info" | "warn" | "error", message: string) => void;
  /** Told whenever the inspector turns on or off, so the panel can show it. */
  onActiveChange?: (active: boolean) => void;
  /** Override for DOM → PNG capture (defaults to captureSidePanelPng). */
  capture?: (doc: Document, win: Window) => Promise<PanelCaptureResult>;
}

export interface PanelAnnotator {
  start(): void;
  stop(): void;
  isActive(): boolean;
}

const tagLabel = (el: Element): string => {
  const tag = el.tagName.toLowerCase();
  const cls = Array.from(el.classList).find((c) => !c.startsWith("__cuddy"));
  return cls ? `${tag}.${cls}` : tag;
};

export function createPanelAnnotator(deps: PanelAnnotatorDeps): PanelAnnotator {
  const { doc } = deps;
  const win = doc.defaultView ?? window;
  let active = false;
  let picked: Element | null = null;
  let sending = false;
  let submitGen = 0;

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] => {
    const el = doc.createElement(tag);
    el.className = className;
    el.setAttribute(OWN_ATTR, "");
    return el;
  };

  const DEFAULT_BANNER = "Annotating the panel · click an element · Esc to exit";
  const layer = make("div", "__cuddy-pa-layer");
  const box = make("div", "__cuddy-pa-box");
  const banner = make("div", "__cuddy-pa-banner");
  banner.textContent = DEFAULT_BANNER;
  layer.append(box, banner);

  const pop = make("form", "__cuddy-pa-pop");
  pop.setAttribute("aria-label", "Annotate this panel element");
  const popHead = make("div", "__cuddy-pa-pop-head");
  const popTag = make("span", "__cuddy-pa-pop-tag");
  const popSel = make("span", "__cuddy-pa-pop-sel");
  popHead.append(popTag, popSel);
  const popText = make("textarea", "__cuddy-pa-pop-text");
  popText.rows = 3;
  popText.placeholder = "What should change here?";
  const popRow = make("div", "__cuddy-pa-pop-row");
  const popTo = make("select", "__cuddy-pa-pop-to");
  popTo.setAttribute("aria-label", "Send to session");
  const popCancel = make("button", "__cuddy-pa-pop-cancel");
  popCancel.type = "button";
  popCancel.textContent = "Cancel";
  const popSend = make("button", "__cuddy-pa-pop-send");
  popSend.type = "submit";
  popSend.textContent = "Send";
  popRow.append(popTo, popCancel, popSend);
  const popHint = make("div", "__cuddy-pa-pop-hint");
  popHint.textContent = "⌘/Ctrl+Enter to send · Esc to exit";
  const popErr = make("div", "__cuddy-pa-pop-err");
  popErr.hidden = true;
  pop.append(popHead, popText, popRow, popErr, popHint);

  const isOwn = (node: EventTarget | null): boolean => node instanceof win.Element && node.closest(`[${OWN_ATTR}]`) !== null;

  const outline = (el: Element | null) => {
    if (!el) {
      box.hidden = true;
      banner.textContent = DEFAULT_BANNER;
      return;
    }
    const r = rectOfElement(el);
    box.hidden = false;
    Object.assign(box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
    banner.textContent = `${tagLabel(el)} · ${r.width}×${r.height} · click to comment · Esc to exit`;
  };

  const fillTargets = () => {
    const targets = panelAnnotationTargets(deps.sessions());
    const preferred = pickPanelAnnotationTarget(deps.sessions(), deps.chosenSessionKey());
    popTo.innerHTML = "";
    for (const s of targets) {
      const opt = doc.createElement("option");
      opt.value = s.key;
      opt.textContent = `→ ${sessionTitle(s)}${s.project ? ` · ${s.project}` : ""}`;
      opt.selected = s.key === preferred;
      popTo.appendChild(opt);
    }
    if (targets.length === 0) {
      const opt = doc.createElement("option");
      opt.value = "";
      opt.textContent = "No agent session to send to";
      popTo.appendChild(opt);
    }
    popSend.disabled = targets.length === 0;
  };

  const openPopover = (el: Element) => {
    picked = el;
    outline(el);
    popTag.textContent = tagLabel(el);
    const target = extractElementTarget(el, win);
    popSel.textContent = target.selector;
    popSel.title = target.selector;
    popErr.hidden = true;
    popText.value = "";
    fillTargets();
    pop.hidden = false;
    const at = placePanelPopover(target.rect, { width: pop.offsetWidth, height: pop.offsetHeight }, { width: win.innerWidth, height: win.innerHeight });
    Object.assign(pop.style, { left: `${at.x}px`, top: `${at.y}px` });
    popText.focus();
  };

  const closePopover = () => {
    submitGen++;
    picked = null;
    pop.hidden = true;
    sending = false;
    popSend.disabled = false;
    popSend.textContent = "Send";
    popCancel.disabled = false;
  };

  const submit = async () => {
    if (!picked || sending) return;
    const note = popText.value.trim();
    const sessionKey = popTo.value;
    if (!note) {
      popErr.hidden = false;
      popErr.textContent = "Write a comment before sending.";
      popText.focus();
      return;
    }
    if (!sessionKey) return;
    const gen = ++submitGen;
    sending = true;
    popSend.disabled = true;
    popSend.textContent = "Sending…";
    popCancel.disabled = true;
    const element = extractElementTarget(picked, win);
    const viewport = { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1 };
    const view = deps.currentView();

    // Hide the annotator overlay & composer for one frame so the captured PNG shows the real Side Panel UI.
    const captureFn = deps.capture ?? captureSidePanelPng;
    let captured: PanelCaptureResult = { ok: false, reason: "Capture cancelled." };
    layer.hidden = true;
    pop.hidden = true;
    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(fallback);
          resolve();
        };
        const fallback = setTimeout(done, 50);
        if (typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(done);
        else done();
      });
      if (!active || gen !== submitGen) return;
      captured = await captureFn(doc, win);
    } catch (err) {
      captured = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (gen === submitGen || !sending) layer.hidden = false;
      if (active && gen === submitGen && picked) pop.hidden = false;
    }
    if (!active || gen !== submitGen) return;

    const draft: PanelAnnotationDraft = {
      view,
      note,
      element,
      viewport,
      panelPngDataUrl: captured.ok ? captured.dataUrl : null,
      ...(captured.ok ? { panelPngScale: captured.scale } : { captureWarning: captured.reason }),
    };
    let res: AnnotationSendResponse;
    try {
      res = await deps.send(sessionKey, draft);
    } catch (err) {
      if (!active || gen !== submitGen) return;
      sending = false;
      popSend.disabled = false;
      popSend.textContent = "Send";
      popCancel.disabled = false;
      if (picked) pop.hidden = false;
      const msg = (err instanceof Error ? err.message : String(err)) || "Couldn't send the note.";
      popErr.hidden = false;
      popErr.textContent = msg;
      deps.toast("error", msg);
      return;
    }
    if (!active || gen !== submitGen) return;
    if (res.ok) {
      const annotation = res.annotationIds?.[0];
      const suffix = annotation ? ` · ${annotation}` : "";
      if (res.status === "queued") deps.toast("warn", res.message ?? "Panel note saved & queued behind a prompt.");
      else if (res.screenshotWarning) {
        deps.toast(
          "warn",
          res.screenshotAttached
            ? `Panel note sent with screenshot warning (${res.screenshotWarning})${suffix}.`
            : `Panel note sent without screenshot (${res.screenshotWarning})${suffix}.`,
        );
      } else deps.toast("info", `Panel note sent for triage${suffix}.`);
      stop();
      return;
    }
    sending = false;
    popSend.disabled = false;
    popSend.textContent = "Send";
    popCancel.disabled = false;
    popErr.hidden = false;
    popErr.textContent = res.message ?? "Couldn't send the note.";
  };

  const onMove = (e: MouseEvent) => {
    if (sending || picked || isOwn(e.target)) return;
    outline(e.target instanceof win.Element ? e.target : null);
  };

  // While inspecting, the panel's own controls stay still: presses on them pick instead of acting.
  const onPress = (e: Event) => {
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onClick = (e: MouseEvent) => {
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (sending) return;
    if (!e.isTrusted || !(e.target instanceof win.Element)) return;
    openPopover(e.target);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stop();
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && picked && !sending && e.isTrusted) {
      e.preventDefault();
      void submit();
    }
  };

  const onScroll = () => {
    if (sending) return;
    if (picked) outline(picked);
    else outline(null);
  };

  pop.addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.isTrusted) void submit();
  });
  popCancel.addEventListener("click", () => {
    if (sending) return;
    closePopover();
    outline(null);
  });

  const LISTENERS: [string, EventListener][] = [
    ["mousemove", onMove as EventListener],
    ["mousedown", onPress],
    ["pointerdown", onPress],
    ["mouseup", onPress],
    ["dblclick", onPress],
    ["contextmenu", onPress],
    ["click", onClick as EventListener],
    ["keydown", onKey as EventListener],
    ["scroll", onScroll],
  ];

  function start(): void {
    if (active) return;
    active = true;
    submitGen++;
    layer.hidden = false;
    closePopover();
    outline(null);
    doc.body.append(layer, pop);
    doc.documentElement.classList.add("__cuddy-pa-on");
    for (const [type, fn] of LISTENERS) doc.addEventListener(type, fn, true);
    deps.onActiveChange?.(true);
  }

  function stop(): void {
    if (!active) return;
    active = false;
    submitGen++;
    layer.hidden = false;
    closePopover();
    for (const [type, fn] of LISTENERS) doc.removeEventListener(type, fn, true);
    layer.remove();
    pop.remove();
    doc.documentElement.classList.remove("__cuddy-pa-on");
    deps.onActiveChange?.(false);
  }

  return { start, stop, isActive: () => active };
}
