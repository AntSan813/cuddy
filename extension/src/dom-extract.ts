/**
 * Pure browser DOM inspection helpers shared by the content script picker and
 * `browser_snapshot` (run in the agent's isolated world, `agent-page.ts`).
 * Kept dependency-free so unit tests can exercise them directly against
 * synthetic DOMs.
 */
import type {
  DomHeading,
  DomInteractiveElement,
  DomSnapshot,
  ElementRect,
  ElementTarget,
} from "../../src/core/chrome-protocol";

const PICKED_STYLE_PROPS = [
  "display",
  "position",
  "width",
  "height",
  "padding",
  "margin",
  "gap",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "color",
  "backgroundColor",
  "border",
  "borderRadius",
] as const;

const MAX_HTML_LEN = 900;
const MAX_TEXT_LEN = 260;
const MAX_PREVIEW_TEXT = 4_000;
const MAX_LABEL_LEN = 100;
const MAX_VALUE_LEN = 200;

/**
 * Set on an element inside each of cuddy's own closed shadow roots (the
 * annotation canvas, the agent overlay): a page can rename their hosts, but it
 * can't reach in to remove this, so a snapshot can always tell cuddy's UI apart.
 */
export const CUDDY_UI_MARKER = "data-cuddy-ui";

/** The annotation canvas's host (content.ts). */
export const CANVAS_HOST_ID = "__cuddy-canvas-root";
/** The agent overlay's host (agent-overlay.ts): on the page while an agent controls the tab. */
export const AGENT_HOST_ID = "__cuddy-agent-root";

/** cuddy's own overlay hosts: never listed, never targeted. */
export const CUDDY_HOST_IDS = [CANVAS_HOST_ID, AGENT_HOST_ID] as const;

export function isCuddyHost(el: Element): boolean {
  return (CUDDY_HOST_IDS as readonly string[]).includes(el.id);
}

/** Controls an agent can click, type into, or open. */
const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "summary",
  ...[
    "button",
    "link",
    "tab",
    "checkbox",
    "radio",
    "switch",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "combobox",
    "textbox",
    "searchbox",
    "slider",
  ].map((r) => `[role='${r}']`),
  "[contenteditable='']",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
  "[aria-haspopup]:not([aria-haspopup='false'])",
  "[tabindex]:not([tabindex='-1'])",
  "[onclick]",
].join(", ");

function cssEscapeSimple(ident: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(ident);
  }
  return ident.replace(/([^\w-])/g, "\\$1");
}

function stableClasses(el: Element): string[] {
  return Array.from(el.classList).filter((c) => c.length > 0 && c.length <= 48 && !c.startsWith("__cuddy"));
}

/** Build a compact, readable, unique CSS selector for `el`. */
export function buildCssSelector(el: Element, doc: Document = el.ownerDocument): string {
  if (el.id) {
    const byId = `#${cssEscapeSimple(el.id)}`;
    try {
      if (doc.querySelectorAll(byId).length === 1) return byId;
    } catch {
      // Fall through to path builder.
    }
  }

  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() !== "html") {
    const tag = cur.tagName.toLowerCase();
    if (cur.id) {
      const anchored = `#${cssEscapeSimple(cur.id)}`;
      parts.unshift(anchored);
      const candidate = parts.join(" > ");
      try {
        if (doc.querySelectorAll(candidate).length === 1) return candidate;
      } catch {
        // Continue climbing.
      }
      break;
    }

    const classes = stableClasses(cur).slice(0, 3);
    let seg = tag + classes.map((c) => `.${cssEscapeSimple(c)}`).join("");
    const parent: Element | null = cur.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter((ch) => ch.tagName === cur!.tagName);
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(cur) + 1;
        seg += `:nth-of-type(${idx})`;
      }
    }
    parts.unshift(seg);
    const candidate = parts.join(" > ");
    try {
      if (doc.querySelectorAll(candidate).length === 1) return candidate;
    } catch {
      // Continue climbing.
    }
    if (tag === "body" || parts.length >= 6) break;
    cur = parent;
  }
  return parts.join(" > ") || el.tagName.toLowerCase();
}

