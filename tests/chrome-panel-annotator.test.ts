/**
 * The Side Panel annotating itself (extension/src/panel-annotator.ts,
 * acme-196): where its threads live, what the agent is told, who they go
 * to, and where the comment box sits. The thread it files end to end is
 * tested against the real bridge in chrome-bridge.test.ts.
 */
import { describe, expect, test } from "bun:test";
import type { Context } from "modern-screenshot";
import type { AnnotationSendResponse, PanelAnnotationDraft } from "../extension/src/messages";
import {
  createPanelAnnotator,
  PANEL_HOME_PROJECT,
  panelAnnotationMessage,
  panelAnnotationTargets,
  panelPageUrl,
  pickPanelAnnotationTarget,
  placePanelPopover,
} from "../extension/src/panel-annotator";
import {
  captureSidePanelPng,
  isPanelAnnotatorOverlayNode,
  panelCaptureFetchFn,
  PNG_DATA_URL_MAGIC,
  shouldIncludeCaptureNode,
  type PanelCaptureResult,
} from "../extension/src/panel-capture";
import { isLocalOrLanUrl, normalizePageKey, type ChromeSessionSummary } from "../src/core/chrome-protocol";

const session = (key: string, over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary =>
  ({
    key,
    target: key.slice(3),
    name: key,
    harness: "claude",
    machine: "dev-server",
    folder: "/ws",
    ticketSlug: null,
    ticketTitle: null,
    status: "idle",
    blockedKind: null,
    message: null,
    controllable: true,
    reachable: true,
    project: null,
    ...over,
  }) as ChromeSessionSummary;

describe("panel annotation threads", () => {
  test("live on the hub's own /cuddy-sidepanel/<view> path: a local URL the bridge accepts that no Deck page shares", () => {
    expect(panelPageUrl("http://192.168.0.10:8558", "sea")).toBe("http://192.168.0.10:8558/cuddy-sidepanel/sea");
    expect(panelPageUrl("http://127.0.0.1:8558/", "Settings")).toBe("http://127.0.0.1:8558/cuddy-sidepanel/settings");
    expect(panelPageUrl("http://[fd00::1]:8558", " ")).toBe("http://[fd00::1]:8558/cuddy-sidepanel/panel");
    const url = panelPageUrl("http://192.168.0.10:8558", "threads");
    expect(isLocalOrLanUrl(url)).toBe(true);
    expect(normalizePageKey(url)).not.toBe(normalizePageKey("http://192.168.0.10:8558/"));
  });

  test("tell the agent his words first, where they came from, and honestly why there's no screenshot", () => {
    const msg = panelAnnotationMessage("  Count sits 1px low  ", "sea");
    expect(msg.startsWith("Count sits 1px low\n\n")).toBe(true);
    expect(msg).toContain("cuddy Chrome Side Panel, sea view");
    expect(msg).toContain("captureVisibleTab can't capture an extension's side panel");
  });

  test("omits the no-screenshot disclaimer when a Side Panel screenshot was captured, and explains capture warnings when fallback occurs", () => {
    const withShot = panelAnnotationMessage("  Tighten button padding  ", "threads", { hasScreenshot: true });
    expect(withShot).toBe("Tighten button padding\n\n(Annotated inside the cuddy Chrome Side Panel, threads view; the panel's source is extension/src/.)");
    expect(withShot).not.toContain("No screenshot");
    expect(withShot).not.toContain("captureVisibleTab");

    const failedShot = panelAnnotationMessage("  Tighten button padding  ", "threads", {
      hasScreenshot: false,
      screenshotWarning: "Timed out after 4000ms",
    });
    expect(failedShot).toContain("No screenshot (Timed out after 4000ms)");
    expect(failedShot).toContain("selector, bounds, computed styles and HTML");

    const partialShot = panelAnnotationMessage("  Tighten button padding  ", "threads", {
      hasScreenshot: true,
      screenshotWarning: "Element crop failed (bad bounds).",
    });
    expect(partialShot).toContain("screenshot warning: Element crop failed (bad bounds).");
    expect(partialShot).not.toContain("No screenshot");
  });

  test("panel-capture filter excludes annotator overlay, popover, hidden nodes, and __SANDBOX__ iframes while keeping panel UI elements", () => {
    class FakeEl {
      constructor(
        private readonly classes: string[],
        public readonly id = "",
        private readonly attrs: Record<string, string> = {},
      ) {}
      classList = { contains: (c: string) => this.classes.includes(c) };
      hasAttribute(name: string): boolean {
        return name in this.attrs;
      }
    }
    const Ctor = FakeEl as unknown as typeof Element;
    expect(isPanelAnnotatorOverlayNode(new FakeEl(["__cuddy-pa-layer"]) as unknown as Node, Ctor)).toBe(true);
    expect(isPanelAnnotatorOverlayNode(new FakeEl(["__cuddy-pa-pop"]) as unknown as Node, Ctor)).toBe(true);
    expect(isPanelAnnotatorOverlayNode(new FakeEl(["inspect-panel-btn"]) as unknown as Node, Ctor)).toBe(false);
    expect(isPanelAnnotatorOverlayNode(new FakeEl(["threads-scroll"]) as unknown as Node, Ctor)).toBe(false);
    expect(isPanelAnnotatorOverlayNode({ nodeType: 3 } as unknown as Node, Ctor)).toBe(false);

    expect(shouldIncludeCaptureNode(new FakeEl([], "__SANDBOX__abc123") as unknown as Node, Ctor)).toBe(false);
    expect(shouldIncludeCaptureNode(new FakeEl(["pane"], "", { hidden: "" }) as unknown as Node, Ctor)).toBe(false);
    expect(shouldIncludeCaptureNode(new FakeEl(["inspect-panel-btn"], "btn-1") as unknown as Node, Ctor)).toBe(true);
  });

  test("panelCaptureFetchFn short-circuits empty and external URLs while allowing chrome-extension:, blob:, and data:", async () => {
    const emptyRes = await panelCaptureFetchFn("");
    expect(typeof emptyRes).toBe("string");
    expect(String(emptyRes).startsWith(PNG_DATA_URL_MAGIC)).toBe(true);

    const blankRes = await panelCaptureFetchFn("   ");
    expect(typeof blankRes).toBe("string");
    expect(String(blankRes).startsWith(PNG_DATA_URL_MAGIC)).toBe(true);

    for (const blocked of [
      "https://evil.example/pixel.png",
      "http://127.0.0.1:8558/chrome/attachments/a/b/0",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "relative/path.png",
    ]) {
      const res = await panelCaptureFetchFn(blocked);
      expect(typeof res).toBe("string");
      expect(String(res).startsWith(PNG_DATA_URL_MAGIC)).toBe(true);
    }

    const inlineData = `${PNG_DATA_URL_MAGIC}AAAA`;
    expect(await panelCaptureFetchFn(inlineData)).toBe(inlineData);
    expect(await panelCaptureFetchFn("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/icons/icon.png")).toBe(false);
    expect(await panelCaptureFetchFn("blob:chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/1234-5678")).toBe(false);
  });

  test("captureSidePanelPng cleans up __SANDBOX__ context on throw & timeout, avoids unhandledrejection, and rejects non-PNG magic bytes", async () => {
    const makeDocWin = () => {
      const doc = {
        documentElement: { clientWidth: 420, clientHeight: 860 },
        body: {},
      } as unknown as Document;
      const win = {
        innerWidth: 420,
        innerHeight: 860,
        devicePixelRatio: 2,
        getComputedStyle: () => ({ backgroundColor: "rgb(231, 241, 244)" }),
      } as unknown as Window;
      return { doc, win };
    };

    // 1. Throw inside domToPng still destroys sandbox context cleanly.
    let sandboxRemoved = 0;
    let passedAutoDestruct: boolean | undefined;
    const { doc, win } = makeDocWin();
    const fakeCtx = {
      sandbox: {
        id: "__SANDBOX__throw",
        remove() {
          sandboxRemoved++;
        },
      },
    } as unknown as Context<HTMLElement>;

    const thrown = await captureSidePanelPng(doc, win, {
      createContext: async (_node, options) => {
        passedAutoDestruct = options?.autoDestruct;
        return fakeCtx;
      },
      domToPng: async () => {
        throw new Error("canvas tainted");
      },
      destroyContext: (ctx) => {
        ctx.sandbox?.remove();
        ctx.sandbox = undefined;
      },
    });
    expect(passedAutoDestruct).toBe(false);
    expect(thrown).toEqual({ ok: false, reason: "canvas tainted" });
    expect(sandboxRemoved).toBe(1);

    // 2. Timeout destroys sandbox immediately AND late rejection after timeout never fires unhandledrejection.
    let timeoutSandboxRemoved = 0;
    let rejectLate!: (err: Error) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const timeoutCtx = {
        sandbox: {
          id: "__SANDBOX__timeout",
          remove() {
            timeoutSandboxRemoved++;
          },
        },
      } as unknown as Context<HTMLElement>;
      const timedOut = await captureSidePanelPng(doc, win, {
        timeoutMs: 15,
        createContext: async () => timeoutCtx,
        domToPng: () =>
          new Promise<string>((_resolve, reject) => {
            rejectLate = reject;
          }),
        destroyContext: (ctx) => {
          ctx.sandbox?.remove();
          ctx.sandbox = undefined;
        },
      });
      expect(timedOut).toEqual({ ok: false, reason: "Timed out after 15ms" });
      expect(timeoutSandboxRemoved).toBe(1);
      rejectLate(new Error("late capture failure"));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 3. Non-PNG magic bytes rejected cleanly.
    const badMagic = await captureSidePanelPng(doc, win, {
      createContext: async () => ({}) as Context<HTMLElement>,
      domToPng: async () => "data:image/png;base64,NOTPNGDATA==",
      destroyContext: () => {},
    });
    expect(badMagic.ok).toBe(false);

    // 4. Valid PNG magic bytes accepted cleanly.
    const valid = await captureSidePanelPng(doc, win, {
      createContext: async () => ({}) as Context<HTMLElement>,
      domToPng: async () => `${PNG_DATA_URL_MAGIC}AAAANSUhEUg==`,
      destroyContext: () => {},
    });
    expect(valid).toEqual({ ok: true, dataUrl: `${PNG_DATA_URL_MAGIC}AAAANSUhEUg==`, scale: 2 });
  });
});

describe("createPanelAnnotator lifecycle, cancellation, and error handling", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function makeMiniDom() {
    type Listener = (ev: Record<string, unknown>) => void;
    class MiniEl {
      nodeType = 1;
      tagName: string;
      id = "";
      attrs = new Map<string, string>();
      children: MiniEl[] = [];
      parentElement: MiniEl | null = null;
      listeners = new Map<string, Listener[]>();
      style: Record<string, string> = {};
      hidden = false;
      disabled = false;
      type = "";
      rows = 0;
      placeholder = "";
      title = "";
      textContent = "";
      selected = false;
      private _value = "";
      offsetWidth = 280;
      offsetHeight = 140;
      rect = { left: 20, top: 80, width: 120, height: 28 };
      ownerDocument!: MiniDoc;

      constructor(tag: string, doc: MiniDoc) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
      }
      get className(): string {
        return this.attrs.get("class") ?? "";
      }
      set className(v: string) {
        this.attrs.set("class", v);
      }
      get innerHTML(): string {
        return "";
      }
      set innerHTML(v: string) {
        if (v === "") {
          for (const c of this.children) c.parentElement = null;
          this.children = [];
        }
      }
      get outerHTML(): string {
        return `<${this.tagName.toLowerCase()} class="${this.className}">${this.textContent}</${this.tagName.toLowerCase()}>`;
      }
      get value(): string {
        if (this.tagName === "SELECT") {
          const picked = this.children.find((o) => o.selected) ?? this.children[0];
          return picked ? picked._value : this._value;
        }
        return this._value;
      }
      set value(v: string) {
        this._value = v;
      }
      get classList() {
        const list = () => this.className.split(/\s+/).filter(Boolean);
        return {
          [Symbol.iterator]: () => list()[Symbol.iterator](),
          add: (...names: string[]) => this.attrs.set("class", [...new Set([...list(), ...names])].join(" ")),
          remove: (...names: string[]) => this.attrs.set("class", list().filter((n) => !names.includes(n)).join(" ")),
          contains: (name: string) => list().includes(name),
        };
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
        if (k === "id") this.id = v;
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      hasAttribute(k: string): boolean {
        return this.attrs.has(k);
      }
      append(...nodes: MiniEl[]): void {
        for (const n of nodes) {
          n.remove();
          n.parentElement = this;
          this.children.push(n);
        }
      }
      appendChild(n: MiniEl): MiniEl {
        this.append(n);
        return n;
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      closest(sel: string): MiniEl | null {
        const attrMatch = /^\[([^\]]+)\]$/.exec(sel);
        for (let cur: MiniEl | null = this; cur; cur = cur.parentElement) {
          if (attrMatch && cur.hasAttribute(attrMatch[1]!)) return cur;
        }
        return null;
      }
      getBoundingClientRect() {
        return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height };
      }
      addEventListener(type: string, fn: Listener): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      removeEventListener(type: string, fn: Listener): void {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
      }
      emit(type: string, ev: Record<string, unknown> = {}): void {
        const e = { type, target: this, isTrusted: true, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of this.listeners.get(type) ?? []) fn(e);
      }
      focus(): void {}
    }

    class MiniDoc {
      documentElement: MiniEl;
      body: MiniEl;
      listeners = new Map<string, Listener[]>();
      defaultView: Record<string, unknown>;
      constructor() {
        this.documentElement = new MiniEl("html", this);
        this.body = new MiniEl("body", this);
        this.documentElement.append(this.body);
        this.defaultView = {
          Element: MiniEl,
          innerWidth: 420,
          innerHeight: 860,
          devicePixelRatio: 2,
          requestAnimationFrame: (fn: () => void) => (fn(), 0),
          getComputedStyle: () => ({ display: "block" }),
        };
      }
      createElement(tag: string): MiniEl {
        return new MiniEl(tag, this);
      }
      querySelectorAll(sel: string): MiniEl[] {
        const all: MiniEl[] = [];
        const walk = (n: MiniEl) => {
          all.push(n);
          for (const c of n.children) walk(c);
        };
        walk(this.documentElement);
        if (sel.startsWith(".")) return all.filter((n) => n.classList.contains(sel.slice(1)));
        if (sel.startsWith("#")) return all.filter((n) => n.id === sel.slice(1));
        return all.filter((n) => n.tagName.toLowerCase() === sel.toLowerCase());
      }
      addEventListener(type: string, fn: Listener): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      removeEventListener(type: string, fn: Listener): void {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
      }
      dispatch(type: string, target: MiniEl, ev: Record<string, unknown> = {}): void {
        const e = { type, target, isTrusted: true, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
      }
    }

    const doc = new MiniDoc();
    const targetA = doc.createElement("button");
    targetA.className = "target-a";
    targetA.textContent = "Button A";
    const targetB = doc.createElement("button");
    targetB.className = "target-b";
    targetB.textContent = "Button B";
    doc.body.append(targetA, targetB);
    return { doc, targetA, targetB };
  }

  test("Esc/cancel mid-capture + subsequent start() keeps layer.hidden === false and sends ZERO phantom requests; click/move mid-capture are ignored", async () => {
    const { doc, targetA, targetB } = makeMiniDom();
    const sent: { sessionKey: string; draft: PanelAnnotationDraft }[] = [];
    const toasts: [string, string][] = [];
    let resolveCapture!: (r: PanelCaptureResult) => void;
    const annotator = createPanelAnnotator({
      doc: doc as unknown as Document,
      currentView: () => "threads",
      sessions: () => [session("hc:dv", { project: PANEL_HOME_PROJECT })],
      chosenSessionKey: () => "hc:dv",
      send: async (sessionKey, draft) => {
        sent.push({ sessionKey, draft });
        return { ok: true, status: "sent", annotationIds: ["ann-1"] };
      },
      toast: (tone, msg) => toasts.push([tone, msg]),
      capture: () =>
        new Promise<PanelCaptureResult>((resolve) => {
          resolveCapture = resolve;
        }),
    });

    annotator.start();
    const layer = () => doc.querySelectorAll(".__cuddy-pa-layer")[0]!;
    const pop = () => doc.querySelectorAll(".__cuddy-pa-pop")[0]!;
    const popText = () => doc.querySelectorAll(".__cuddy-pa-pop-text")[0]!;
    const popTag = () => doc.querySelectorAll(".__cuddy-pa-pop-tag")[0]!;
    const popCancel = () => doc.querySelectorAll(".__cuddy-pa-pop-cancel")[0]!;

    expect(layer().hidden).toBe(false);
    doc.dispatch("click", targetA);
    expect(pop().hidden).toBe(false);
    expect(popTag().textContent).toBe("button.target-a");
    popText().value = "Tighten button spacing";

    // Start submit: overlay hides for clean capture and popCancel is disabled while sending.
    pop().emit("submit");
    await tick();
    expect(layer().hidden).toBe(true);
    expect(pop().hidden).toBe(true);
    expect(popCancel().disabled).toBe(true);

    // Click and mousemove mid-capture are ignored (must NOT re-open popover on targetB).
    doc.dispatch("mousemove", targetB);
    doc.dispatch("click", targetB);
    expect(pop().hidden).toBe(true);
    expect(popTag().textContent).toBe("button.target-a");

    // Press Esc mid-capture, then immediately start() again!
    doc.dispatch("keydown", doc.body, { key: "Escape" });
    expect(annotator.isActive()).toBe(false);
    annotator.start();
    expect(annotator.isActive()).toBe(true);
    expect(layer().hidden).toBe(false);

    // Now the stale capture from before Esc finally resolves: must NOT hide layer or send a phantom request!
    resolveCapture({ ok: true, dataUrl: `${PNG_DATA_URL_MAGIC}AAA=`, scale: 2 });
    await tick();
    await tick();
    expect(layer().hidden).toBe(false);
    expect(sent).toEqual([]);
    expect(annotator.isActive()).toBe(true);
    annotator.stop();
  });

  test("deps.send rejection restores button/form cleanly with error toast; partial screenshotWarning uses accurate toast wording", async () => {
    const { doc, targetA } = makeMiniDom();
    const toasts: [string, string][] = [];
    let sendImpl: (key: string, draft: PanelAnnotationDraft) => Promise<AnnotationSendResponse> = async () => {
      throw new Error("worker disconnected");
    };
    const annotator = createPanelAnnotator({
      doc: doc as unknown as Document,
      currentView: () => "threads",
      sessions: () => [session("hc:dv", { project: PANEL_HOME_PROJECT })],
      chosenSessionKey: () => "hc:dv",
      send: (key, draft) => sendImpl(key, draft),
      toast: (tone, msg) => toasts.push([tone, msg]),
      capture: async () => ({ ok: true, dataUrl: `${PNG_DATA_URL_MAGIC}AAA=`, scale: 2 }),
    });

    annotator.start();
    const pop = () => doc.querySelectorAll(".__cuddy-pa-pop")[0]!;
    const popText = () => doc.querySelectorAll(".__cuddy-pa-pop-text")[0]!;
    const popSend = () => doc.querySelectorAll(".__cuddy-pa-pop-send")[0]!;
    const popCancel = () => doc.querySelectorAll(".__cuddy-pa-pop-cancel")[0]!;
    const popErr = () => doc.querySelectorAll(".__cuddy-pa-pop-err")[0]!;

    // 1. Rejection in deps.send restores controls cleanly without hanging in "Sending…".
    doc.dispatch("click", targetA);
    popText().value = "Fix padding";
    pop().emit("submit");
    await tick();
    await tick();
    expect(annotator.isActive()).toBe(true);
    expect(pop().hidden).toBe(false);
    expect(popSend().disabled).toBe(false);
    expect(popSend().textContent).toBe("Send");
    expect(popCancel().disabled).toBe(false);
    expect(popErr().hidden).toBe(false);
    expect(popErr().textContent).toBe("worker disconnected");
    expect(toasts.at(-1)).toEqual(["error", "worker disconnected"]);

    // 2. Partial screenshot warning (screenshotAttached: true) says "with screenshot warning", NOT "without screenshot".
    sendImpl = async () => ({
      ok: true,
      status: "sent",
      annotationIds: ["ann-part"],
      screenshotAttached: true,
      screenshotWarning: "Element crop failed (empty).",
    });
    pop().emit("submit");
    await tick();
    await tick();
    expect(annotator.isActive()).toBe(false);
    expect(toasts.at(-1)).toEqual(["warn", "Panel note sent with screenshot warning (Element crop failed (empty).) · ann-part."]);

    // 3. No screenshot attached (screenshotAttached: false) says "without screenshot".
    sendImpl = async () => ({
      ok: true,
      status: "sent",
      annotationIds: ["ann-none"],
      screenshotAttached: false,
      screenshotWarning: "Timed out after 8000ms",
    });
    annotator.start();
    doc.dispatch("click", targetA);
    popText().value = "Retry note";
    pop().emit("submit");
    await tick();
    await tick();
    expect(toasts.at(-1)).toEqual(["warn", "Panel note sent without screenshot (Timed out after 8000ms) · ann-none."]);
  });
});

