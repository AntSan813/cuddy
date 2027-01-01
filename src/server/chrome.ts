/**
 * HTTP and WebSocket routes for cuddy's Chrome bridge (`/chrome/*`), mounted
 * on `cuddy serve`. Strictly localhost-only: rejects non-loopback peers,
 * reverse-proxied requests, non-loopback Host headers, non-extension browser
 * Origins, and missing/invalid bearer tokens.
 */
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { randomBytes } from "crypto";
import { sanitizePutFilename } from "../core/agents/terminal-hc";
import { isBrowserActionMethod, parseBrowserAction } from "../core/chrome-actions";
import type { ChromeBridge, FeedbackDispatchResult } from "../core/chrome-bridge";
import type { LoopChange } from "../core/loop";
import { isDiagnosticsMethod, parseDiagnosticsQuery, sanitizePageErrorDigest } from "../core/chrome-diagnostics";
import { packExtensionDistZip, readExtensionBuildInfo } from "../core/chrome-extension-pkg";
import { filePreviewContext, locatePreviewImage, readFilePreview, type FilePreviewContext, type FilePreviewRequest } from "../core/file-preview";
import {
  CHROME_ANNOTATION_TRIAGE_ACTIONS,
  CHROME_TASK_ACTIONS,
  INSIGHTS_RANGE_DAYS,
  normalizeThreadStatus,
  THREAD_ID_PATTERN,
  THREAD_MESSAGE_ID_PATTERN,
  validateHarnessFeaturesPatch,
  type AnnotationThreadAuthor,
  type AnnotationThreadStatus,
  type BackendActionKind,
  type ChromeAnnotationTriageAction,
  type ChromeTaskAction,
  type ChromeTaskSummary,
  type ChromeTicketQuery,
  type FeedbackBatch,
  type FeedbackPin,
  type HarnessFeaturesPatch,
  type InsightsRangeDays,
  type ReplyImage,
  type SelectionSend,
  type ServerMessage,
} from "../core/chrome-protocol";
import { HARNESSES, type HarnessId } from "../core/harness-id";
import { TERMINAL_BACKENDS } from "../core/ledger/runs";
import { ensureChromeToken, pinChromeOrigin, readChromeToken, readPinnedChromeOrigin, readPinnedChromeOriginStamp, tokensEqual } from "../core/chrome-token";
import { logWarn, toErrorPayload } from "../core/logger";
import { CuddyError } from "../ui";
import type { WebContext } from "../web/context";
import { fencedFile } from "../web/shots";
import { holdable, type TerminalSocket } from "../web/terminal-socket";
import { checkChromeHttp, checkChromeUpgrade, type ServedHosts } from "./guard";

export const CHROME_WS_PATH = "/chrome/ws";
export const CHROME_STATUS_PATH = "/chrome/status";
export const CHROME_RPC_PATH = "/chrome/rpc";
export const CHROME_EXTENSION_ZIP_PATH = "/chrome/extension.zip";
/** The hub's extension build as JSON, for a watcher script to poll cheaply (no zipping) before it pulls `extension.zip`. */
export const CHROME_EXTENSION_BUILD_PATH = "/chrome/extension-build";
/** The Deck's sea for the Side Panel's Sea tab (core/sea-snapshot.ts). */
export const CHROME_SEA_PATH = "/chrome/sea";
/** `/chrome/sessions/<terminal>/project`: map a chat to a project, or take it off one (`{ "project": null }`). */
export const CHROME_SESSION_PROJECT_PATH = /^\/chrome\/sessions\/([^/]+(?:\/[^/]+)?)\/project$/;
/** File drawer: `?path=&session=&base=&line=&endLine=&full=1` → JSON preview; `/raw` → an image's bytes, fenced. */
export const CHROME_FILE_PATH = "/chrome/file";
export const CHROME_FILE_RAW_PATH = "/chrome/file/raw";
export const CHROME_TERMINAL_PATH = /^\/chrome\/terminal\/([^/]+(?:\/[^/]+)?)$/;
export const CHROME_TERMINAL_PASTE_IMAGE_PATH = /^\/chrome\/terminal\/([^/]+(?:\/[^/]+)?)\/paste-image$/;
/** `/chrome/attachments/<threadId>/<messageId>/<index>`: a thread message's screenshot, looked up by position. */
export const CHROME_ATTACHMENT_PATH = new RegExp(`^/chrome/attachments/(${THREAD_ID_PATTERN})/(${THREAD_MESSAGE_ID_PATTERN})/(\\d{1,2})$`);
/** Matches Herdr Core's `terminal.put` 8 MB raw byte cap. */
export const MAX_PASTE_IMAGE_BYTES = 8 << 20;

const PASTE_IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const AUTH_TIMEOUT_MS = 5_000;
const EXTENSION_NOT_BUILT = "Chrome extension has not been built yet. Run `bun run ext:build` on the server.";

export interface ChromeControlSocket {
  kind: "chrome";
  bridge: ChromeBridge;
  expectedToken: string;
  requestOrigin: string | null;
  originStamp: string | null;
  clientId: string;
  authed: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  unregisterChrome: (() => void) | null;
}

export type ServerSocket =
  | ({ kind: "terminal" } & TerminalSocket)
  | ChromeControlSocket;

export type ServerUpgrade = (data: ServerSocket) => boolean;

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  return origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
}

function decodedOrNull(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/**
 * Handle `/chrome/*` HTTP requests and WebSocket upgrades before the main web
 * router sees them. Returns `null` when `path` is not a Chrome bridge path,
 * `undefined` when a WebSocket upgrade succeeded, or an HTTP `Response`.
 */
export async function handleChromeRequest(
  req: Request,
  peer: string,
  web: () => WebContext,
  upgrade: ServerUpgrade | null,
  opts: { allowLan?: boolean; served?: ServedHosts } = {},
): Promise<Response | undefined | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/chrome/")) return null;
  const netPolicy = { allowLan: opts.allowLan === true, served: opts.served };

  // ── WebSocket: /chrome/ws ──────────────────────────────────────────────
  if (path === CHROME_WS_PATH) {
    const pinnedOrigin = readPinnedChromeOrigin();
    const verdict = checkChromeUpgrade(req, peer, { pinnedOrigin, requireExtensionOrigin: true, ...netPolicy });
    if (!verdict.allowed) {
      logWarn("chrome", "ws_refused", { peer, reason: verdict.reason, origin: req.headers.get("origin") });
      return json({ ok: false, reason: verdict.reason, message: verdict.message }, 403);
    }
    if (!upgrade || (req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade.", { status: 426 });
    }
    const token = ensureChromeToken();
    const opened = upgrade({
      kind: "chrome",
      bridge: web().chrome,
      expectedToken: token,
      requestOrigin: req.headers.get("origin"),
      originStamp: null,
      clientId: `ext-${randomBytes(4).toString("hex")}`,
      authed: false,
      authTimer: null,
      unregisterChrome: null,
    });
    return opened ? undefined : new Response("Expected a WebSocket upgrade.", { status: 426 });
  }

  // ── CORS preflight for paste-image (POST) and attachments (GET) — pinned extension only ──
  const pasteImageMatch = CHROME_TERMINAL_PASTE_IMAGE_PATH.exec(path);
  const attachmentMatch = CHROME_ATTACHMENT_PATH.exec(path);
  const filePath = path === CHROME_FILE_PATH || path === CHROME_FILE_RAW_PATH;
  if ((pasteImageMatch || attachmentMatch || filePath) && req.method === "OPTIONS") {
    const pinnedOrigin = readPinnedChromeOrigin();
    const verdict = checkChromeUpgrade(req, peer, { pinnedOrigin, requireExtensionOrigin: true, requirePinnedOrigin: true, ...netPolicy });
    if (!verdict.allowed) {
      logWarn("chrome", "paste_image_preflight_refused", { peer, reason: verdict.reason, origin: req.headers.get("origin") });
      return json({ ok: false, reason: verdict.reason, message: verdict.message }, 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(req),
        "access-control-allow-methods": pasteImageMatch ? "POST, OPTIONS" : "GET, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type, X-Filename",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      },
    });
  }

  // ── WebSocket: /chrome/terminal/<target> (Side Panel live terminal) ────
  const termMatch = req.method === "GET" ? CHROME_TERMINAL_PATH.exec(path) : null;
  if (termMatch) {
    const pinnedOrigin = readPinnedChromeOrigin();
    const verdict = checkChromeUpgrade(req, peer, { pinnedOrigin, requireExtensionOrigin: true, requirePinnedOrigin: true, ...netPolicy });
    if (!verdict.allowed) {
      logWarn("chrome", "terminal_refused", { peer, reason: verdict.reason, origin: req.headers.get("origin") });
      return json({ ok: false, reason: verdict.reason, message: verdict.message }, 403);
    }
    if (!upgrade || (req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade.", { status: 426 });
    }
    const target = decodedOrNull(termMatch[1]);
    if (target === null) return new Response("Malformed terminal target.", { status: 400 });
    const h = await holdable(web(), target, { allowPlainShell: true });
    if (!h.ok) return new Response(h.why, { status: h.status });
    const opened = upgrade({
      kind: "terminal",
      web: web(),
      target,
      backend: h.backend,
      ref: h.ref,
      who: h.who,
      device: null,
      attachment: null,
      holding: false,
      closed: false,
      requireToken: ensureChromeToken(),
      requestOrigin: req.headers.get("origin"),
      originStamp: readPinnedChromeOriginStamp(),
      unregisterChrome: null,
    });
    return opened ? undefined : new Response("Expected a WebSocket upgrade.", { status: 426 });
  }

  // ── Public extension archive and its build id (LAN/loopback + Host guarded, no secret, so a plain `curl` loop can watch) ──
  if ((path === CHROME_EXTENSION_ZIP_PATH || path === CHROME_EXTENSION_BUILD_PATH) && req.method === "GET") {
    const verdict = checkChromeUpgrade(req, peer, { ...netPolicy, requireExtensionOrigin: false });
    if (!verdict.allowed) {
      logWarn("chrome", path === CHROME_EXTENSION_ZIP_PATH ? "zip_refused" : "extension_build_refused", { peer, reason: verdict.reason });
      return json({ ok: false, reason: verdict.reason, message: verdict.message }, 403);
    }
    if (path === CHROME_EXTENSION_BUILD_PATH) {
      const info = readExtensionBuildInfo();
      if (!info) return json({ ok: false, message: EXTENSION_NOT_BUILT }, 404);
      return json({ ok: true, buildId: info.buildId, version: info.version, versionName: info.versionName, extensionId: info.extensionId });
    }
    const pkg = packExtensionDistZip();
    if (!pkg) {
      return json({ ok: false, message: EXTENSION_NOT_BUILT }, 404);
    }
    return new Response(Buffer.from(pkg.zip), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="cuddy-canvas-extension.zip"',
        "cache-control": "no-store",
        "x-cuddy-extension-build": pkg.buildId,
      },
    });
  }

  // ── HTTP: /chrome/status & /chrome/rpc ─────────────────────────────────
  const expectedToken = ensureChromeToken();
  const pinnedOrigin = readPinnedChromeOrigin();
  const verdict = checkChromeHttp(req, peer, expectedToken, pinnedOrigin, netPolicy);
  if (!verdict.allowed) {
    logWarn("chrome", "http_refused", { path, peer, reason: verdict.reason });
    return json({ ok: false, reason: verdict.reason, message: verdict.message }, verdict.status);
  }

  if (path === CHROME_STATUS_PATH && req.method === "GET") {
    const extInfo = readExtensionBuildInfo();
    return json({
      ok: true,
      pinnedOrigin,
      extensionBuildId: extInfo?.buildId ?? null,
      extensionVersion: extInfo?.versionName ?? null,
      ...(await web().chrome.statusSnapshot()),
    });
  }

  if (path === CHROME_RPC_PATH && req.method === "POST") {
    return handleChromeRpcHttp(req, web().chrome);
  }

  if (path === CHROME_SEA_PATH && req.method === "GET") {
    try {
      return json({ ok: true, sea: await web().chrome.seaSnapshot() });
    } catch (err) {
      logWarn("chrome", "sea_read_failed", toErrorPayload(err));
      return json({ ok: false, error: { code: "SEA_UNREADABLE", message: err instanceof Error ? err.message : String(err) } }, 503);
    }
  }

  const sessionProject = CHROME_SESSION_PROJECT_PATH.exec(path);
  if (sessionProject && req.method === "POST") {
    return handleSessionProject(req, sessionProject[1], web().chrome);
  }

  if (pasteImageMatch && req.method === "POST") {
    return handleTerminalPasteImage(req, pasteImageMatch[1], web());
  }

  if (attachmentMatch && (req.method === "GET" || req.method === "HEAD")) {
    const [, threadId, messageId, index] = attachmentMatch;
    const file = web().chrome.threadAttachmentFile(threadId, messageId, Number(index));
    const served = file ? fencedFile(req, file) : null;
    if (!served) return json({ ok: false, message: "No such attachment." }, 404, corsHeaders(req));
    for (const [k, v] of Object.entries(corsHeaders(req))) served.headers.set(k, v);
    return served;
  }

  if (filePath && (req.method === "GET" || req.method === "HEAD")) {
    return handleFilePreview(req, url, path === CHROME_FILE_RAW_PATH, web());
  }

  return json({ ok: false, message: "Not found" }, 404);
}