/** Opportunistically read up to 5 React component names from an element's fiber chain (if running in React). */
export function extractReactComponents(el: Element): string[] {
  const record = el as unknown as Record<string, unknown>;
  const fiberKey = Object.keys(record).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
  if (!fiberKey) return [];
  const names: string[] = [];
  let fiber = record[fiberKey] as { type?: unknown; return?: unknown } | null | undefined;
  let hops = 0;
  while (fiber && hops < 40 && names.length < 5) {
    hops++;
    const t = fiber.type as { displayName?: string; name?: string; render?: { displayName?: string; name?: string } } | string | null | undefined;
    if (t && typeof t !== "string") {
      const name = t.displayName || t.name || t.render?.displayName || t.render?.name;
      if (name && /^[A-Z]/.test(name) && !names.includes(name)) {
        names.push(name);
      }
    }
    fiber = fiber.return as { type?: unknown; return?: unknown } | null | undefined;
  }
  return names.reverse();
}

/** Trim `outerHTML` cleanly, stripping giant inline SVG path payloads and data URIs. */
export function compactOuterHtml(el: Element, maxLen = MAX_HTML_LEN): string {
  const raw = (el.outerHTML || "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "<svg>…</svg>")
    .replace(/data:[^"'\s)]+/gi, "data:…")
    .replace(/\s+/g, " ")
    .trim();
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`;
}

export function rectOfElement(el: Element): ElementRect {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

export function unionRect(rects: readonly ElementRect[]): ElementRect {
  if (rects.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(0, Math.round(maxX - minX)),
    height: Math.max(0, Math.round(maxY - minY)),
  };
}

export function rectsIntersect(a: ElementRect, b: ElementRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function intersectRect(a: ElementRect, b: ElementRect): ElementRect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

/**
 * The part of `el` that actually paints, or null when none does: it or an
 * ancestor is `display: none`, `opacity: 0` or `[hidden]`, it is
 * `visibility: hidden`/`collapse`, it sits in a closed `<details>` outside that
 * `<summary>`, or an `overflow` ancestor clips it to nothing. A folded form
 * still has a layout box, so a region drag would otherwise pick up fields the
 * user never saw.
 */
export function visibleRectOf(el: Element, win: Window = window): ElementRect | null {
  const own = win.getComputedStyle(el);
  if (own.visibility === "hidden" || own.visibility === "collapse") return null;
  let rect = rectOfElement(el);
  // A fixed element escapes its ancestors' overflow clip (transformed containing blocks aside).
  let clipped = true;
  let child: Element = el;
  for (let node: Element | null = el; node; child = node, node = node.parentElement) {
    if (node.hasAttribute("hidden")) return null;
    if (node !== el && node.tagName === "DETAILS" && !node.hasAttribute("open") && child.tagName !== "SUMMARY") return null;
    const cs = node === el ? own : win.getComputedStyle(node);
    if (cs.display === "none" || Number.parseFloat(cs.opacity) === 0) return null;
    // <html>/<body> overflow clips at the viewport, which the drag rect already is.
    const isRoot = node.parentElement === null || node.parentElement.parentElement === null;
    if (node !== el && clipped && !isRoot && (cs.overflowX !== "visible" || cs.overflowY !== "visible")) {
      rect = intersectRect(rect, rectOfElement(node));
    }
    if (cs.position === "fixed") clipped = false;
  }
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

export function extractElementTarget(el: Element, win: Window = window): ElementTarget {
  const cs = typeof win.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
  const computedStyles: Record<string, string> = {};
  if (cs) {
    for (const prop of PICKED_STYLE_PROPS) {
      const val = cs[prop];
      if (typeof val === "string" && val.trim() !== "") {
        computedStyles[prop] = val.trim();
      }
    }
  }
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LEN);
  const reactComponents = extractReactComponents(el);
  return {
    selector: buildCssSelector(el),
    tag: el.tagName.toLowerCase(),
    id: el.id || null,
    classes: stableClasses(el),
    role: el.getAttribute("role"),
    ariaLabel: el.getAttribute("aria-label") || el.getAttribute("title"),
    text,
    outerHtml: compactOuterHtml(el),
    rect: rectOfElement(el),
    computedStyles,
    ...(reactComponents.length > 0 ? { reactComponents } : {}),
  };
}

type FieldLike = Pick<Element, "tagName" | "getAttribute">;

/**
 * A field whose value cuddy never reads back to an agent (`password`), or
 * never types into either (`payment`: card number, security code, expiry).
 */
export function sensitiveFieldKind(el: FieldLike): "password" | "payment" | null {
  const tag = el.tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea") return null;
  if (tag === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "password") return "password";
  const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (autocomplete.some((token) => token.startsWith("cc-"))) return "payment";
  const naming = `${el.getAttribute("name") ?? ""} ${el.getAttribute("id") ?? ""}`;
  return /card.?num|cc.?(?:num|csc|cvc|cvv|exp)|credit.?card|\bcvc\b|\bcvv2?\b|\bcsc\b/i.test(naming) ? "payment" : null;
}

/** An element's accessible-ish name: what a person would call it, compact and single-line. */
export function elementLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const doc = el.ownerDocument;
  const labelledBy = (el.getAttribute("aria-labelledby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => doc.getElementById(id)?.textContent ?? "")
    .join(" ");
  const labels = (el as HTMLInputElement).labels;
  const fromLabel = labels && labels.length > 0 ? (labels[0].textContent ?? "") : "";
  const inputType = (el.getAttribute("type") ?? "").toLowerCase();
  const buttonValue = tag === "input" && /^(?:submit|button|reset)$/.test(inputType) ? (el as HTMLInputElement).value : "";
  // A field's text content is its default value (or a select's every option): never its name.
  const ownText = tag === "textarea" || tag === "select" || tag === "input" ? "" : (el.textContent ?? "");
  const raw =
    el.getAttribute("aria-label") ||
    labelledBy.trim() ||
    fromLabel.trim() ||
    el.getAttribute("placeholder") ||
    buttonValue ||
    el.getAttribute("title") ||
    ownText.trim() ||
    el.getAttribute("alt") ||
    el.getAttribute("name") ||
    "";
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LEN);
}

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number", "password"]);

/** Value fields for an editable control: its current value, or `redacted` for password and payment fields. */
function editableValue(el: Element): { value?: string; redacted?: true } {
  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    const select = el as HTMLSelectElement;
    const chosen = select.selectedIndex >= 0 ? select.options[select.selectedIndex] : null;
    return { value: (chosen?.textContent ?? select.value).replace(/\s+/g, " ").trim().slice(0, MAX_VALUE_LEN) };
  }
  const isTextInput = tag === "input" && TEXT_INPUT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase());
  if (!isTextInput && tag !== "textarea") return {};
  if (sensitiveFieldKind(el)) return { redacted: true };
  return { value: (el as HTMLInputElement).value.slice(0, MAX_VALUE_LEN) };
}

/**
 * What a snapshot lists for one control an agent may act on (the accessibility
 * tree picked it; its `ref` is the driver's to add): what it is, what it says,
 * its value unless that is secret, and where it is. Null for an element with
 * no box on screen, which an agent could not click anyway.
 */
export function describeInteractive(el: Element, role: string | null): Omit<DomInteractiveElement, "ref"> | null {
  const rect = rectOfElement(el);
  if (rect.width === 0 && rect.height === 0) return null;
  const tag = el.tagName.toLowerCase();
  const disabled = el.matches(":disabled") || el.getAttribute("aria-disabled") === "true";
  return {
    tag,
    role: role ?? el.getAttribute("role"),
    label: elementLabel(el),
    ...(tag === "input" ? { type: (el.getAttribute("type") ?? "text").toLowerCase() } : {}),
    ...editableValue(el),
    ...(disabled ? { disabled: true as const } : {}),
    selector: buildCssSelector(el, el.ownerDocument),
    rect,
  };
}

/** Whether a DOM element is one cuddy lists as a control: the fallback for accessibility roles that say nothing (`generic`). */
export function isInteractiveElement(el: Element): boolean {
  return el.matches(INTERACTIVE_SELECTOR);
}

/** A page's URL, title, viewport, headings, and text: everything `browser_snapshot` reports but its controls. */
export function collectPageSummary(
  doc: Document,
  win: Window,
  includeDom = true,
): Pick<DomSnapshot, "url" | "title" | "viewport" | "headings" | "textPreview"> {
  const base = {
    url: win.location.href,
    title: doc.title,
    viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1 },
  };
  if (!includeDom) return { ...base, headings: [], textPreview: "" };

  const headings: DomHeading[] = [];
  for (const h of Array.from(doc.querySelectorAll("h1, h2, h3, h4"))) {
    if (CUDDY_HOST_IDS.some((id) => h.closest(`#${id}`))) continue;
    const text = (h.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    headings.push({
      level: Number(h.tagName.slice(1)),
      text: text.slice(0, 140),
      selector: buildCssSelector(h, doc),
    });
    if (headings.length >= 40) break;
  }

  const textPreview = (doc.body?.innerText ?? doc.body?.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PREVIEW_TEXT);

  return { ...base, headings, textPreview };
}

/**
 * Viewport range for a pin's tip (its pointed bottom-left corner). The pill
 * blooms up and to the right of the tip — about 30px wide (36px for
 * two-digit numbers) and 24px tall — so the tip keeps that much room plus a
 * small margin from the right and top edges.
 */
export function pinTipBounds(viewport: { width: number; height: number }): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  const minX = 8;
  const minY = 28;
  return {
    minX,
    maxX: Math.max(minX, viewport.width - 42),
    minY,
    maxY: Math.max(minY, viewport.height - 8),
  };
}

/**
 * Resolve a page pin or thread badge's current viewport coordinates, anchored
 * at the target's top-right corner so the badge never covers the leading text
 * of left-aligned buttons, cards, and headings.
 * Prefers the live DOM element rect only when it has real painted area
 * (`width > 0 && height > 0`), falls back to document-space
 * `(docX + width - scrollX, docY - scrollY)` when collapsed/detached or for regions,
 * returns null when scrolled off-screen so badges never stick to edges, and
 * keeps visible edge-anchored badges (such as `(0, 0)` page containers) inside
 * `pinTipBounds` so the up-and-right pill is never half-clipped.
 */
export function resolvePinMarkerPosition(
  marker: { docX: number; docY: number; width?: number },
  scroll: { x: number; y: number },
  viewport: { width: number; height: number },
  liveRect: ElementRect | null = null,
): { x: number; y: number } | null {
  const hasLive = Boolean(liveRect && liveRect.width > 0 && liveRect.height > 0);
  const rawX = hasLive ? liveRect!.x + liveRect!.width : marker.docX + (marker.width ?? 0) - scroll.x;
  const rawY = hasLive ? liveRect!.y : marker.docY - scroll.y;
  const pad = 16;
  if (rawX < -pad || rawX > viewport.width + pad || rawY < -pad || rawY > viewport.height + pad) {
    return null;
  }
  const { minX, maxX, minY, maxY } = pinTipBounds(viewport);
  const x = Math.min(maxX, Math.max(minX, Math.round(rawX)));
  const y = Math.min(maxY, Math.max(minY, Math.round(rawY)));
  return { x, y };
}

// ── Element-gated pins: is a pin's element on the page as it is now? ────────
// A pin is drawn only on an element the page shows, never at the document position it had when
// pinned, which floats over whatever the page shows there now.

interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const edgesOf = ({ left, top, right, bottom }: Edges): Edges => ({ left, top, right, bottom });

/** What `a` and `b` share; null when that is nothing. */
function overlap(a: Edges | null, b: Edges): Edges | null {
  if (!a) return null;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

const rectOfEdges = (e: Edges): ElementRect => ({
  x: Math.round(e.left),
  y: Math.round(e.top),
  width: Math.round(e.right - e.left),
  height: Math.round(e.bottom - e.top),
});

type Axis = "x" | "y";
const AXES: readonly Axis[] = ["x", "y"];
const SIDES: Readonly<Record<Axis, readonly ["left" | "top", "right" | "bottom"]>> = { x: ["left", "right"], y: ["top", "bottom"] };

/** `e` cut to [lo, hi] on `axis`, the other axis as it is; null when nothing of it is left. */
function overlapOnAxis(e: Edges | null, axis: Axis, lo: number, hi: number): Edges | null {
  if (!e) return null;
  const [start, end] = SIDES[axis];
  const from = Math.max(e[start], lo);
  const to = Math.min(e[end], hi);
  return to > from ? { ...e, [start]: from, [end]: to } : null;
}

/** Paint containment (`contain: paint`, or `content` and `strict`, which include it) clips what an element holds to its box on both axes. */
const PAINT_CONTAIN = new Set(["paint", "content", "strict"]);
const paintContained = (style: CSSStyleDeclaration) => (style.contain ?? "").split(/\s+/).some((v) => PAINT_CONTAIN.has(v));

/**
 * How an element cuts off what it holds on one axis: not at all; for good
 * (`hidden`, `clip`, or paint containment), so what lies outside its box on
 * that axis is not shown; or within what a scroll of it reaches (`auto`,
 * `scroll`). Each axis on its own: `overflow-x: clip` hides nothing below it.
 */
function clipping(overflow: string, contained: boolean): "none" | "hidden" | "scroll" {
  if (overflow === "auto" || overflow === "scroll") return "scroll";
  if (overflow === "hidden" || overflow === "clip" || contained) return "hidden";
  return "none";
}

/**
 * Whether a scroll container's offsets on `axis` run from its end, negative
 * as it scrolls back: horizontally in a right-to-left box, and along the main
 * axis of a reversed flex box (each undoing the other). An offset already
 * past zero says so itself.
 */
function scrollsFromEnd(style: CSSStyleDeclaration, axis: Axis, offset: number): boolean {
  if (offset !== 0) return offset < 0;
  const flex = style.display === "flex" || style.display === "inline-flex";
  const reversed = flex && style.flexDirection === (axis === "x" ? "row-reverse" : "column-reverse");
  return (axis === "x" && style.direction === "rtl") !== reversed;
}

/**
 * The span on `axis`, in viewport pixels, that scrolling `scroller` can bring
 * into its `box`: its scrollable overflow, placed where its scroll offset has
 * it now. What lies outside it (left of an LTR box's start, past its
 * scrollWidth) no scroll ever shows. Measured against its border box, as
 * every clip here is; never less than that box, so a test DOM or engine
 * without scroll sizes reaches just the box.
 */
function scrollReach(scroller: Element, style: CSSStyleDeclaration, box: Edges, axis: Axis): [number, number] {
  const [start, end] = SIDES[axis];
  const offset = (axis === "x" ? scroller.scrollLeft : scroller.scrollTop) || 0;
  const extent = Math.max((axis === "x" ? scroller.scrollWidth : scroller.scrollHeight) || 0, box[end] - box[start]);
  const from = scrollsFromEnd(style, axis, offset) ? box[end] - offset - extent : box[start] - offset;
  return [from, from + extent];
}

/** Whether an element with this `position` is the containing block of its absolutely positioned descendants. */
const positioned = (position: string) => position === "relative" || position === "absolute" || position === "fixed" || position === "sticky";

/** Positioned outside the flow: such an element is cut off only from its containing block up. */
const outOfFlow = (position: string) => position === "absolute" || position === "fixed";

/** A computed value that is set: older engines and test DOMs leave a property they lack empty or undefined. */
const isSet = (value: string | undefined) => value !== undefined && value !== "" && value !== "none";
const CONTAINING_PROPERTIES = ["transform", "translate", "rotate", "scale", "perspective", "filter", "backdropFilter"] as const;
const CONTAINING_CONTAIN = new Set(["layout", "paint", "strict", "content"]);
const CONTAINING_WILL_CHANGE = new Set(["transform", "translate", "rotate", "scale", "perspective", "filter", "backdrop-filter", "contain"]);

/**
 * Whether an element with this computed style is the containing block of a
 * `fixed` or `absolute` descendant, and so the first ancestor whose overflow
 * can cut it off. For both: a transform (`transform`, `translate`, `rotate`,
 * `scale`), `perspective`, a `filter` or `backdrop-filter`, layout or paint
 * containment (`contain`, or `content-visibility` other than `visible`), or a
 * `will-change` naming any of those. For `absolute`, also any position but
 * `static`, or a `will-change` naming `position`.
 */
export function establishesContainingBlock(style: CSSStyleDeclaration, childPosition: string): boolean {
  const willChange = (style.willChange ?? "").split(",").map((v) => v.trim());
  if (childPosition === "absolute" && (positioned(style.position) || willChange.includes("position"))) return true;
  return (
    CONTAINING_PROPERTIES.some((name) => isSet(style[name])) ||
    (style.contain ?? "").split(/\s+/).some((v) => CONTAINING_CONTAIN.has(v)) ||
    style.contentVisibility === "auto" ||
    style.contentVisibility === "hidden" ||
    willChange.some((v) => CONTAINING_WILL_CHANGE.has(v))
  );
}

/** Painted at all: not `display: none` (itself or an ancestor), `visibility: hidden`, or `opacity: 0`. */
function rendered(el: Element, view: Window): boolean {
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const style = view.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && style.opacity !== "0";
}

/**
 * Whether the page covers `el` — as a modal's backdrop or a dialog over it
 * does — at each spot probed inside the part of it on screen: its centre and
 * its top corners, 4px in. Uncovered where the topmost element there is
 * `el`, inside it or holds it; cuddy's own hosts never count.
 */
function covered(el: Element, on: Edges, doc: Document): boolean {
  if (typeof doc.elementsFromPoint !== "function") return false;
  const inside = (value: number, lo: number, hi: number) => Math.min(Math.max(value, lo), Math.max(lo, hi - 1));
  const spots = [
    [(on.left + on.right) / 2, (on.top + on.bottom) / 2],
    [on.right - 4, on.top + 4],
    [on.left + 4, on.top + 4],
  ].map(([x, y]) => [inside(x!, on.left, on.right), inside(y!, on.top, on.bottom)] as const);
  return spots.every(([x, y]) => {
    const top = doc.elementsFromPoint(x, y).find((hit) => !CUDDY_HOST_IDS.some((id) => hit.closest(`#${id}`)));
    return top !== undefined && !el.contains(top) && !top.contains(el);
  });
}

type Exposure = { shown: false } | { shown: true; onScreen: ElementRect | null };

/**
 * Whether the page shows `el`, and where. Shown: laid out with a size, not
 * hidden by CSS, not cut off by an ancestor that hides its overflow or
 * contains its paint (one that transforms or contains it included), within
 * what its scroll containers' scrolling reaches, and not covered. Each axis
 * is clipped on its own. `onScreen` is the part on screen now — cut by every
 * ancestor that clips it and by the viewport — or null while it is a scroll
 * away: still on the page, so Locate can scroll to it, just not drawn.
 */
function exposure(el: Element, doc: Document): Exposure {
  const view = doc.defaultView;
  if (!el.isConnected || !view) return { shown: false };
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0 || !rendered(el, view)) return { shown: false };

  // `onScreen` is what paints now. `reach` is what scrolling could bring into view: once a scroll container
  // can bring it into its box on an axis, what is left to ask on that axis is whether the container's box is.
  let onScreen: Edges | null = edgesOf(r);
  let reach: Edges | null = edgesOf(r);
  // The position of the element whose containing block is still to be found: `el`, then each ancestor that clips for it.
  let position = view.getComputedStyle(el).position;
  for (let a = el.parentElement; a && reach; a = a.parentElement) {
    const style = view.getComputedStyle(a);
    // An absolutely or fixed positioned element escapes the overflow of ancestors below its containing block.
    if (outOfFlow(position) && !establishesContainingBlock(style, position)) continue;
    // <html> and <body> clip at the viewport, which is asked last.
    if (a !== doc.documentElement && a !== doc.body) {
      const contained = paintContained(style);
      const box = edgesOf(a.getBoundingClientRect());
      for (const axis of AXES) {
        const clips = clipping(axis === "x" ? style.overflowX : style.overflowY, contained);
        if (clips === "none") continue;
        const [start, end] = SIDES[axis];
        onScreen = overlapOnAxis(onScreen, axis, box[start], box[end]);
        if (clips === "hidden") reach = overlapOnAxis(reach, axis, box[start], box[end]);
        // A scroll of it brings what it can reach into its box: on this axis, it then reaches what its box does.
        else if (reach && overlapOnAxis(reach, axis, ...scrollReach(a, style, box, axis))) reach = { ...reach, [start]: box[start], [end]: box[end] };
        else reach = null;
      }
    }
    position = style.position;
  }

  const viewport = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
  // Still `fixed` here, no ancestor contained it: it stays where it is whatever the document scrolls to.
  const root = doc.documentElement;
  const scrollable =
    position === "fixed"
      ? viewport
      : {
          left: -view.scrollX,
          top: -view.scrollY,
          right: Math.max(viewport.right, root.scrollWidth - view.scrollX),
          bottom: Math.max(viewport.bottom, root.scrollHeight - view.scrollY),
        };
  if (!overlap(reach, scrollable)) return { shown: false };
  onScreen = overlap(onScreen, viewport);
  if (onScreen && covered(el, onScreen, doc)) return { shown: false };
  return { shown: true, onScreen: onScreen && rectOfEdges(onScreen) };
}

/** What a pin's selector finds on the page now: its element while the page shows it, else nothing. */
export type PinLookup =
  | {
      presence: "visible";
      el: Element;
      /** Its whole box, in viewport pixels: what its ring outlines. */
      rect: ElementRect;
      /** The part on screen now, where its marker sits; null while it is a scroll away. */
      onScreen: ElementRect | null;
    }
  | { presence: "missing"; el: null; rect: null; onScreen: null };

const MISSING: PinLookup = { presence: "missing", el: null, rect: null, onScreen: null };

const normalizedText = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The element a pin is on, as the page is now — or none. Of the elements its
 * selector matches (cuddy's own hosts never), only those the page shows
 * count: one is the pin's; of several, the one whose text begins as the
 * pinned text did. Several shown that its text can't tell apart is none: a
 * pin is never drawn on a guess. Missing when it has no selector at all.
 */
export function resolvePinElement(doc: Document, selector: string | null | undefined, pinnedText?: string | null): PinLookup {
  if (!selector) return MISSING;
  let matches: Element[];
  try {
    matches = Array.from(doc.querySelectorAll(selector)).filter((el) => !CUDDY_HOST_IDS.some((id) => el.closest(`#${id}`)));
  } catch {
    return MISSING;
  }
  const shown = matches.flatMap((el) => {
    const seen = exposure(el, doc);
    return seen.shown ? [{ el, onScreen: seen.onScreen }] : [];
  });
  const pick = (one: { el: Element; onScreen: ElementRect | null }): PinLookup => ({ presence: "visible", el: one.el, rect: rectOfElement(one.el), onScreen: one.onScreen });
  if (shown.length === 1) return pick(shown[0]!);
  if (shown.length === 0) return MISSING;
  const wanted = normalizedText(pinnedText?.replace(/…$/, ""));
  const byText = wanted ? shown.filter(({ el }) => normalizedText(el.textContent).startsWith(wanted)) : [];
  return byText.length === 1 ? pick(byText[0]!) : MISSING;
}
