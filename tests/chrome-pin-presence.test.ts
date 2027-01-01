/**
 * Element-gated pins (dom-extract.ts resolvePinElement): a pin is on its element while the page shows it —
 * rendered, sized, not clipped away by an ancestor (one that transforms or
 * contains it included, paint containment too, each axis on its own), within
 * what its scroll containers' scrolling reaches, not covered by a modal — and
 * never at a guess; and a region pin only on the view it was pinned on
 * (pageViewKey). Layout is a stand-in here: each element says its box and
 * computed style; the real browser's is the e2e suite's (extension/e2e).
 */
import { describe, expect, test } from "bun:test";
import { pageViewKey } from "../src/core/chrome-protocol";
import { CANVAS_HOST_ID, establishesContainingBlock, resolvePinElement } from "../extension/src/dom-extract";

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

class El {
  parentElement: El | null = null;
  children: El[] = [];
  id = "";
  scrollLeft = 0;
  scrollTop = 0;
  /** Scroll sizes a test sets; unset, measured as a browser does a box that scrolls from its start: its own, or as far as its children reach past that start. */
  private scrollSize: { width?: number; height?: number } = {};
  get scrollWidth(): number {
    return this.scrollSize.width ?? Math.max(this.box.width, ...this.children.map((c) => c.box.left + c.box.width - this.box.left + this.scrollLeft));
  }
  set scrollWidth(width: number) {
    this.scrollSize.width = width;
  }
  get scrollHeight(): number {
    return this.scrollSize.height ?? Math.max(this.box.height, ...this.children.map((c) => c.box.top + c.box.height - this.box.top + this.scrollTop));
  }
  set scrollHeight(height: number) {
    this.scrollSize.height = height;
  }
  constructor(
    readonly name: string,
    public box: Box,
    public style: Record<string, string> = {},
    public text = "",
    public shown = true,
  ) {}
  get isConnected() {
    return true;
  }
  get textContent() {
    return this.text;
  }
  add(...kids: El[]): El {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
    return this;
  }
  getBoundingClientRect() {
    const { left, top, width, height } = this.box;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  checkVisibility() {
    return this.shown;
  }
  contains(other: El | null): boolean {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
  closest(sel: string): El | null {
    const id = sel.startsWith("#") ? sel.slice(1) : null;
    for (let n: El | null = this; n; n = n.parentElement) if (id && n.id === id) return n;
    return null;
  }
}

const VIEW = { innerWidth: 1000, innerHeight: 700, scrollX: 0, scrollY: 0 };
const style = (el: El) => ({ position: "static", overflowX: "visible", overflowY: "visible", ...el.style }) as unknown as CSSStyleDeclaration;

/** A page: `matches` is what each selector finds; `topAt` is what is topmost at a point (default: the deepest box there). */
function page(root: El, matches: Record<string, El[]>, topAt?: (x: number, y: number) => El | null) {
  const all = (e: El): El[] => [e, ...e.children.flatMap(all)];
  const inside = (e: El, x: number, y: number) => {
    const r = e.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  };
  return {
    defaultView: { ...VIEW, getComputedStyle: style },
    documentElement: Object.assign(root, { scrollWidth: 1000, scrollHeight: 3000 }),
    body: root,
    querySelectorAll: (sel: string) => {
      if (sel === "!!bad") throw new SyntaxError("bad selector");
      return matches[sel] ?? [];
    },
    elementsFromPoint: (x: number, y: number) => {
      const top = topAt?.(x, y);
      if (top) return [top];
      return all(root).filter((e) => inside(e, x, y)).reverse();
    },
  } as unknown as Document;
}

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height });