function filePreviewRequestOf(url: URL): FilePreviewRequest {
  const q = url.searchParams;
  const int = (k: string) => {
    const n = Number(q.get(k));
    return q.has(k) && Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  return {
    path: q.get("path") ?? "",
    base: q.get("base"),
    session: q.get("session"),
    line: int("line"),
    endLine: int("endLine"),
    full: q.get("full") === "1",
  };
}

async function previewContextOf(web: WebContext): Promise<FilePreviewContext> {
  try {
    return filePreviewContext((await web.chrome.listResolvedSessions()).map((r) => r.summary));
  } catch (err) {
    // Without the live sessions their folders are not roots this time; projects and fixed roots still are.
    logWarn("chrome", "file_preview_sessions_unread", toErrorPayload(err));
    return filePreviewContext([]);
  }
}

/** `GET /chrome/file[/raw]`: a file an agent mentioned, confined to cuddy's roots and never a secret (core/file-preview.ts). */
async function handleFilePreview(req: Request, url: URL, raw: boolean, web: WebContext): Promise<Response> {
  const extra = corsHeaders(req);
  const ask = filePreviewRequestOf(url);
  const ctx = await previewContextOf(web);
  if (!raw) {
    const preview = readFilePreview(ask, ctx);
    if (preview.ok) return json(preview, 200, extra);
    const { status, ...body } = preview;
    return json(body, status, extra);
  }
  const image = locatePreviewImage(ask, ctx);
  if (!image.ok) {
    const { status, ...body } = image;
    return json(body, status, { ...extra, "x-content-type-options": "nosniff" });
  }
  const served = fencedFile(req, image);
  if (!served) return json({ ok: false, code: "NOT_FOUND", error: "The file changed while it was being opened." }, 409, extra);
  for (const [k, v] of Object.entries(extra)) served.headers.set(k, v);
  return served;
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const rawLength = req.headers.get("content-length");
  if (rawLength !== null) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) return "too_large";
  }
  if (!req.body) {
    const buf = new Uint8Array(await req.arrayBuffer());
    return buf.byteLength > maxBytes ? "too_large" : buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function handleTerminalPasteImage(req: Request, rawTarget: string, web: WebContext): Promise<Response> {
  const extra = corsHeaders(req);
  const target = decodedOrNull(rawTarget);
  if (target === null) {
    return json({ ok: false, error: { code: "USAGE", message: "Malformed terminal target." } }, 400, extra);
  }

  const mime = (req.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  const mimeExt = PASTE_IMAGE_MIME_TO_EXT[mime];
  if (!mimeExt) {
    return json(
      {
        ok: false,
        error: {
          code: "UNSUPPORTED_MEDIA_TYPE",
          message: "Unsupported image type. Allowed: image/png, image/jpeg, image/webp, image/gif.",
        },
      },
      415,
      extra,
    );
  }

  const bytes = await readBoundedBytes(req, MAX_PASTE_IMAGE_BYTES);
  if (bytes === "too_large") {
    return json(
      { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "Image exceeds the 8 MB upload limit." } },
      413,
      extra,
    );
  }
  if (bytes.byteLength === 0) {
    return json({ ok: false, error: { code: "USAGE", message: "Image body is empty." } }, 400, extra);
  }

  const h = await holdable(web, target, { allowPlainShell: true });
  if (!h.ok) {
    return json(
      {
        ok: false,
        error: {
          code: h.status === 404 ? "TARGET_NOT_FOUND" : "UNAVAILABLE",
          message: h.why,
        },
      },
      h.status,
      extra,
    );
  }

  const backend = web.verbs.backends[h.backend];
  if (!backend?.putFile) {
    return json(
      {
        ok: false,
        error: {
          code: "UNSUPPORTED",
          message: `${backend?.label ?? h.backend} does not support pasting image files.`,
        },
      },
      501,
      extra,
    );
  }

  const rawNameHeader = req.headers.get("x-filename") ?? "";
  const decodedName = decodedOrNull(rawNameHeader) ?? rawNameHeader;
  const filename = sanitizePutFilename(decodedName, mimeExt);

  try {
    const result = await backend.putFile(h.ref, { filename, bytes }, req.signal);
    return json({ ok: true, path: result.path, bytes: result.bytes ?? bytes.byteLength }, 200, extra);
  } catch (err) {
    if (err instanceof CuddyError) {
      const status =
        err.code === "TERMINAL_GONE" || err.code === "HC_NOT_FOUND" || err.code === "HC_FINISHED"
          ? 404
          : err.code === "USAGE" || err.code === "HC_INVALID_PARAMS"
            ? 400
            : 502;
      return json(
        {
          ok: false,
          error: { code: err.code, message: err.message, ...(err.detail?.hint ? { hint: err.detail.hint } : {}) },
        },
        status,
        extra,
      );
    }
    logWarn("chrome", "paste_image_crash", toErrorPayload(err));
    return json(
      { ok: false, error: { code: "INTERNAL", message: err instanceof Error ? err.message : String(err) } },
      500,
      extra,
    );
  }
}

async function handleChromeRpcHttp(req: Request, bridge: ChromeBridge): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ ok: false, error: { code: "USAGE", message: "Request body must be a JSON object." } }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: { code: "USAGE", message: "Request body is not valid JSON." } }, 400);
  }

  const method = body.method;
  const rawCaller =
    typeof body.caller === "object" && body.caller !== null && !Array.isArray(body.caller)
      ? (body.caller as Record<string, unknown>)
      : {};
  const caller = {
    sessionKey: typeof rawCaller.sessionKey === "string" ? rawCaller.sessionKey : null,
    runId: typeof rawCaller.runId === "number" && Number.isSafeInteger(rawCaller.runId) ? rawCaller.runId : null,
    hcTerminalId: typeof rawCaller.hcTerminalId === "string" ? rawCaller.hcTerminalId : null,
    folder: typeof rawCaller.folder === "string" ? rawCaller.folder : null,
    ...(rawCaller.actor === "you" || rawCaller.actor === "agent" ? { actor: rawCaller.actor } : {}),
  };
  const args = (typeof body.args === "object" && body.args !== null ? body.args : {}) as Record<string, unknown>;

  try {
    if (method === "browser_tabs") {
      return json({ ok: true, ...(await bridge.mcpListTabs(caller)) });
    }
    if (method === "browser_connect") {
      const tabId = args.tab_id;
      if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0) {
        throw new CuddyError("browser_connect needs an integer tab_id.", "USAGE");
      }
      return json({ ok: true, ...(await bridge.mcpConnectTab(tabId, caller)) });
    }
    if (method === "browser_snapshot") {
      const tabId = args.tab_id === undefined ? null : args.tab_id;
      if (tabId !== null && (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0)) {
        throw new CuddyError("browser_snapshot's tab_id must be an integer.", "USAGE");
      }
      const includeDom = args.include_dom === undefined ? true : Boolean(args.include_dom);
      return json({ ok: true, ...(await bridge.mcpSnapshot(tabId, caller, includeDom)) });
    }
    if (isBrowserActionMethod(method)) {
      const parsed = parseBrowserAction(method, args);
      if (!parsed.ok) throw new CuddyError(parsed.error, "USAGE");
      return json({ ok: true, ...(await bridge.mcpAct(parsed.value.tabId, caller, parsed.value.action)) });
    }
    if (isDiagnosticsMethod(method)) {
      const parsed = parseDiagnosticsQuery(method, args);
      if (!parsed.ok) throw new CuddyError(parsed.error, "USAGE");
      return json({ ok: true, ...(await bridge.mcpDiagnostics(parsed.value, caller)) });
    }
    if (method === "browser_threads" || method === "threads.list") {
      await bridge.requireCallerTasksEnabled(caller);
      const url = args.url === undefined ? undefined : args.url;
      if (url !== undefined && typeof url !== "string") {
        throw new CuddyError("browser_threads's url must be a string.", "USAGE");
      }
      const rawTicket = args.ticketSlug ?? args.ticket_slug;
      if (rawTicket !== undefined && typeof rawTicket !== "string") {
        throw new CuddyError("browser_threads's ticketSlug must be a string.", "USAGE");
      }
      const ticketSlug = typeof rawTicket === "string" && rawTicket.trim() ? rawTicket.trim() : undefined;
      const status = parseThreadStatusFilter(args.status);
      const limit = args.limit === undefined ? undefined : args.limit;
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) {
        throw new CuddyError("browser_threads's limit must be a positive integer.", "USAGE");
      }
      return json({ ok: true, ...bridge.mcpListThreads({ url, ticketSlug, status, limit }) });
    }
    if (method === "browser_thread_get" || method === "threads.get") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawId = args.thread_id ?? args.threadId;
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new CuddyError("threads.get needs a non-empty thread_id.", "USAGE");
      }
      return json({ ok: true, ...bridge.mcpGetThread(rawId) });
    }
    if (method === "browser_thread_create" || method === "thread.create") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawBody = args.body !== undefined ? args.body : args.message;
      const rawTicket = args.ticketSlug !== undefined ? args.ticketSlug : args.ticket_slug;
      const rawPageUrl =
        args.pageUrl !== undefined ? args.pageUrl : args.page_url !== undefined ? args.page_url : args.url;
      const rawPageTitle = args.pageTitle !== undefined ? args.pageTitle : args.page_title;
      const rawSession =
        args.sessionId !== undefined ? args.sessionId : args.session_id !== undefined ? args.session_id : args.session;
      const rawReply = args.reply;
      const rawAuthor = args.author;
      const rawAuthorLabel = args.authorLabel !== undefined ? args.authorLabel : args.author_label;
      const rawStatus = args.status;

      if (typeof rawBody !== "string" || !rawBody.trim()) {
        throw new CuddyError("browser_thread_create needs a non-empty body.", "USAGE");
      }
      if (rawTicket !== undefined && rawTicket !== null && typeof rawTicket !== "string") {
        throw new CuddyError("browser_thread_create's ticketSlug must be a string.", "USAGE");
      }
      if (rawPageUrl !== undefined && rawPageUrl !== null && typeof rawPageUrl !== "string") {
        throw new CuddyError("browser_thread_create's pageUrl must be a string.", "USAGE");
      }
      if (rawPageTitle !== undefined && rawPageTitle !== null && typeof rawPageTitle !== "string") {
        throw new CuddyError("browser_thread_create's pageTitle must be a string.", "USAGE");
      }
      if (rawSession !== undefined && rawSession !== null && typeof rawSession !== "string") {
        throw new CuddyError("browser_thread_create's sessionId must be a string.", "USAGE");
      }
      if (rawReply !== undefined && rawReply !== null && typeof rawReply !== "string") {
        throw new CuddyError("browser_thread_create's reply must be a string.", "USAGE");
      }
      if (rawAuthorLabel !== undefined && rawAuthorLabel !== null && typeof rawAuthorLabel !== "string") {
        throw new CuddyError("browser_thread_create's authorLabel must be a string.", "USAGE");
      }
      let author: AnnotationThreadAuthor | undefined;
      if (rawAuthor !== undefined && rawAuthor !== null && rawAuthor !== "") {
        if (typeof rawAuthor !== "string") {
          throw new CuddyError('browser_thread_create\'s author must be "user" or "agent".', "USAGE");
        }
        const a = rawAuthor.trim().toLowerCase();
        if (a !== "user" && a !== "agent") {
          throw new CuddyError('browser_thread_create\'s author must be "user" or "agent".', "USAGE");
        }
        author = a;
      }
      let status: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
      if (rawStatus !== undefined && rawStatus !== null && rawStatus !== "") {
        if (typeof rawStatus !== "string") {
          throw new CuddyError('browser_thread_create\'s status must be "open", "acknowledged", or "done".', "USAGE");
        }
        const normalized = normalizeThreadStatus(rawStatus);
        if (normalized !== "open" && normalized !== "acknowledged" && normalized !== "done") {
          throw new CuddyError('browser_thread_create\'s status must be "open", "acknowledged", or "done".', "USAGE");
        }
        status = normalized;
      }
      const ticketSlug =
        rawTicket === undefined ? undefined : typeof rawTicket === "string" && rawTicket.trim() ? rawTicket.trim() : null;
      const sessionId =
        rawSession === undefined ? undefined : typeof rawSession === "string" && rawSession.trim() ? rawSession.trim() : null;
      const reply = rawReply === undefined || rawReply === null ? undefined : rawReply.trim() || undefined;
      return json({
        ok: true,
        ...(await bridge.createNoteThread(
          {
            body: rawBody,
            ...(rawPageUrl !== undefined ? { pageUrl: rawPageUrl } : {}),
            ...(typeof rawPageTitle === "string" ? { pageTitle: rawPageTitle } : {}),
            ...(ticketSlug !== undefined ? { ticketSlug } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(author !== undefined ? { author } : {}),
            ...(rawAuthorLabel !== undefined ? { authorLabel: rawAuthorLabel } : {}),
            ...(reply !== undefined ? { reply } : {}),
            ...(status !== undefined ? { status } : {}),
          },
          caller,
        )),
      });
    }
    if (method === "browser_reply" || method === "thread.reply") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawId = args.thread_id ?? args.threadId;
      const rawMsg = args.message ?? args.body;
      const rawTicket = args.ticketSlug !== undefined ? args.ticketSlug : args.ticket_slug;
      const rawStatus = args.status;
      const doneFlag = args.done === true;
      const rawAuthor = args.author;
      const rawAuthorLabel = args.authorLabel !== undefined ? args.authorLabel : args.author_label;
      const rawUserReply = args.userReply !== undefined ? args.userReply : args.user_reply;
      const rawUserAuthorLabel =
        args.userAuthorLabel !== undefined ? args.userAuthorLabel : args.user_author_label;

      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new CuddyError("browser_reply needs a non-empty threadId.", "USAGE");
      }
      if (typeof rawMsg !== "string" || !rawMsg.trim()) {
        throw new CuddyError("browser_reply needs a non-empty message.", "USAGE");
      }
      if (rawTicket !== undefined && rawTicket !== null && typeof rawTicket !== "string") {
        throw new CuddyError("browser_reply's ticketSlug must be a string.", "USAGE");
      }
      if (rawAuthorLabel !== undefined && rawAuthorLabel !== null && typeof rawAuthorLabel !== "string") {
        throw new CuddyError("browser_reply's authorLabel must be a string.", "USAGE");
      }
      if (rawUserReply !== undefined && rawUserReply !== null && typeof rawUserReply !== "string") {
        throw new CuddyError("browser_reply's userReply must be a string.", "USAGE");
      }
      if (rawUserAuthorLabel !== undefined && rawUserAuthorLabel !== null && typeof rawUserAuthorLabel !== "string") {
        throw new CuddyError("browser_reply's userAuthorLabel must be a string.", "USAGE");
      }

      let author: AnnotationThreadAuthor = "agent";
      if (rawAuthor !== undefined && rawAuthor !== null && rawAuthor !== "") {
        if (typeof rawAuthor !== "string") {
          throw new CuddyError('browser_reply\'s author must be "agent" or "user".', "USAGE");
        }
        const a = rawAuthor.trim().toLowerCase();
        if (a !== "agent" && a !== "user") {
          throw new CuddyError('browser_reply\'s author must be "agent" or "user".', "USAGE");
        }
        author = a;
      }

      const userReply = typeof rawUserReply === "string" && rawUserReply.trim() ? rawUserReply.trim() : undefined;
      if (rawUserReply !== undefined && rawUserReply !== null && !userReply) {
        throw new CuddyError("browser_reply's userReply cannot be empty.", "USAGE");
      }
      if (author === "user" && userReply) {
        throw new CuddyError('Cannot combine author "user" with userReply.', "USAGE");
      }

      let replyStatus: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
      if (rawStatus !== undefined && rawStatus !== null && rawStatus !== "") {
        if (typeof rawStatus !== "string") {
          throw new CuddyError(
            author === "user"
              ? 'browser_reply\'s status must be "open", "acknowledged", or "done".'
              : 'browser_reply\'s status must be "acknowledged" or "done".',
            "USAGE",
          );
        }
        const normalized = normalizeThreadStatus(rawStatus);
        if (normalized === null || normalized === "resolved" || (author === "agent" && normalized === "open")) {
          throw new CuddyError(
            author === "user"
              ? 'browser_reply\'s status must be "open", "acknowledged", or "done".'
              : 'browser_reply\'s status must be "acknowledged" or "done".',
            "USAGE",
          );
        }
        replyStatus = normalized;
      }
      if (doneFlag) {
        if (author === "user") {
          throw new CuddyError('Cannot combine done: true with author: "user".', "USAGE");
        }
        if (replyStatus && replyStatus !== "done") {
          throw new CuddyError("Cannot combine done: true with status: \"acknowledged\".", "USAGE");
        }
        replyStatus = "done";
      }
      const ticketSlug =
        rawTicket === undefined ? undefined : typeof rawTicket === "string" && rawTicket.trim() ? rawTicket.trim() : null;
      return json({
        ok: true,
        ...(await bridge.mcpReplyThread(rawId, rawMsg, caller, {
          author,
          ...(typeof rawAuthorLabel === "string" ? { authorLabel: rawAuthorLabel } : {}),
          ...(userReply !== undefined ? { userReply } : {}),
          ...(typeof rawUserAuthorLabel === "string" ? { userAuthorLabel: rawUserAuthorLabel } : {}),
          ...(ticketSlug !== undefined ? { ticketSlug } : {}),
          ...(replyStatus !== undefined ? { status: replyStatus } : {}),
        })),
      });
    }
    if (method === "browser_done" || method === "thread.done") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawId = args.thread_id ?? args.threadId;
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new CuddyError("browser_done needs a non-empty thread_id.", "USAGE");
      }
      return json({ ok: true, ...bridge.mcpMarkDone(rawId) });
    }
    if (method === "threads.ticket_done") {
      const rawSlug = args.ticket_slug ?? args.ticketSlug;
      if (typeof rawSlug !== "string" || !rawSlug.trim()) {
        throw new CuddyError("threads.ticket_done needs a non-empty ticketSlug.", "USAGE");
      }
      return json({ ok: true, ...bridge.promoteThreadsForTicketDone(rawSlug.trim()) });
    }
    if (method === "browser_link" || method === "thread.link") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawId = args.thread_id ?? args.threadId;
      const rawTicket = args.ticketSlug !== undefined ? args.ticketSlug : args.ticket_slug;
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new CuddyError("browser_link needs a non-empty thread_id.", "USAGE");
      }
      if (rawTicket !== null && rawTicket !== undefined && typeof rawTicket !== "string") {
        throw new CuddyError("browser_link's ticketSlug must be a string or null.", "USAGE");
      }
      const ticketSlug = typeof rawTicket === "string" && rawTicket.trim() ? rawTicket.trim() : null;
      return json({ ok: true, ...bridge.mcpLinkThread(rawId, ticketSlug) });
    }
    if (method === "browser_resolve" || method === "thread.resolve" || method === "thread.reopen") {
      await bridge.requireCallerTasksEnabled(caller);
      const rawId = args.thread_id ?? args.threadId;
      if (typeof rawId !== "string" || !rawId.trim()) {
        throw new CuddyError("browser_resolve needs a non-empty thread_id.", "USAGE");
      }
      const reopen = method === "thread.reopen" ? true : Boolean(args.reopen);
      return json({ ok: true, ...bridge.mcpResolveThread(rawId, reopen) });
    }
    throw new CuddyError(`Unknown Chrome RPC method "${String(method)}".`, "USAGE");
  } catch (err) {
    if (err instanceof CuddyError) {
      const status = err.code === "USAGE" ? 400 : err.code.endsWith("NOT_FOUND") ? 404 : 409;
      return json(
        { ok: false, error: { code: err.code, message: err.message, ...(err.detail?.hint ? { hint: err.detail.hint } : {}) } },
        status,
      );
    }
    logWarn("chrome", "rpc_http_crash", toErrorPayload(err));
    return json({ ok: false, error: { code: "INTERNAL", message: err instanceof Error ? err.message : String(err) } }, 500);
  }
}

