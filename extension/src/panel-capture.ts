/**
 * Client-side DOM → PNG capture for the cuddy Chrome Side Panel itself. Chrome's `captureVisibleTab` cannot capture an extension's
 * side panel, so we rasterize the live Side Panel document via
 * `modern-screenshot` right before sending a panel annotation.
 *
 * Excludes the panel annotator's own overlay and composer (`__cuddy-pa-layer`,
 * `__cuddy-pa-pop`) and enforces a strict timeout so a capture failure never
 * blocks sending the annotation (degrades cleanly to DOM-only metadata).
 */
import { createContext, destroyContext, domToPng, type Context } from "modern-screenshot";

const CAPTURE_TIMEOUT_MS = 8_000;
/** Data URL prefix + base64 encoding of the 8-byte PNG signature (`\x89PNG\r\n\x1a\n`). */
export const PNG_DATA_URL_MAGIC = "data:image/png;base64,iVBORw0KGgo";
const MAX_CAPTURE_SCALE = 2;
const TRANSPARENT_1PX_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIAAAUAAeImBZsAAAAASUVORK5CYII=";
const ALLOWED_CAPTURE_FETCH_SCHEMES = new Set(["chrome-extension:", "blob:", "data:"]);

export type PanelCaptureResult =
  | { ok: true; dataUrl: string; scale: number }
  | { ok: false; reason: string };

export interface PanelCaptureOptions {
  timeoutMs?: number;
  /** Internal test seams matching `modern-screenshot`'s context lifecycle. */
  createContext?: typeof createContext;
  domToPng?: typeof domToPng;
  destroyContext?: typeof destroyContext;
}

/** True for the panel annotator's own floating overlay/composer nodes that must not appear in captures. */
export function isPanelAnnotatorOverlayNode(node: Node, elementCtor?: typeof Element): boolean {
  const ctor = elementCtor ?? (typeof Element !== "undefined" ? Element : undefined);
  if (!ctor || !(node instanceof ctor)) return false;
  return node.classList.contains("__cuddy-pa-layer") || node.classList.contains("__cuddy-pa-pop");
}

export function shouldIncludeCaptureNode(node: Node, elementCtor?: typeof Element): boolean {
  if (isPanelAnnotatorOverlayNode(node, elementCtor)) return false;
  // Sidepanel CSS marks `[hidden] { display: none !important; }`; skipping hidden panes/modals cuts clone cost ~75%.
  const ctor = elementCtor ?? (typeof Element !== "undefined" ? Element : undefined);
  if (ctor && node instanceof ctor) {
    if (node.hasAttribute("hidden")) return false;
    if (typeof node.id === "string" && node.id.startsWith("__SANDBOX__")) return false;
  }
  return true;
}

/**
 * Custom `modern-screenshot` image fetch allowlist:
 * - Short-circuits empty URLs (`""`, e.g. loading thumbnails before `img.src` is populated)
 *   and any URL outside `chrome-extension:`, `blob:`, and `data:` to a 1x1 transparent PNG so
 *   `modern-screenshot` never calls `fetch("")` (which fetches `sidepanel.html`) or fetches
 *   external origins.
 * - Returns `data:` URLs verbatim and returns `false` for `chrome-extension:` / `blob:` so
 *   `modern-screenshot` inlines local extension/object-URL assets normally.
 */
export async function panelCaptureFetchFn(rawUrl: string): Promise<string | false> {
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!url) return TRANSPARENT_1PX_PNG_DATA_URL;
  let protocol: string;
  try {
    protocol = new URL(url).protocol.toLowerCase();
  } catch {
    return TRANSPARENT_1PX_PNG_DATA_URL;
  }
  if (!ALLOWED_CAPTURE_FETCH_SCHEMES.has(protocol)) {
    return TRANSPARENT_1PX_PNG_DATA_URL;
  }
  if (protocol === "data:") return url;
  return false;
}

function resolvedBackgroundColor(doc: Document, win: Window): string | null {
  if (typeof win.getComputedStyle !== "function") return null;
  for (const el of [doc.body, doc.documentElement]) {
    if (!el) continue;
    const bg = win.getComputedStyle(el).backgroundColor;
    if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") return bg;
  }
  return null;
}

/**
 * Capture the visible Side Panel viewport as a PNG data URL (`data:image/png;base64,...`).
 * Never throws: returns `{ ok: false, reason }` on timeout or rendering error so
 * panel annotations can degrade gracefully without blocking the user.
 */
export async function captureSidePanelPng(
  doc: Document,
  win: Window,
  opts: PanelCaptureOptions = {},
): Promise<PanelCaptureResult> {
  const timeoutMs = opts.timeoutMs ?? CAPTURE_TIMEOUT_MS;
  const createContextImpl = opts.createContext ?? createContext;
  const domToPngImpl = opts.domToPng ?? domToPng;
  const destroyContextImpl = opts.destroyContext ?? destroyContext;
  const width = Math.max(0, Math.round(win.innerWidth || doc.documentElement?.clientWidth || 0));
  const height = Math.max(0, Math.round(win.innerHeight || doc.documentElement?.clientHeight || 0));
  if (!doc.documentElement || width <= 0 || height <= 0) {
    return { ok: false, reason: "Side Panel viewport has no measurable size." };
  }
  const rawDpr = Number(win.devicePixelRatio);
  const scale = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, MAX_CAPTURE_SCALE) : 1;
  const elementCtor = (win as Window & typeof globalThis).Element ?? (typeof Element !== "undefined" ? Element : undefined);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ctx: Context<HTMLElement> | null = null;
  let finished = false;
  try {
    const capturePromise = (async () => {
      const created = await createContextImpl(doc.documentElement, {
        width,
        height,
        scale,
        timeout: Math.max(500, timeoutMs - 250),
        backgroundColor: resolvedBackgroundColor(doc, win),
        font: false,
        autoDestruct: false,
        fetchFn: panelCaptureFetchFn,
        filter: (node) => shouldIncludeCaptureNode(node, elementCtor),
        features: {
          restoreScrollPosition: true,
          copyScrollbar: false,
        },
      });
      if (finished) {
        destroyContextImpl(created);
        return "";
      }
      ctx = created;
      try {
        return await domToPngImpl(created);
      } finally {
        destroyContextImpl(created);
        if (ctx === created) ctx = null;
      }
    })();
    // Suppress late unhandledrejection if timeout settles the race before capturePromise rejects.
    capturePromise.catch(() => {});
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    const dataUrl = await Promise.race([capturePromise, timeoutPromise]);
    if (typeof dataUrl !== "string" || !dataUrl.startsWith(PNG_DATA_URL_MAGIC)) {
      return { ok: false, reason: "Side Panel capture returned empty or invalid PNG image data." };
    }
    return { ok: true, dataUrl, scale };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: detail || "Side Panel DOM capture failed." };
  } finally {
    finished = true;
    if (timer !== null) clearTimeout(timer);
    if (ctx !== null) {
      try {
        destroyContextImpl(ctx);
      } catch {
        // Ignore cleanup errors on teardown.
      }
      ctx = null;
    }
  }
}