describe("resolvePinElement: a pin is on its element only while the page shows it", () => {
  test("shown: its box to ring, and the part on screen to place its marker", () => {
    const btn = new El("button", box(100, 100, 80, 24), {}, "Save");
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(btn), { "button.save": [btn] });
    expect(resolvePinElement(doc, "button.save", "Save")).toEqual({
      presence: "visible",
      el: btn as never,
      rect: { x: 100, y: 100, width: 80, height: 24 },
      onScreen: { x: 100, y: 100, width: 80, height: 24 },
    });
  });

  test("missing, never at its old place: hidden by CSS, no size, no selector, a bad selector, or nothing matching", () => {
    const hidden = new El("button", box(100, 100, 80, 24), {}, "Save", false);
    const flat = new El("button", box(100, 100, 0, 24));
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(hidden, flat), { "#hidden": [hidden], "#flat": [flat] });
    for (const sel of ["#hidden", "#flat", "#none", "!!bad", null]) expect(resolvePinElement(doc, sel).presence).toBe("missing");
  });

  test("a closed drawer clips it away: missing; a scroll container's content a scroll away: shown, but placed nowhere yet", () => {
    const item = new El("li", box(120, 900, 100, 20));
    const drawer = new El("aside", box(0, 0, 0, 700), { overflowX: "hidden", overflowY: "hidden" }).add(item);
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(drawer), { li: [item] });
    expect(resolvePinElement(doc, "li").presence).toBe("missing");
    drawer.box = box(0, 0, 400, 300);
    drawer.style = { overflowX: "auto", overflowY: "auto" };
    expect(resolvePinElement(doc, "li")).toMatchObject({ presence: "visible", onScreen: null });
  });

  test("each axis clips on its own: overflow-x: clip hides nothing below the box, overflow-y: clip nothing beside it", () => {
    const below = new El("button", box(20, 300, 80, 24));
    const beside = new El("button", box(300, 20, 80, 24));
    const bar = new El("div", box(0, 0, 200, 100), { overflowX: "clip", overflowY: "visible" }).add(below, beside);
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(bar), { ".below": [below], ".beside": [beside] });
    expect(resolvePinElement(doc, ".below")).toMatchObject({ presence: "visible", onScreen: { x: 20, y: 300, width: 80, height: 24 } });
    expect(resolvePinElement(doc, ".beside").presence).toBe("missing");
    bar.style = { overflowX: "visible", overflowY: "clip" };
    expect(resolvePinElement(doc, ".below").presence).toBe("missing");
    expect(resolvePinElement(doc, ".beside")).toMatchObject({ presence: "visible", onScreen: { x: 300, y: 20, width: 80, height: 24 } });
    // Half out on the clipped axis: shown, its marker on the half inside.
    bar.style = { overflowX: "clip", overflowY: "visible" };
    const straddling = new El("button", box(150, 300, 100, 24));
    bar.add(straddling);
    expect(resolvePinElement(page(new El("html", box(0, 0, 1000, 3000)).add(bar), { b: [straddling] }), "b")).toMatchObject({
      presence: "visible",
      onScreen: { x: 150, y: 300, width: 50, height: 24 },
    });
  });

  test("paint containment (contain: paint, content or strict) clips both axes to the box; layout, style or size containment clips nothing", () => {
    const outside = new El("button", box(20, 300, 80, 24));
    const card = new El("section", box(0, 0, 200, 100)).add(outside);
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(card), { button: [outside] });
    for (const contain of ["paint", "content", "strict", "layout paint", "size paint style"]) {
      card.style = { contain };
      expect([contain, resolvePinElement(doc, "button").presence]).toEqual([contain, "missing"]);
    }
    for (const contain of ["layout", "style", "size", "inline-size layout", "none"]) {
      card.style = { contain };
      expect([contain, resolvePinElement(doc, "button").presence]).toEqual([contain, "visible"]);
    }
    // Inside the contained box: shown.
    card.style = { contain: "strict" };
    outside.box = box(20, 40, 80, 24);
    expect(resolvePinElement(doc, "button").presence).toBe("visible");
  });

  test("a scroll container reaches only its scrollable overflow: nothing left of an LTR box's start or past its scroll size, a scrolled-away child still", () => {
    const list = new El("ul", box(100, 100, 300, 200), { overflowX: "auto", overflowY: "auto" });
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(list), { li: [] });
    const at = (b: Box) => {
      const li = new El("li", b);
      list.children = [];
      list.add(li);
      return resolvePinElement({ ...doc, querySelectorAll: () => [li] } as unknown as Document, "li");
    };
    // Placed left of its start (left: -500px) at scrollLeft 0: no scroll ever shows it.
    expect(at(box(-400, 120, 80, 24)).presence).toBe("missing");
    // Above its start at scrollTop 0 likewise.
    expect(at(box(120, -200, 80, 24)).presence).toBe("missing");
    // Below the box but within its scroll height: a scroll away, shown, placed nowhere yet.
    expect(at(box(120, 700, 80, 24))).toMatchObject({ presence: "visible", onScreen: null });
    // Scrolled down 500 of 1000: a child 400 above its top is back within reach.
    list.scrollHeight = 1000;
    list.scrollTop = 500;
    expect(at(box(120, -300, 80, 24))).toMatchObject({ presence: "visible", onScreen: null });
    expect(at(box(120, -500, 80, 24)).presence).toBe("missing");
    // Past the scroll size the box reports (an element it doesn't count), out of reach either way.
    list.scrollTop = 0;
    list.scrollHeight = 400;
    list.scrollWidth = 300;
    expect(at(box(120, 520, 80, 24)).presence).toBe("missing");
    expect(at(box(420, 120, 80, 24)).presence).toBe("missing");
    expect(at(box(120, 480, 80, 24))).toMatchObject({ presence: "visible", onScreen: null });
  });

  test("a scroll container that scrolls from its end: RTL horizontally, a reversed flex box along its main axis", () => {
    const rtl = new El("div", box(100, 100, 300, 200), { overflowX: "auto", overflowY: "hidden", direction: "rtl" });
    rtl.scrollWidth = 800;
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(rtl), {});
    const find = (child: El) => {
      rtl.children = [];
      rtl.add(child);
      return resolvePinElement({ ...doc, querySelectorAll: () => [child] } as unknown as Document, "x").presence;
    };
    // At scrollLeft 0 its content runs left from its right edge, 800 wide: back to x = -400.
    expect(find(new El("b", box(-350, 120, 80, 24)))).toBe("visible");
    expect(find(new El("b", box(-500, 120, 80, 24)))).toBe("missing");
    // Right of its right edge: no scroll of an RTL box shows it.
    expect(find(new El("b", box(450, 120, 80, 24)))).toBe("missing");
    // Scrolled left 300 (scrollLeft -300): its content now runs from x = -100 to 700.
    rtl.scrollLeft = -300;
    expect(find(new El("b", box(600, 120, 80, 24)))).toBe("visible");
    expect(find(new El("b", box(-350, 120, 80, 24)))).toBe("missing");

    // A chat log in a column-reverse flex box: older messages above, at scrollTop 0, are a scroll away.
    const log = new El("div", box(100, 100, 300, 200), { overflowY: "auto", display: "flex", flexDirection: "column-reverse" });
    log.scrollHeight = 900;
    const old = new El("p", box(120, -500, 200, 24));
    const chat = page(new El("html", box(0, 0, 1000, 3000)).add(log.add(old)), { p: [old] });
    expect(resolvePinElement(chat, "p")).toMatchObject({ presence: "visible", onScreen: null });
    old.box = box(120, -700, 200, 24);
    expect(resolvePinElement(chat, "p").presence).toBe("missing");
  });

  test("an absolutely placed element escapes an overflow clip below its containing block, but not one that transforms it", () => {
    const pop = new El("div", box(500, 500, 60, 30), { position: "absolute" });
    const clip = new El("div", box(0, 0, 100, 100), { overflowX: "hidden", overflowY: "hidden" }).add(pop);
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(clip), { ".pop": [pop] });
    expect(resolvePinElement(doc, ".pop").presence).toBe("visible");
    clip.style = { ...clip.style, transform: "translateX(0px)" };
    expect(resolvePinElement(doc, ".pop").presence).toBe("missing");
    expect(establishesContainingBlock({ willChange: "transform" } as CSSStyleDeclaration, "fixed")).toBe(true);
    expect(establishesContainingBlock({ position: "relative" } as CSSStyleDeclaration, "absolute")).toBe(true);
    expect(establishesContainingBlock({ position: "relative" } as CSSStyleDeclaration, "fixed")).toBe(false);
  });

  test("a modal over it covers it: missing; cuddy's own overlay over it never counts", () => {
    const btn = new El("button", box(100, 100, 80, 24));
    const modal = new El("div", box(0, 0, 1000, 700));
    const overlay = Object.assign(new El("div", box(0, 0, 1000, 700)), { id: CANVAS_HOST_ID });
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(btn, modal), { button: [btn] }, () => modal);
    expect(resolvePinElement(doc, "button").presence).toBe("missing");
    const under = page(new El("html", box(0, 0, 1000, 3000)).add(btn, overlay), { button: [btn] }, (x, y) => (x >= 0 && y >= 0 ? overlay : null));
    // The overlay is skipped; with nothing else there, the page shows it.
    expect(resolvePinElement({ ...under, elementsFromPoint: () => [overlay, btn] } as unknown as Document, "button").presence).toBe("visible");
  });

  test("several shown: the one whose text begins as the pinned text did; ones its text can't tell apart, missing; cuddy's own never matches", () => {
    const a = new El("button", box(10, 10, 50, 20), {}, "Save draft");
    const b = new El("button", box(10, 50, 50, 20), {}, "Save and send");
    const host = Object.assign(new El("div", box(0, 0, 10, 10)), { id: CANVAS_HOST_ID });
    const mine = new El("button", box(0, 0, 10, 10), {}, "Save draft");
    host.add(mine);
    const doc = page(new El("html", box(0, 0, 1000, 3000)).add(a, b, host), { button: [a, b, mine] });
    expect(resolvePinElement(doc, "button", "Save and…").el).toBe(b as never);
    expect(resolvePinElement(doc, "button", "Save").presence).toBe("missing");
    expect(resolvePinElement(doc, "button").presence).toBe("missing");
  });
});

describe("pageViewKey: a region pin's view", () => {
  test("its page key and its query, never its hash", () => {
    expect(pageViewKey("http://localhost:30401/plan/?tab=week#top")).toBe("http://localhost:30401/plan?tab=week");
    expect(pageViewKey("http://localhost:30401/plan#x")).toBe("http://localhost:30401/plan");
    expect(pageViewKey("http://localhost:30401/plan?tab=week")).not.toBe(pageViewKey("http://localhost:30401/plan?tab=team"));
  });
});