/** The project a `session.setProject` asks for: a name, or null (or "") to take the chat off its project; undefined when malformed. */
function askedProject(raw: unknown): string | null | undefined {
  if (raw === null || raw === "") return null;
  return typeof raw === "string" ? raw : undefined;
}

/** HTTP's session.setProject: `{ "project": "<name>" | null }` → `{ ok, target, project, was }`. */
async function handleSessionProject(req: Request, rawTarget: string, bridge: ChromeBridge): Promise<Response> {
  const target = decodedOrNull(rawTarget);
  const body = (await req.json().catch(() => null)) as { project?: unknown } | null;
  const project = askedProject(body?.project);
  if (target === null || project === undefined) {
    return json({ ok: false, error: { code: "BAD_REQUEST", message: 'Send { "project": "<name>" } to map the chat, or { "project": null } to take it off its project.' } }, 400);
  }
  try {
    const m = await bridge.setSessionProject(target, project);
    return json({ ok: true, target: m.terminal, project: m.project, was: m.was });
  } catch (err) {
    const e = err instanceof CuddyError ? err : null;
    const status = e?.code === "TERMINAL_GONE" ? 404 : e ? 400 : 500;
    const message = err instanceof Error ? err.message : String(err);
    return json({ ok: false, error: { code: e?.code ?? "ERROR", message, ...(e?.detail?.hint ? { hint: e.detail.hint } : {}) } }, status);
  }
}

// ── WebSocket handler for /chrome/ws ────────────────────────────────────────

function sendMsg(ws: ServerWebSocket<ChromeControlSocket>, msg: ServerMessage): void {
  if (ws.readyState === 1) ws.sendText(JSON.stringify(msg));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseThreadStatusFilter(raw: unknown): AnnotationThreadStatus | "active" | "all" | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "active" || trimmed === "all") return trimmed;
    const normalized = normalizeThreadStatus(trimmed);
    if (normalized) return normalized;
  }
  throw new CuddyError(
    'Thread status must be one of "open", "acknowledged", "done", "resolved", "active", or "all".',
    "USAGE",
  );
}

/** Verify an authenticated Chrome socket's token and pinned origin (including file stamp) are still valid on disk. */
function checkChromeControlCredentials(s: ChromeControlSocket): string | null {
  const currentToken = readChromeToken();
  if (!currentToken || !tokensEqual(s.expectedToken, currentToken)) return "token rotated";
  if (s.requestOrigin) {
    const currentPinned = readPinnedChromeOrigin();
    const currentStamp = readPinnedChromeOriginStamp();
    if (
      !currentPinned ||
      currentPinned.toLowerCase() !== s.requestOrigin.toLowerCase() ||
      (s.originStamp !== null && currentStamp !== s.originStamp)
    ) {
      return "origin not pinned";
    }
  }
  return null;
}