describe("who a panel annotation goes to", () => {
  const shell = session("hc:sh", { kind: "shell", harness: "shell" as ChromeSessionSummary["harness"], project: PANEL_HOME_PROJECT });
  const dead = session("hc:dead", { controllable: false, project: PANEL_HOME_PROJECT });
  const cafe = session("hc:cafe", { project: "cafe" });
  const cuddyAgent = session("hc:dv", { project: PANEL_HOME_PROJECT });
  const cuddyOrch = session("hc:orch", { project: PANEL_HOME_PROJECT, role: "orchestrator" });

  test("only AI agents whose terminal takes prompts", () => {
    expect(panelAnnotationTargets([shell, dead, cafe, cuddyAgent]).map((s) => s.key)).toEqual(["hc:cafe", "hc:dv"]);
  });

  test("the chosen cuddy session, else cuddy's orchestrator, else any cuddy agent, else the chosen one, else the first; null when none", () => {
    expect(pickPanelAnnotationTarget([cafe, cuddyOrch, cuddyAgent], "hc:dv")).toBe("hc:dv");
    expect(pickPanelAnnotationTarget([cafe, cuddyAgent, cuddyOrch], "hc:cafe")).toBe("hc:orch");
    expect(pickPanelAnnotationTarget([cafe, cuddyAgent], "hc:cafe")).toBe("hc:dv");
    expect(pickPanelAnnotationTarget([cafe, shell], "hc:cafe")).toBe("hc:cafe");
    expect(pickPanelAnnotationTarget([cafe], null)).toBe("hc:cafe");
    expect(pickPanelAnnotationTarget([shell, dead], "hc:sh")).toBeNull();
  });
});

describe("the comment box's place", () => {
  const viewport = { width: 420, height: 860 };
  const box = { width: 300, height: 160 };

  test("below the element when it fits, above when it doesn't, clamped inside the panel", () => {
    expect(placePanelPopover({ x: 20, y: 100, width: 80, height: 20 }, box, viewport)).toEqual({ x: 20, y: 128 });
    expect(placePanelPopover({ x: 20, y: 780, width: 80, height: 20 }, box, viewport)).toEqual({ x: 20, y: 612 });
    expect(placePanelPopover({ x: 380, y: 100, width: 30, height: 20 }, box, viewport)).toEqual({ x: 112, y: 128 });
    // An element filling the panel: neither below nor above fits, so the box sits at the bottom edge.
    expect(placePanelPopover({ x: 0, y: 4, width: 420, height: 850 }, box, viewport)).toEqual({ x: 8, y: 692 });
  });
});