const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** A reply's attached screenshot as sent (both fields strings, or neither there), or why not. What it holds is the bridge's to check. */
function replyImageOf(msg: Record<string, unknown>): ReplyImage | string {
  const { imageBase64, imageMime } = msg;
  if (imageBase64 === undefined && imageMime === undefined) return {};
  if (typeof imageBase64 !== "string" || typeof imageMime !== "string") return `${String(msg.type)}: imageBase64 and imageMime go together, both strings.`;
  return { imageBase64, imageMime };
}

/** What a task.create, task.update, task.status or task.reply does to the ledger (never a terminal), or why it is malformed. */
function taskMutation(msg: Record<string, unknown>): ((bridge: ChromeBridge) => ChromeTaskSummary) | string {
  if (msg.type === "task.create") {
    const { ticketSlug, title, body } = msg;
    if (!nonBlank(ticketSlug) || !nonBlank(title) || (body !== undefined && typeof body !== "string")) {
      return "task.create requires non-empty ticketSlug and title, and body as a string when given.";
    }
    return (bridge) => bridge.createTaskFromPanel({ ticketSlug, title, body: body ?? null });
  }
  if (msg.type === "task.update") {
    const { taskId, title } = msg;
    if (!nonBlank(taskId) || !nonBlank(title)) {
      return "task.update requires non-empty taskId and title.";
    }
    return (bridge) => bridge.updateTaskFromPanel({ taskId, title });
  }
  if (msg.type === "task.status") {
    const { taskId, action } = msg;
    if (!nonBlank(taskId) || !(CHROME_TASK_ACTIONS as readonly unknown[]).includes(action)) {
      return `task.status requires non-empty taskId and action (${CHROME_TASK_ACTIONS.join(" | ")}).`;
    }
    return (bridge) => bridge.changeTaskFromPanel(taskId, action as ChromeTaskAction);
  }
  const { taskId, body } = msg;
  if (!nonBlank(taskId) || !nonBlank(body)) return "task.reply requires non-empty taskId and body.";
  const image = replyImageOf(msg);
  if (typeof image === "string") return image;
  return (bridge) => bridge.replyToTaskFromPanel(taskId, body, image);
}

/** What a task.unblock_reply asks, or why it is malformed. Whether the task is blocked is the bridge's to refuse. */
function unblockReply(msg: Record<string, unknown>): ({ taskId: string; body: string; sessionId: string | null } & ReplyImage) | string {
  const { taskId, body, sessionId } = msg;
  if (!nonBlank(taskId) || !nonBlank(body) || (sessionId !== undefined && sessionId !== null && typeof sessionId !== "string")) {
    return "task.unblock_reply requires non-empty taskId and body, and sessionId as a string when given.";
  }
  const image = replyImageOf(msg);
  if (typeof image === "string") return image;
  return { taskId, body, sessionId: typeof sessionId === "string" ? sessionId : null, ...image };
}

/** What an annotation.triage asks, or why it is malformed. Whether it may be done (still pending, a task of its ticket) is the store's to refuse. */
function annotationTriage(
  msg: Record<string, unknown>,
): { annotationId: string; action: ChromeAnnotationTriageAction; taskId?: string; title?: string; reason?: string; ticketSlug?: string; force?: boolean } | string {
  const { annotationId, action, taskId, title, reason, ticketSlug, force } = msg;
  const optionalText = (v: unknown) => v === undefined || typeof v === "string";
  if (
    !nonBlank(annotationId) ||
    !(CHROME_ANNOTATION_TRIAGE_ACTIONS as readonly unknown[]).includes(action) ||
    ![taskId, title, reason, ticketSlug].every(optionalText) ||
    (force !== undefined && typeof force !== "boolean")
  ) {
    return `annotation.triage requires non-empty annotationId and action (${CHROME_ANNOTATION_TRIAGE_ACTIONS.join(" | ")}), taskId/title/reason/ticketSlug as strings, and force as boolean when given.`;
  }
  if (action === "attach" && !nonBlank(taskId)) return "annotation.triage attach requires non-empty taskId.";
  return {
    annotationId,
    action: action as ChromeAnnotationTriageAction,
    ...(nonBlank(taskId) ? { taskId } : {}),
    ...(nonBlank(title) ? { title } : {}),
    ...(nonBlank(reason) ? { reason } : {}),
    ...(nonBlank(ticketSlug) ? { ticketSlug } : {}),
    ...(force === true ? { force: true } : {}),
  };
}

const LOOP_ACTIONS: readonly string[] = ["skip", "require", "amend"];

/**
 * The change a loop.action asks of a ticket's loop, or why it is malformed.
 * What the change itself may be (a step the loop has, ops that keep it a
 * graph) is the loop store's to refuse, as for any writer.
 */
function loopAction(msg: Record<string, unknown>): { ticketSlug: string; change: LoopChange } | string {
  const { ticketSlug, action, stepId, reason, ops, expectedRevision } = msg;
  if (!nonBlank(ticketSlug) || !LOOP_ACTIONS.includes(action as string)) return `loop.action requires non-empty ticketSlug and action (${LOOP_ACTIONS.join(" | ")}).`;
  if (action === "skip") {
    if (!nonBlank(stepId) || !nonBlank(reason)) return "loop.action skip requires non-empty stepId and reason.";
    return { ticketSlug, change: { type: "skip", id: stepId, reason } };
  }
  if (action === "require") {
    if (!nonBlank(stepId)) return "loop.action require requires non-empty stepId.";
    return { ticketSlug, change: { type: "require", id: stepId } };
  }
  if (!Array.isArray(ops) || !nonBlank(reason) || (expectedRevision !== undefined && !Number.isSafeInteger(expectedRevision))) {
    return "loop.action amend requires ops as a list, a non-empty reason, and expectedRevision as a whole number when given.";
  }
  return { ticketSlug, change: { type: "amend", ops, reason, ...(expectedRevision !== undefined ? { expectedRevision: expectedRevision as number } : {}) } };
}

/** A tickets.list's query as the bridge takes it, or why it is malformed. Which statuses exist is the bridge's to refuse. */
function ticketQuery(msg: Record<string, unknown>): ChromeTicketQuery | string {
  const { project, statuses, period, cursor, limit } = msg;
  if (
    (project !== undefined && typeof project !== "string") ||
    (statuses !== undefined && !(Array.isArray(statuses) && statuses.every((s) => typeof s === "string"))) ||
    (period !== undefined && period !== "all" && period !== "today") ||
    (cursor !== undefined && typeof cursor !== "string") ||
    (limit !== undefined && !Number.isSafeInteger(limit))
  ) {
    return "tickets.list takes project as a string, statuses as a list of strings, period as all | today, cursor as a string and limit as a whole number, each when given.";
  }
  return {
    ...(nonBlank(project) ? { project } : {}),
    ...(statuses !== undefined ? { statuses: statuses as ChromeTicketQuery["statuses"] } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit: limit as number } : {}),
  };
}

/** An insights.get's query, or why it is malformed. A blank project is every project's, as null is. */
function insightsQuery(msg: Record<string, unknown>): { rangeDays?: InsightsRangeDays; project: string | null } | string {
  const { rangeDays, project } = msg;
  if ((rangeDays !== undefined && !(INSIGHTS_RANGE_DAYS as readonly unknown[]).includes(rangeDays)) || (project !== undefined && project !== null && typeof project !== "string")) {
    return `insights.get takes rangeDays as ${INSIGHTS_RANGE_DAYS.join(" | ")} and project as a string or null, each when given.`;
  }
  return { ...(rangeDays !== undefined ? { rangeDays: rangeDays as InsightsRangeDays } : {}), project: nonBlank(project) ? project.trim() : null };
}

/** An insights.config's change, or why it is malformed. What the names may be is the telemetry store's to refuse, as for any writer. */
function insightsConfig(msg: Record<string, unknown>): { enabled?: boolean; excludedProjects?: string[] } | string {
  const { enabled, excludedProjects } = msg;
  if (
    (enabled === undefined && excludedProjects === undefined) ||
    (enabled !== undefined && typeof enabled !== "boolean") ||
    (excludedProjects !== undefined && !(Array.isArray(excludedProjects) && excludedProjects.every(nonBlank)))
  ) {
    return "insights.config takes enabled as a boolean and excludedProjects as a list of non-empty project names: at least one of them.";
  }
  return { ...(enabled !== undefined ? { enabled } : {}), ...(excludedProjects !== undefined ? { excludedProjects: excludedProjects as string[] } : {}) };
}

/** The answer each insights request is refused with when the socket's credential was revoked. */
const INSIGHTS_RESULT_TYPES = {
  "insights.get": "insights.result",
  "insights.config": "insights.config.result",
  "insights.clear": "insights.clear.result",
  "insights.ticket": "insights.ticket.result",
} as const;

const isInsightsRequest = (type: unknown): type is keyof typeof INSIGHTS_RESULT_TYPES => typeof type === "string" && Object.hasOwn(INSIGHTS_RESULT_TYPES, type);

/** The answer each draft, workspace and backend request is refused with when the socket's credential was revoked. */
const DRAFT_RESULT_TYPES = {
  "session.adopt_draft": "session.adopt_draft.result",
  "session.configure": "session.configure.result",
  "session.detach": "session.detach.result",
  "ticket.promote": "ticket.promote.result",
  "ticket.workspace_create": "ticket.workspace_create.result",
  "backend.select": "backend.select.result",
} as const;

const isDraftRequest = (type: unknown): type is keyof typeof DRAFT_RESULT_TYPES => typeof type === "string" && Object.hasOwn(DRAFT_RESULT_TYPES, type);

/** The answer each settings, projects, cuddy.yaml, and doctor request is refused with when the socket's credential was revoked. */
const SETTINGS_RESULT_TYPES = {
  "settings.config.get": "settings.config.result",
  "settings.config.set": "settings.config.set.result",
  "settings.projects.list": "settings.projects.list.result",
  "settings.project.add": "settings.project.add.result",
  "settings.project.edit": "settings.project.edit.result",
  "settings.project.archive": "settings.project.archive.result",
  "settings.project.yaml.get": "settings.project.yaml.result",
  "settings.project.yaml.save": "settings.project.yaml.save.result",
  "settings.doctor.run": "settings.doctor.result",
} as const;

const isSettingsRequest = (type: unknown): type is keyof typeof SETTINGS_RESULT_TYPES =>
  typeof type === "string" && Object.hasOwn(SETTINGS_RESULT_TYPES, type);

function settingsError(err: unknown): { error: string; code?: string } {
  return {
    error: errorMessageOf(err),
    ...(err instanceof CuddyError ? { code: err.code } : {}),
  };
}

function settingsFieldError(err: unknown): { error: string; code?: string; field?: string } {
  return {
    ...settingsError(err),
    ...(err instanceof CuddyError && err.detail?.field ? { field: err.detail.field } : {}),
  };
}

/** Strictly validate a WS `features` patch (plain object, own boolean keys strictly in tasks|loop|telemetry). */
function parseFeaturesPatchArg(
  raw: unknown,
  opts: { requireNonEmpty?: boolean } = {},
): { ok: true; value: HarnessFeaturesPatch } | { ok: false; error: string } {
  return validateHarnessFeaturesPatch(raw, opts);
}

/** A session.adopt_draft's ask, or why it is malformed: a session key, and title, project, initialTask and features each of its type when given. */
function adoptDraftAsk(
  msg: Record<string, unknown>,
): { sessionKey: string; title?: string; project?: string | null; initialTask?: { title: string; body?: string }; features?: HarnessFeaturesPatch } | string {
  const { sessionKey, title, project, initialTask, features } = msg;
  const task = initialTask === undefined ? undefined : isPlainObject(initialTask) && nonBlank(initialTask.title) && (initialTask.body === undefined || typeof initialTask.body === "string") ? initialTask : null;
  if (!nonBlank(sessionKey) || (title !== undefined && typeof title !== "string") || (project !== undefined && project !== null && typeof project !== "string") || task === null) {
    return "session.adopt_draft requires a non-empty sessionKey, and title as a string, project as a string or null, and initialTask as { title, body? } with a non-empty title, each when given.";
  }
  let parsedFeatures: HarnessFeaturesPatch | undefined;
  if (features !== undefined) {
    const checked = parseFeaturesPatchArg(features, { requireNonEmpty: false });
    if (!checked.ok) return checked.error;
    parsedFeatures = checked.value;
  }
  return {
    sessionKey,
    ...(title !== undefined ? { title } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(task ? { initialTask: { title: task.title as string, ...(task.body !== undefined ? { body: task.body as string } : {}) } } : {}),
    ...(parsedFeatures !== undefined ? { features: parsedFeatures } : {}),
  };
}

const errorMessageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function validateSelectionSend(raw: unknown): SelectionSend | null {
  if (!isPlainObject(raw)) return null;
  const { sessionKey, text, pageUrl, pageTitle } = raw;
  if (typeof sessionKey !== "string" || typeof text !== "string" || typeof pageUrl !== "string") return null;
  return { sessionKey, text, pageUrl, pageTitle: typeof pageTitle === "string" ? pageTitle : "" };
}

/** The `feedback.result` replies for one user Send (`feedback.send` or `selection.send`): its verdict, or the error it threw. */
function answerFeedback(ws: ServerWebSocket<ChromeControlSocket>, requestId: string) {
  return {
    result: (r: FeedbackDispatchResult) =>
      sendMsg(ws, { type: "feedback.result", requestId, status: r.status, briefPath: r.briefPath, threadIds: r.threadIds, annotationIds: r.annotationIds, message: r.message }),
    failure: (err: unknown) =>
      sendMsg(ws, { type: "feedback.result", requestId, status: "error", message: err instanceof Error ? err.message : String(err) }),
  };
}

function validateFeedbackBatch(raw: unknown): FeedbackBatch | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.sessionKey !== "string" ||
    typeof raw.url !== "string" ||
    typeof raw.message !== "string" ||
    !Array.isArray(raw.pins) ||
    !isPlainObject(raw.viewport)
  ) {
    return null;
  }
  const vp = raw.viewport;
  if (typeof vp.width !== "number" || typeof vp.height !== "number" || typeof vp.dpr !== "number") return null;
  const pins: FeedbackPin[] = [];
  for (const p of raw.pins) {
    if (!isPlainObject(p)) return null;
    if (
      typeof p.id !== "string" ||
      typeof p.index !== "number" ||
      !Number.isInteger(p.index) ||
      p.index < 1 ||
      p.index > 10_000 ||
      (p.kind !== "element" && p.kind !== "group" && p.kind !== "region") ||
      typeof p.url !== "string" ||
      typeof p.note !== "string" ||
      !Array.isArray(p.elements) ||
      !isPlainObject(p.regionRect) ||
      !isPlainObject(p.viewport)
    ) {
      return null;
    }
    pins.push(p as unknown as FeedbackPin);
  }
  return {
    id: typeof raw.id === "string" ? raw.id : `batch-${Date.now()}`,
    sessionKey: raw.sessionKey,
    tabId: typeof raw.tabId === "number" && Number.isInteger(raw.tabId) ? raw.tabId : null,
    url: raw.url,
    title: typeof raw.title === "string" ? raw.title : "",
    viewport: { width: vp.width, height: vp.height, dpr: vp.dpr },
    message: raw.message,
    pins,
    viewportPngBase64: typeof raw.viewportPngBase64 === "string" ? raw.viewportPngBase64 : null,
    ...(typeof raw.ticketSlug === "string" && raw.ticketSlug.trim() ? { ticketSlug: raw.ticketSlug.trim() } : {}),
    ...withPageErrors(raw.pageErrors),
  };
}

/** An annotation's page errors as cuddy serve trusts them: re-sanitized, failures only, or nothing at all. */
function withPageErrors(raw: unknown): Pick<FeedbackBatch, "pageErrors"> {
  const pageErrors = sanitizePageErrorDigest(raw);
  return pageErrors ? { pageErrors } : {};
}

export const chromeControlSocketHandler: WebSocketHandler<ChromeControlSocket> = {
  open(ws) {
    ws.data.authTimer = setTimeout(() => {
      if (!ws.data.authed) {
        sendMsg(ws, { type: "error", code: "AUTH_TIMEOUT", message: "Authenticate with hello before sending messages." });
        ws.close(1008, "auth timeout");
      }
    }, AUTH_TIMEOUT_MS);
  },
  message(ws, raw) {
    try {
      if (typeof raw !== "string") {
        ws.close(1003, "text frames only");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendMsg(ws, { type: "error", code: "BAD_JSON", message: "Message must be JSON." });
        ws.close(1003, "bad json");
        return;
      }
      if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
        sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "Message must be a JSON object with a string type." });
        ws.close(1003, "bad message");
        return;
      }
      const msg = parsed;

      const s = ws.data;
      if (!s.authed) {
        const currentToken = readChromeToken();
        if (
          msg.type !== "hello" ||
          typeof msg.token !== "string" ||
          !currentToken ||
          !tokensEqual(msg.token, s.expectedToken) ||
          !tokensEqual(msg.token, currentToken)
        ) {
          sendMsg(ws, { type: "error", code: "UNAUTHORIZED", message: "Invalid or missing cuddy Chrome token." });
          ws.close(1008, "unauthorized");
          return;
        }
        if (s.requestOrigin) {
          // Re-check against disk at hello time so two concurrent opens cannot bypass origin pinning.
          const pinned = readPinnedChromeOrigin();
          if (pinned && pinned.toLowerCase() !== s.requestOrigin.toLowerCase()) {
            sendMsg(ws, { type: "error", code: "ORIGIN_NOT_PINNED", message: "Chrome extension ID does not match pinned origin." });
            ws.close(1008, "origin not pinned");
            return;
          }
          if (!pinned) pinChromeOrigin(s.requestOrigin);
          s.originStamp = readPinnedChromeOriginStamp();
        }
        if (s.authTimer) {
          clearTimeout(s.authTimer);
          s.authTimer = null;
        }
        s.authed = true;
        s.unregisterChrome = s.bridge.registerChromeSocket({
          id: s.clientId,
          expectedToken: s.expectedToken,
          requestOrigin: s.requestOrigin,
          originStamp: s.originStamp,
          revoke: (reason) => {
            sendMsg(ws, { type: "error", code: "REVOKED", message: `Chrome bridge credential revoked (${reason}).` });
            ws.close(1008, reason);
          },
        });
        void s.bridge.attachClient({
          id: s.clientId,
          extensionId: typeof msg.extensionId === "string" ? msg.extensionId : null,
          push: (m) => sendMsg(ws, m),
          close: (code, reason) => ws.close(code, reason),
        });
        return;
      }

      // Every post-auth message re-checks disk token + pinned origin so --rotate / --reset-origin immediately revokes open sockets.
      const revoked = checkChromeControlCredentials(s);
      if (revoked) {
        const revokedHint =
          revoked === "token rotated"
            ? "Chrome bridge token was rotated; update Settings with `cuddy chrome token`."
            : "Chrome extension origin pin changed; reconnect the extension.";
        if ((msg.type === "feedback.send" || msg.type === "selection.send") && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "feedback.result",
            requestId: msg.requestId,
            status: "error",
            briefPath: null,
            message: revokedHint,
          });
        } else if (msg.type === "thread.reply" && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "thread.reply.result",
            requestId: msg.requestId,
            status: "error",
            thread: null,
            briefPath: null,
            message: revokedHint,
          });
        } else if (msg.type === "session.read" && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "session.read.result",
            requestId: msg.requestId,
            ok: false,
            error: `Chrome bridge credential revoked (${revoked}).`,
          });
        } else if (msg.type === "session.prompt.read" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "session.prompt.result", requestId: msg.requestId, ok: false, sessionKey: String(msg.sessionKey ?? ""), error: revokedHint });
        } else if (msg.type === "session.prompt.respond" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "session.prompt.respond.result", requestId: msg.requestId, ok: false, status: "error", message: revokedHint });
        } else if (msg.type === "thread.deliver" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "thread.deliver.result", requestId: msg.requestId, ok: false, status: "error", message: revokedHint });
        } else if (msg.type === "session.brief" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "session.brief.result", requestId: msg.requestId, ok: false, status: "error", message: revokedHint });
        } else if (msg.type === "orchestrator.start" && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "orchestrator.start.result",
            requestId: msg.requestId,
            ok: false,
            error: revokedHint,
          });
        } else if (msg.type === "terminal.launch" && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "terminal.launch.result",
            requestId: msg.requestId,
            ok: false,
            error: revokedHint,
          });
        } else if (
          (msg.type === "thread.link" ||
            msg.type === "thread.split" ||
            msg.type === "thread.resolve" ||
            msg.type === "thread.reopen" ||
            msg.type === "thread.delete") &&
          typeof msg.requestId === "string"
        ) {
          sendMsg(ws, {
            type: "thread.mutation.result",
            requestId: msg.requestId,
            ok: false,
            error: revokedHint,
          });
        } else if (msg.type === "tasks.list" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "tasks.list.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (msg.type === "tickets.list" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "tickets.list.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (msg.type === "ticket.get" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "ticket.get.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (isDraftRequest(msg.type) && typeof msg.requestId === "string") {
          if (msg.type === "session.configure") {
            sendMsg(ws, { type: "session.configure.result", requestId: msg.requestId, ok: false, error: revokedHint, code: "REVOKED" });
          } else {
            sendMsg(ws, { type: DRAFT_RESULT_TYPES[msg.type], requestId: msg.requestId, ok: false, error: revokedHint });
          }
        } else if (msg.type === "ticket.start" && typeof msg.requestId === "string") {
          sendMsg(ws, {
            type: "ticket.start.result",
            requestId: msg.requestId,
            ok: false,
            slug: typeof msg.slug === "string" ? msg.slug : "",
            error: revokedHint,
            code: "REVOKED",
          });
        } else if (
          (msg.type === "task.create" || msg.type === "task.update" || msg.type === "task.status" || msg.type === "task.reply") &&
          typeof msg.requestId === "string"
        ) {
          sendMsg(ws, { type: "task.mutation.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (msg.type === "task.unblock_reply" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "task.unblock_reply.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (msg.type === "loop.action" && typeof msg.requestId === "string") {
          sendMsg(ws, { type: "loop.action.result", requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (isInsightsRequest(msg.type) && typeof msg.requestId === "string") {
          sendMsg(ws, { type: INSIGHTS_RESULT_TYPES[msg.type], requestId: msg.requestId, ok: false, error: revokedHint });
        } else if (isSettingsRequest(msg.type) && typeof msg.requestId === "string") {
          sendMsg(ws, { type: SETTINGS_RESULT_TYPES[msg.type], requestId: msg.requestId, ok: false, error: revokedHint, code: "REVOKED" });
        } else if (
          (msg.type === "backend.daemon" ||
            msg.type === "backend.machine.add" ||
            msg.type === "backend.machine.login" ||
            msg.type === "backend.machine.update" ||
            msg.type === "backend.machine.rename" ||
            msg.type === "backend.machine.remove") &&
          typeof msg.requestId === "string"
        ) {
          const action: BackendActionKind =
            msg.type === "backend.daemon"
              ? "daemon"
              : (msg.type.slice("backend.".length) as BackendActionKind);
          sendMsg(ws, {
            type: "backend.action.result",
            requestId: msg.requestId,
            action,
            ok: false,
            error: revokedHint,
          });
        } else {
          sendMsg(ws, { type: "error", code: "REVOKED", message: `Chrome bridge credential revoked (${revoked}).` });
        }
        ws.close(1008, revoked);
        return;
      }

      switch (msg.type) {
        case "ping":
          sendMsg(ws, { type: "pong" });
          return;
        case "backend.refresh":
          void s.bridge
            .readTerminalBackendInfo()
            .then((terminalBackend) => sendMsg(ws, { type: "backend.updated", terminalBackend }))
            .catch((err) => logWarn("chrome", "backend_refresh_failed", toErrorPayload(err)));
          return;
        case "backend.daemon": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!reqId || (msg.action !== "start" && msg.action !== "restart")) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "daemon",
              ok: false,
              error: 'backend.daemon requires string requestId and action ("start" | "restart").',
            });
            return;
          }
          void s.bridge
            .runDaemonAction(msg.action)
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "daemon",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "backend.machine.add": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!reqId || typeof msg.target !== "string" || !msg.target.trim()) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "machine.add",
              ok: false,
              error: "backend.machine.add requires string requestId and non-empty target.",
            });
            return;
          }
          void s.bridge
            .runAddMachine({
              target: msg.target,
              name: typeof msg.name === "string" && msg.name.trim() ? msg.name : undefined,
              interactive: msg.interactive === true,
            })
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "machine.add",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "backend.machine.login": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!reqId || typeof msg.name !== "string" || !msg.name.trim()) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "machine.login",
              ok: false,
              error: "backend.machine.login requires string requestId and non-empty name.",
            });
            return;
          }
          void s.bridge
            .runLoginMachine(msg.name)
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "machine.login",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "backend.machine.update": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!reqId || typeof msg.name !== "string" || !msg.name.trim()) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "machine.update",
              ok: false,
              error: "backend.machine.update requires string requestId and non-empty name.",
            });
            return;
          }
          void s.bridge
            .runUpdateMachine(msg.name)
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "machine.update",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "backend.machine.rename": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (
            !reqId ||
            typeof msg.name !== "string" ||
            !msg.name.trim() ||
            typeof msg.nextName !== "string" ||
            !msg.nextName.trim()
          ) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "machine.rename",
              ok: false,
              error: "backend.machine.rename requires string requestId, name, and nextName.",
            });
            return;
          }
          void s.bridge
            .runRenameMachine(msg.name, msg.nextName)
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "machine.rename",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "backend.machine.remove": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!reqId || typeof msg.name !== "string" || !msg.name.trim()) {
            sendMsg(ws, {
              type: "backend.action.result",
              requestId: reqId,
              action: "machine.remove",
              ok: false,
              error: "backend.machine.remove requires string requestId and non-empty name.",
            });
            return;
          }
          void s.bridge
            .runRemoveMachine(msg.name)
            .then((r) => sendMsg(ws, { type: "backend.action.result", requestId: reqId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "backend.action.result",
                requestId: reqId,
                action: "machine.remove",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "terminal.launch": {
          const reqId = typeof msg.requestId === "string" ? msg.requestId : "";
          const mode = msg.mode === "shell" || msg.mode === "agent" ? msg.mode : null;
          if (!reqId || !mode || (msg.machine !== null && typeof msg.machine !== "string")) {
            sendMsg(ws, {
              type: "terminal.launch.result",
              requestId: reqId,
              ok: false,
              error: 'terminal.launch requires string requestId, string|null machine, and mode ("shell" | "agent").',
            });
            return;
          }
          let launchFeatures: HarnessFeaturesPatch | undefined;
          if (msg.features !== undefined) {
            const checked = parseFeaturesPatchArg(msg.features, { requireNonEmpty: false });
            if (!checked.ok) {
              sendMsg(ws, {
                type: "terminal.launch.result",
                requestId: reqId,
                ok: false,
                error: checked.error,
              });
              return;
            }
            launchFeatures = checked.value;
          }
          const harness =
            typeof msg.harness === "string" && (HARNESSES as readonly string[]).includes(msg.harness)
              ? (msg.harness as HarnessId)
              : undefined;
          void s.bridge
            .launchTerminal({
              machine: msg.machine,
              mode,
              cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
              harness,
              name: typeof msg.name === "string" ? msg.name : undefined,
              enableHarness: msg.enableHarness === true,
              ...(launchFeatures !== undefined ? { features: launchFeatures } : {}),
              tabId: typeof msg.tabId === "number" ? msg.tabId : undefined,
              url: typeof msg.url === "string" ? msg.url : undefined,
              title: typeof msg.title === "string" ? msg.title : undefined,
            })
            .then((r) =>
              sendMsg(ws, {
                type: "terminal.launch.result",
                requestId: reqId,
                ok: true,
                session: r.session,
                ...(r.warning ? { warning: r.warning } : {}),
              }),
            )
            .catch((err) =>
              sendMsg(ws, {
                type: "terminal.launch.result",
                requestId: reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        // His choice of the backend new terminals start in: config.yaml written, every client told; nothing typed.
        case "backend.select": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !(TERMINAL_BACKENDS as readonly unknown[]).includes(msg.backend)) {
            sendMsg(ws, { type: "backend.select.result", requestId, ok: false, error: `backend.select requires string requestId and backend (${TERMINAL_BACKENDS.join(" | ")}).` });
            return;
          }
          void s.bridge
            .selectTerminalBackend(msg.backend as string)
            .then((terminalBackend) => sendMsg(ws, { type: "backend.select.result", requestId, ok: true, terminalBackend }))
            .catch((err) => sendMsg(ws, { type: "backend.select.result", requestId, ok: false, error: errorMessageOf(err) }));
          return;
        }
        case "tabs.sync":
          if (Array.isArray(msg.tabs)) s.bridge.syncTabs(msg.tabs);
          return;
        case "session.bind":
          if (typeof msg.tabId !== "number" || typeof msg.sessionKey !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "session.bind requires numeric tabId and string sessionKey." });
            return;
          }
          void s.bridge
            .bindTab(msg.tabId, msg.sessionKey, "user", {
              url: typeof msg.url === "string" ? msg.url : undefined,
              title: typeof msg.title === "string" ? msg.title : undefined,
            })
            .catch((err) => {
              sendMsg(ws, {
                type: "error",
                code: err instanceof CuddyError ? err.code : "BIND_FAILED",
                message: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        case "session.unbind":
          if (typeof msg.tabId === "number") s.bridge.unbindTab(msg.tabId);
          return;
        case "session.read":
          if (typeof msg.requestId !== "string" || typeof msg.sessionKey !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "session.read requires string requestId and sessionKey." });
            return;
          }
          void s.bridge
            .readSessionScreen(msg.sessionKey, typeof msg.lines === "number" ? msg.lines : undefined)
            .then((r) => sendMsg(ws, { type: "session.read.result", requestId: msg.requestId as string, ok: true, text: r.text, complete: r.complete }))
            .catch((err) =>
              sendMsg(ws, {
                type: "session.read.result",
                requestId: msg.requestId as string,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        case "session.prompt.read": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const sessionKey = typeof msg.sessionKey === "string" ? msg.sessionKey : "";
          if (!requestId || !sessionKey) {
            sendMsg(ws, { type: "session.prompt.result", requestId, ok: false, sessionKey, error: "session.prompt.read requires string requestId and sessionKey." });
            return;
          }
          void s.bridge
            .readSessionBlockedPrompt(sessionKey)
            .then((prompt) => sendMsg(ws, { type: "session.prompt.result", requestId, ok: true, sessionKey, prompt }))
            .catch((err) => sendMsg(ws, { type: "session.prompt.result", requestId, ok: false, sessionKey, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        case "session.prompt.respond": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const { sessionKey, action, keys, text, expectedMessage: expected } = msg;
          if (
            !requestId ||
            typeof sessionKey !== "string" ||
            (action !== "keys" && action !== "text") ||
            (keys !== undefined && !Array.isArray(keys)) ||
            (expected !== undefined && expected !== null && typeof expected !== "string")
          ) {
            sendMsg(ws, {
              type: "session.prompt.respond.result",
              requestId,
              ok: false,
              status: "error",
              message: "session.prompt.respond requires string requestId and sessionKey, action keys|text, keys as an array, and expectedMessage as a string or null.",
            });
            return;
          }
          void s.bridge
            .respondSessionBlockedPrompt(sessionKey, {
              action,
              ...(Array.isArray(keys) ? { keys } : {}),
              ...(text !== undefined ? { text } : {}),
              ...(expected !== undefined ? { expectedMessage: expected } : {}),
            })
            .then((r) => sendMsg(ws, { type: "session.prompt.respond.result", requestId, ok: r.ok, status: r.status, ...(r.ok ? {} : { message: r.message }) }))
            .catch((err) =>
              sendMsg(ws, { type: "session.prompt.respond.result", requestId, ok: false, status: "error", message: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        case "thread.deliver": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || typeof msg.threadId !== "string" || !msg.threadId.trim() || (msg.force !== undefined && typeof msg.force !== "boolean")) {
            sendMsg(ws, { type: "thread.deliver.result", requestId, ok: false, status: "error", message: "thread.deliver requires string requestId and threadId." });
            return;
          }
          void s.bridge
            .deliverQueuedThread(msg.threadId, { force: msg.force === true })
            .then((r) => sendMsg(ws, { type: "thread.deliver.result", requestId, ok: r.status === "sent", ...r }))
            .catch((err) =>
              sendMsg(ws, { type: "thread.deliver.result", requestId, ok: false, status: "error", message: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        case "session.setProject": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const project = askedProject(msg.project);
          if (!requestId || typeof msg.target !== "string" || project === undefined) {
            sendMsg(ws, { type: "session.setProject.result", requestId, ok: false, error: "session.setProject requires string requestId and target, and project as a name or null." });
            return;
          }
          void s.bridge
            .setSessionProject(msg.target, project)
            .then((m) => sendMsg(ws, { type: "session.setProject.result", requestId, ok: true, target: m.terminal, project: m.project }))
            .catch((err) => sendMsg(ws, { type: "session.setProject.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        case "orchestrator.start": {
          if (typeof msg.requestId !== "string" || typeof msg.project !== "string" || !msg.project.trim()) {
            sendMsg(ws, {
              type: "orchestrator.start.result",
              requestId: typeof msg.requestId === "string" ? msg.requestId : "",
              ok: false,
              error: "orchestrator.start requires string requestId and non-empty project.",
            });
            return;
          }
          const reqId = msg.requestId;
          void s.bridge
            .startProjectOrchestrator({
              project: msg.project,
              tabId: typeof msg.tabId === "number" ? msg.tabId : undefined,
              url: typeof msg.url === "string" ? msg.url : undefined,
              title: typeof msg.title === "string" ? msg.title : undefined,
            })
            .then((r) =>
              sendMsg(ws, {
                type: "orchestrator.start.result",
                requestId: reqId,
                ok: true,
                created: r.created,
                session: r.session,
              }),
            )
            .catch((err) =>
              sendMsg(ws, {
                type: "orchestrator.start.result",
                requestId: reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "feedback.send": {
          if (typeof msg.requestId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "feedback.send requires string requestId." });
            return;
          }
          const answer = answerFeedback(ws, msg.requestId);
          const batch = validateFeedbackBatch(msg.batch);
          if (!batch) {
            answer.result({ status: "error", briefPath: null, message: "Malformed feedback batch payload." });
            return;
          }
          void s.bridge
            .dispatchFeedback(batch)
            .then(answer.result, answer.failure);
          return;
        }
        case "selection.send": {
          if (typeof msg.requestId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "selection.send requires string requestId." });
            return;
          }
          const answer = answerFeedback(ws, msg.requestId);
          const selection = validateSelectionSend(msg.selection);
          if (!selection) {
            answer.result({ status: "error", briefPath: null, message: "Malformed selection payload." });
            return;
          }
          void s.bridge.dispatchSelection(selection).then(answer.result, answer.failure);
          return;
        }
        case "threads.list": {
          if (typeof msg.requestId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "threads.list requires string requestId." });
            return;
          }
          try {
            const status = parseThreadStatusFilter(msg.status);
            const threads = s.bridge.listThreads({
              pageUrl: typeof msg.pageUrl === "string" ? msg.pageUrl : undefined,
              ticketSlug: typeof msg.ticketSlug === "string" ? msg.ticketSlug : undefined,
              status,
              includeResolved: typeof msg.includeResolved === "boolean" ? msg.includeResolved : undefined,
              limit: typeof msg.limit === "number" ? msg.limit : undefined,
            });
            sendMsg(ws, { type: "threads.list.result", requestId: msg.requestId, ok: true, threads });
          } catch (err) {
            sendMsg(ws, {
              type: "threads.list.result",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        case "thread.reply": {
          if (typeof msg.requestId !== "string" || typeof msg.threadId !== "string" || typeof msg.body !== "string") {
            sendMsg(ws, {
              type: "thread.reply.result",
              requestId: typeof msg.requestId === "string" ? msg.requestId : "",
              status: "error",
              thread: null,
              briefPath: null,
              message: "thread.reply requires string requestId, threadId, and body.",
            });
            return;
          }
          const reqId = msg.requestId;
          const image = replyImageOf(msg);
          if (typeof image === "string") {
            sendMsg(ws, { type: "thread.reply.result", requestId: reqId, status: "error", thread: null, briefPath: null, message: image });
            return;
          }
          void s.bridge
            .replyToThreadFromPanel({
              threadId: msg.threadId,
              body: msg.body,
              sessionId: typeof msg.sessionId === "string" ? msg.sessionId : null,
              shots: {
                viewportPngBase64: typeof msg.viewportPngBase64 === "string" ? msg.viewportPngBase64 : null,
                cropPngBase64: typeof msg.cropPngBase64 === "string" ? msg.cropPngBase64 : null,
              },
              image,
            })
            .then((r) =>
              sendMsg(ws, {
                type: "thread.reply.result",
                requestId: reqId,
                status: r.status,
                thread: r.thread,
                briefPath: r.briefPath,
                message: r.message,
              }),
            )
            .catch((err) =>
              sendMsg(ws, {
                type: "thread.reply.result",
                requestId: reqId,
                status: "error",
                thread: null,
                briefPath: null,
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "thread.link": {
          if (
            typeof msg.requestId !== "string" ||
            typeof msg.threadId !== "string" ||
            (msg.ticketSlug !== null && typeof msg.ticketSlug !== "string")
          ) {
            sendMsg(ws, {
              type: "error",
              code: "BAD_MESSAGE",
              message: "thread.link requires string requestId, string threadId, and string|null ticketSlug.",
            });
            return;
          }
          try {
            const slug = typeof msg.ticketSlug === "string" && msg.ticketSlug.trim() ? msg.ticketSlug.trim() : null;
            const thread = s.bridge.linkThreadToTicket(msg.threadId, slug);
            const ticket = thread.ticketSlug ? s.bridge.getTicketSummary(thread.ticketSlug) : null;
            sendMsg(ws, { type: "thread.mutation.result", requestId: msg.requestId, ok: true, thread, ticket });
          } catch (err) {
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        case "thread.split": {
          if (typeof msg.requestId !== "string" || typeof msg.threadId !== "string" || !msg.threadId.trim()) {
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: typeof msg.requestId === "string" ? msg.requestId : "",
              ok: false,
              error: "thread.split requires string requestId and non-empty threadId.",
            });
            return;
          }
          const reqId = msg.requestId;
          void s.bridge
            .splitThreadToNewTicket({
              threadId: msg.threadId,
              title: typeof msg.title === "string" ? msg.title : undefined,
              project: typeof msg.project === "string" ? msg.project : undefined,
            })
            .then((r) =>
              sendMsg(ws, {
                type: "thread.mutation.result",
                requestId: reqId,
                ok: true,
                thread: r.thread,
                ticket: r.ticket,
              }),
            )
            .catch((err) =>
              sendMsg(ws, {
                type: "thread.mutation.result",
                requestId: reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return;
        }
        case "thread.resolve": {
          if (typeof msg.requestId !== "string" || typeof msg.threadId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "thread.resolve requires string requestId and threadId." });
            return;
          }
          try {
            const thread = s.bridge.resolveThread(msg.threadId);
            sendMsg(ws, { type: "thread.mutation.result", requestId: msg.requestId, ok: true, thread });
          } catch (err) {
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        case "thread.reopen": {
          if (typeof msg.requestId !== "string" || typeof msg.threadId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "thread.reopen requires string requestId and threadId." });
            return;
          }
          try {
            const thread = s.bridge.reopenThread(msg.threadId);
            sendMsg(ws, { type: "thread.mutation.result", requestId: msg.requestId, ok: true, thread });
          } catch (err) {
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        case "thread.delete": {
          if (typeof msg.requestId !== "string" || typeof msg.threadId !== "string") {
            sendMsg(ws, { type: "error", code: "BAD_MESSAGE", message: "thread.delete requires string requestId and threadId." });
            return;
          }
          try {
            const deleted = s.bridge.deleteThread(msg.threadId);
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: msg.requestId,
              ok: deleted,
              ...(deleted ? { deletedId: msg.threadId } : { error: `Annotation thread "${msg.threadId}" not found.` }),
            });
          } catch (err) {
            sendMsg(ws, {
              type: "thread.mutation.result",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        case "tasks.list": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || (msg.ticketSlug !== undefined && typeof msg.ticketSlug !== "string") || (msg.includeDone !== undefined && typeof msg.includeDone !== "boolean")) {
            sendMsg(ws, { type: "tasks.list.result", requestId, ok: false, error: "tasks.list requires string requestId, ticketSlug as a string when given, and includeDone as a boolean when given." });
            return;
          }
          try {
            const tasks = s.bridge.listTaskSummaries({ ticketSlug: msg.ticketSlug, includeDone: msg.includeDone === true });
            sendMsg(ws, { type: "tasks.list.result", requestId, ok: true, tasks });
          } catch (err) {
            sendMsg(ws, { type: "tasks.list.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        // The Sea tab's project and ticket views: cuddy.db read, nothing written or typed.
        case "tickets.list": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const query = ticketQuery(msg);
          if (!requestId || typeof query === "string") {
            sendMsg(ws, { type: "tickets.list.result", requestId, ok: false, error: typeof query === "string" ? query : "tickets.list requires string requestId." });
            return;
          }
          void s.bridge
            .listTicketPageLive(query)
            .then((page) => sendMsg(ws, { type: "tickets.list.result", requestId, ok: true, ...page }))
            .catch((err) => sendMsg(ws, { type: "tickets.list.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        case "ticket.get": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.slug)) {
            sendMsg(ws, { type: "ticket.get.result", requestId, ok: false, error: "ticket.get requires string requestId and a non-empty slug." });
            return;
          }
          void s.bridge
            .getTicketDetail(msg.slug)
            .then((ticket) => sendMsg(ws, { type: "ticket.get.result", requestId, ok: true, ticket }))
            .catch((err) => sendMsg(ws, { type: "ticket.get.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        // A chat adopted onto a draft, a draft promoted, a ticket's workspace made: cuddy.db and the repo, never a terminal.
        case "session.adopt_draft": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const asked = adoptDraftAsk(msg);
          if (!requestId || typeof asked === "string") {
            sendMsg(ws, { type: "session.adopt_draft.result", requestId, ok: false, error: typeof asked === "string" ? asked : "session.adopt_draft requires string requestId." });
            return;
          }
          void s.bridge
            .adoptDraftSession(asked)
            .then((r) => sendMsg(ws, { type: "session.adopt_draft.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "session.adopt_draft.result", requestId, ok: false, error: errorMessageOf(err) }));
          return;
        }
        // Configure per-session harness features (`tasks`, `loop`, `telemetry`) on any live run; never types into a terminal.
        case "session.configure": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.sessionKey)) {
            sendMsg(ws, {
              type: "session.configure.result",
              requestId,
              ok: false,
              error: "session.configure requires string requestId and non-empty sessionKey.",
              code: "USAGE",
            });
            return;
          }
          const parsedFeatures = parseFeaturesPatchArg(msg.features, { requireNonEmpty: true });
          if (!parsedFeatures.ok) {
            sendMsg(ws, {
              type: "session.configure.result",
              requestId,
              ok: false,
              error: parsedFeatures.error,
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .configureSession({ sessionKey: msg.sessionKey, features: parsedFeatures.value })
            .then((r) => sendMsg(ws, { type: "session.configure.result", requestId, ok: true, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "session.configure.result",
                requestId,
                ok: false,
                error: errorMessageOf(err),
                ...(err instanceof CuddyError ? { code: err.code } : {}),
              }),
            );
          return;
        }
        // Detach cuddy tracking from a live run without touching its terminal or ticket.
        case "session.detach": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.sessionKey)) {
            sendMsg(ws, { type: "session.detach.result", requestId, ok: false, error: "session.detach requires string requestId and non-empty sessionKey." });
            return;
          }
          void s.bridge
            .detachSession(msg.sessionKey)
            .then((r) => sendMsg(ws, { type: "session.detach.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "session.detach.result", requestId, ok: false, error: errorMessageOf(err) }));
          return;
        }
        // Explicit user-clicked CLI orientation for a tracked terminal, sent through the single audited Send seam.
        case "session.brief": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.sessionKey)) {
            sendMsg(ws, { type: "session.brief.result", requestId, ok: false, status: "error", message: "session.brief requires string requestId and non-empty sessionKey." });
            return;
          }
          void s.bridge
            .briefSession(msg.sessionKey)
            .then((r) => sendMsg(ws, { type: "session.brief.result", requestId, ...r }))
            .catch((err) => sendMsg(ws, { type: "session.brief.result", requestId, ok: false, status: "error", message: errorMessageOf(err) }));
          return;
        }
        case "ticket.promote": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const { slug, project, title } = msg;
          if (!requestId || !nonBlank(slug) || (project !== undefined && typeof project !== "string") || (title !== undefined && typeof title !== "string")) {
            sendMsg(ws, { type: "ticket.promote.result", requestId, ok: false, error: "ticket.promote requires string requestId, a non-empty slug, and project and title as strings when given." });
            return;
          }
          void s.bridge
            .promoteDraftTicket({ slug, project, title })
            .then((ticket) => sendMsg(ws, { type: "ticket.promote.result", requestId, ok: true, ticket }))
            .catch((err) => sendMsg(ws, { type: "ticket.promote.result", requestId, ok: false, error: errorMessageOf(err) }));
          return;
        }
        case "ticket.workspace_create": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.slug)) {
            sendMsg(ws, { type: "ticket.workspace_create.result", requestId, ok: false, error: "ticket.workspace_create requires string requestId and a non-empty slug." });
            return;
          }
          void s.bridge
            .createTicketWorkspace(msg.slug)
            .then((workspace) => sendMsg(ws, { type: "ticket.workspace_create.result", requestId, ok: true, workspace }))
            .catch((err) => sendMsg(ws, { type: "ticket.workspace_create.result", requestId, ok: false, error: errorMessageOf(err) }));
          return;
        }
        // One-click start of a Ticket Workspace + agent session via the human-only `agent.start` verb.
        case "ticket.start": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const slug = typeof msg.slug === "string" ? msg.slug.trim() : "";
          const badHarness =
            msg.harness !== undefined &&
            (typeof msg.harness !== "string" || !(HARNESSES as readonly string[]).includes(msg.harness));
          const badMachine = msg.machine !== undefined && msg.machine !== null && typeof msg.machine !== "string";
          const badTabId =
            msg.tabId !== undefined && (typeof msg.tabId !== "number" || !Number.isInteger(msg.tabId) || msg.tabId < 0);
          if (!requestId || !slug || badHarness || badMachine || badTabId) {
            sendMsg(ws, {
              type: "ticket.start.result",
              requestId,
              ok: false,
              slug,
              error:
                "ticket.start requires string requestId and non-empty slug, with optional valid harness, string|null machine, and non-negative integer tabId.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .startTicket({
              slug,
              harness: typeof msg.harness === "string" ? (msg.harness as HarnessId) : undefined,
              machine: typeof msg.machine === "string" ? msg.machine : msg.machine === null ? null : undefined,
              tabId: typeof msg.tabId === "number" ? msg.tabId : undefined,
            })
            .then((r) => sendMsg(ws, { type: "ticket.start.result", requestId, ...r }))
            .catch((err) =>
              sendMsg(ws, {
                type: "ticket.start.result",
                requestId,
                ok: false,
                slug,
                error: errorMessageOf(err),
                ...(err instanceof CuddyError ? { code: err.code } : {}),
              }),
            );
          return;
        }
        case "task.create":
        case "task.update":
        case "task.status":
        case "task.reply": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const mutate = taskMutation(msg);
          if (!requestId || typeof mutate === "string") {
            sendMsg(ws, { type: "task.mutation.result", requestId, ok: false, error: typeof mutate === "string" ? mutate : `${msg.type} requires string requestId.` });
            return;
          }
          try {
            sendMsg(ws, { type: "task.mutation.result", requestId, ok: true, task: mutate(s.bridge) });
          } catch (err) {
            sendMsg(ws, { type: "task.mutation.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        // His Reply & Unblock: saved and unblocked in cuddy.db first; then his explicit Send of it to the task's session.
        case "task.unblock_reply": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const asked = unblockReply(msg);
          if (!requestId || typeof asked === "string") {
            sendMsg(ws, { type: "task.unblock_reply.result", requestId, ok: false, error: typeof asked === "string" ? asked : "task.unblock_reply requires string requestId." });
            return;
          }
          void s.bridge
            .unblockReplyFromPanel(asked)
            .then((r) => sendMsg(ws, { type: "task.unblock_reply.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "task.unblock_reply.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        // His triage of a pending annotation: cuddy.db only, except deliver, his Send now.
        case "annotation.triage": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const asked = annotationTriage(msg);
          if (!requestId || typeof asked === "string") {
            sendMsg(ws, { type: "annotation.triage.result", requestId, ok: false, error: typeof asked === "string" ? asked : "annotation.triage requires string requestId." });
            return;
          }
          void s.bridge
            .triageAnnotation(asked.annotationId, asked.action, asked)
            .then((r) => sendMsg(ws, { type: "annotation.triage.result", requestId, ...r }))
            .catch((err) => sendMsg(ws, { type: "annotation.triage.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
          return;
        }
        // His override of a ticket's loop: written to cuddy.db as his, then pushed; typed into no terminal.
        case "loop.action": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const asked = loopAction(msg);
          if (!requestId || typeof asked === "string") {
            sendMsg(ws, { type: "loop.action.result", requestId, ok: false, error: typeof asked === "string" ? asked : "loop.action requires string requestId." });
            return;
          }
          try {
            sendMsg(ws, { type: "loop.action.result", requestId, ok: true, loop: s.bridge.changeLoopFromPanel(asked.ticketSlug, asked.change) });
          } catch (err) {
            sendMsg(ws, { type: "loop.action.result", requestId, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        // Insights: cuddy.db read, config.yaml's telemetry written, tool calls cleared on his asking; typed into no terminal.
        case "insights.get": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const query = insightsQuery(msg);
          if (!requestId || typeof query === "string") {
            sendMsg(ws, { type: "insights.result", requestId, ok: false, error: typeof query === "string" ? query : "insights.get requires string requestId." });
            return;
          }
          try {
            sendMsg(ws, { type: "insights.result", requestId, ok: true, insights: s.bridge.readInsights(query) });
          } catch (err) {
            sendMsg(ws, { type: "insights.result", requestId, ok: false, error: errorMessageOf(err) });
          }
          return;
        }
        case "insights.config": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          const change = insightsConfig(msg);
          if (!requestId || typeof change === "string") {
            sendMsg(ws, { type: "insights.config.result", requestId, ok: false, error: typeof change === "string" ? change : "insights.config requires string requestId." });
            return;
          }
          try {
            sendMsg(ws, { type: "insights.config.result", requestId, ok: true, settings: s.bridge.configureInsights(change) });
          } catch (err) {
            sendMsg(ws, { type: "insights.config.result", requestId, ok: false, error: errorMessageOf(err) });
          }
          return;
        }
        case "insights.clear": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId) {
            sendMsg(ws, { type: "insights.clear.result", requestId, ok: false, error: "insights.clear requires string requestId." });
            return;
          }
          try {
            sendMsg(ws, { type: "insights.clear.result", requestId, ok: true, ...s.bridge.clearInsights() });
          } catch (err) {
            sendMsg(ws, { type: "insights.clear.result", requestId, ok: false, error: errorMessageOf(err) });
          }
          return;
        }
        case "insights.ticket": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!requestId || !nonBlank(msg.slug)) {
            sendMsg(ws, { type: "insights.ticket.result", requestId, ok: false, error: "insights.ticket requires string requestId and a non-empty slug." });
            return;
          }
          const slug = msg.slug.trim();
          try {
            sendMsg(ws, { type: "insights.ticket.result", requestId, ok: true, slug, timeline: s.bridge.ticketTimeline(slug) });
          } catch (err) {
            sendMsg(ws, { type: "insights.ticket.result", requestId, ok: false, error: errorMessageOf(err) });
          }
          return;
        }
        // Platform Config, Projects, cuddy.yaml, and on-demand Doctor: human-triggered over /chrome/ws only; never types into terminals.
        case "settings.config.get": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId)) {
            sendMsg(ws, { type: "settings.config.result", requestId, ok: false, error: "settings.config.get requires non-empty string requestId.", code: "USAGE" });
            return;
          }
          try {
            sendMsg(ws, { type: "settings.config.result", requestId, ok: true, state: s.bridge.getUserConfigSettings() });
          } catch (err) {
            sendMsg(ws, { type: "settings.config.result", requestId, ok: false, ...settingsError(err) });
          }
          return;
        }
        case "settings.config.set": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId) || !isPlainObject(msg.updates) || Object.keys(msg.updates).length === 0) {
            sendMsg(ws, {
              type: "settings.config.set.result",
              requestId,
              ok: false,
              error: "settings.config.set requires non-empty string requestId and a non-empty updates object.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .updateUserConfigSettings(msg.updates)
            .then((r) => sendMsg(ws, { type: "settings.config.set.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "settings.config.set.result", requestId, ok: false, ...settingsFieldError(err) }));
          return;
        }
        case "settings.projects.list": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId)) {
            sendMsg(ws, { type: "settings.projects.list.result", requestId, ok: false, error: "settings.projects.list requires non-empty string requestId.", code: "USAGE" });
            return;
          }
          try {
            sendMsg(ws, { type: "settings.projects.list.result", requestId, ok: true, projects: s.bridge.listSettingsProjects() });
          } catch (err) {
            sendMsg(ws, { type: "settings.projects.list.result", requestId, ok: false, ...settingsError(err) });
          }
          return;
        }
        case "settings.project.add": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (
            !nonBlank(requestId) ||
            !nonBlank(msg.source) ||
            (msg.name !== undefined && typeof msg.name !== "string") ||
            (msg.dir !== undefined && typeof msg.dir !== "string")
          ) {
            sendMsg(ws, {
              type: "settings.project.add.result",
              requestId,
              ok: false,
              error: "settings.project.add requires non-empty requestId and source, with optional string name and dir.",
              code: "USAGE",
              ...(!nonBlank(msg.source) ? { field: "source" } : {}),
            });
            return;
          }
          void s.bridge
            .addSettingsProject({
              source: msg.source,
              ...(typeof msg.name === "string" ? { name: msg.name } : {}),
              ...(typeof msg.dir === "string" ? { dir: msg.dir } : {}),
            })
            .then((r) => sendMsg(ws, { type: "settings.project.add.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "settings.project.add.result", requestId, ok: false, ...settingsFieldError(err) }));
          return;
        }
        case "settings.project.edit": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (
            !nonBlank(requestId) ||
            !nonBlank(msg.project) ||
            (msg.name !== undefined && typeof msg.name !== "string") ||
            (msg.repo !== undefined && typeof msg.repo !== "string") ||
            (msg.name === undefined && msg.repo === undefined)
          ) {
            sendMsg(ws, {
              type: "settings.project.edit.result",
              requestId,
              ok: false,
              error: "settings.project.edit requires non-empty requestId and project, and at least one of string name or repo.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .editSettingsProject({
              project: msg.project,
              ...(typeof msg.name === "string" ? { name: msg.name } : {}),
              ...(typeof msg.repo === "string" ? { repo: msg.repo } : {}),
            })
            .then((r) => sendMsg(ws, { type: "settings.project.edit.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "settings.project.edit.result", requestId, ok: false, ...settingsFieldError(err) }));
          return;
        }
        case "settings.project.archive": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId) || !nonBlank(msg.name) || typeof msg.archived !== "boolean") {
            sendMsg(ws, {
              type: "settings.project.archive.result",
              requestId,
              ok: false,
              error: "settings.project.archive requires non-empty requestId and name, and boolean archived.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .setSettingsProjectArchived(msg.name.trim(), msg.archived)
            .then((r) => sendMsg(ws, { type: "settings.project.archive.result", requestId, ok: true, ...r }))
            .catch((err) => sendMsg(ws, { type: "settings.project.archive.result", requestId, ok: false, ...settingsError(err) }));
          return;
        }
        case "settings.project.yaml.get": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId) || !nonBlank(msg.project)) {
            sendMsg(ws, {
              type: "settings.project.yaml.result",
              requestId,
              ok: false,
              error: "settings.project.yaml.get requires non-empty requestId and project.",
              code: "USAGE",
            });
            return;
          }
          try {
            sendMsg(ws, { type: "settings.project.yaml.result", requestId, ok: true, ...s.bridge.readProjectYaml(msg.project.trim()) });
          } catch (err) {
            sendMsg(ws, { type: "settings.project.yaml.result", requestId, ok: false, ...settingsError(err) });
          }
          return;
        }
        case "settings.project.yaml.save": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (
            !nonBlank(requestId) ||
            !nonBlank(msg.project) ||
            typeof msg.text !== "string" ||
            (msg.was !== null && typeof msg.was !== "string")
          ) {
            sendMsg(ws, {
              type: "settings.project.yaml.save.result",
              requestId,
              ok: false,
              error: "settings.project.yaml.save requires non-empty requestId and project, string text, and string|null was.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .saveProjectYaml({ project: msg.project.trim(), text: msg.text, was: msg.was })
            .then((res) => sendMsg(ws, { type: "settings.project.yaml.save.result", requestId, ...res }))
            .catch((err) => sendMsg(ws, { type: "settings.project.yaml.save.result", requestId, ok: false, ...settingsError(err) }));
          return;
        }
        case "settings.doctor.run": {
          const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
          if (!nonBlank(requestId) || (msg.fresh !== undefined && typeof msg.fresh !== "boolean")) {
            sendMsg(ws, {
              type: "settings.doctor.result",
              requestId,
              ok: false,
              error: "settings.doctor.run requires non-empty string requestId and optional boolean fresh.",
              code: "USAGE",
            });
            return;
          }
          void s.bridge
            .runDoctorChecks({ fresh: msg.fresh === true })
            .then((doctor) => sendMsg(ws, { type: "settings.doctor.result", requestId, ok: true, doctor }))
            .catch((err) => sendMsg(ws, { type: "settings.doctor.result", requestId, ok: false, ...settingsError(err) }));
          return;
        }
        case "rpc.response":
          if (typeof msg.id === "string" && typeof msg.ok === "boolean") {
            const errObj = isPlainObject(msg.error) && typeof msg.error.code === "string" && typeof msg.error.message === "string"
              ? { code: msg.error.code, message: msg.error.message }
              : undefined;
            s.bridge.handleRpcResponse({ id: msg.id, ok: msg.ok, result: msg.result, error: errObj });
          }
          return;
        default:
          sendMsg(ws, { type: "error", code: "UNKNOWN_MESSAGE", message: "Unknown message type." });
      }
    } catch (err) {
      logWarn("chrome", "ws_message_error", toErrorPayload(err));
      ws.close(1003, "malformed message");
    }
  },
  close(ws) {
    const s = ws.data;
    if (s.authTimer) {
      clearTimeout(s.authTimer);
      s.authTimer = null;
    }
    s.unregisterChrome?.();
    s.unregisterChrome = null;
    if (s.authed) s.bridge.detachClient(s.clientId);
  },
};
