/**
 * The full-tab workspace's routes (`app.html`): one per hash, so a link, a
 * reload and the browser's Back and Forward all land where he was.
 *
 *   #/sea              the Sea overview (the default)
 *   #/project/<name>   a project's tickets
 *   #/ticket/<slug>    one ticket whole
 *   #/insights         Insights (insights-view.ts)
 *   #/settings         the hub this browser talks to
 *
 * A hash that names nothing — unknown, malformed percent-encoding, a name
 * with control characters, a path segment, or anything like `javascript:` —
 * reads as the Sea, never as an error. Names are percent-encoded on the way
 * out and decoded once on the way in. Pure.
 */
import type { SeaRoute } from "./sea-nav";

export type FullTabRoute =
  | { view: "sea" }
  | { view: "project"; project: string }
  | { view: "ticket"; slug: string }
  | { view: "insights" }
  | { view: "settings" };

/** The full-tab page, relative to the extension's root. */
export const FULL_TAB_PAGE = "app.html";

export const SEA_ROUTE: FullTabRoute = { view: "sea" };

/** Longest project name or ticket slug a hash may carry. */
const MAX_NAME = 200;

/**
 * A project name or ticket slug read from a hash segment: decoded once,
 * trimmed, and refused when it is empty, too long, holds a control
 * character, a slash or backslash, or is a `.`/`..` path step.
 */
function nameOf(segment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  const name = decoded.trim();
  if (!name || name.length > MAX_NAME || name === "." || name === "..") return null;
  return /[\u0000-\u001f\u007f-\u009f/\\]/.test(name) ? null : name;
}

/** The route a location hash names; the Sea for anything else. */
export function parseFullTabHash(hash: string): FullTabRoute {
  const path = hash.replace(/^#/, "");
  if (!path.startsWith("/")) return SEA_ROUTE;
  const parts = path.slice(1).replace(/\/$/, "").split("/");
  const [head, arg, ...rest] = parts;
  if (rest.length > 0) return SEA_ROUTE;
  if (arg === undefined) return head === "insights" || head === "settings" ? { view: head } : SEA_ROUTE;
  const name = nameOf(arg);
  if (name === null) return SEA_ROUTE;
  return head === "project" ? { view: "project", project: name } : head === "ticket" ? { view: "ticket", slug: name } : SEA_ROUTE;
}

/** The hash for a route, its name percent-encoded. */
export function formatFullTabHash(route: FullTabRoute): string {
  switch (route.view) {
    case "project":
      return `#/project/${encodeURIComponent(route.project)}`;
    case "ticket":
      return `#/ticket/${encodeURIComponent(route.slug)}`;
    default:
      return `#/${route.view}`;
  }
}

/** Whether two routes are the same place (the same hash). */
export const sameFullTabRoute = (a: FullTabRoute, b: FullTabRoute): boolean => formatFullTabHash(a) === formatFullTabHash(b);

/** The Sea navigation's view for a route that has one (its project opens on Open); null for Insights and Settings. */
export function seaRouteOf(route: FullTabRoute): SeaRoute | null {
  if (route.view === "sea") return { view: "overview" };
  if (route.view === "project") return { view: "project", project: route.project, filter: "open" };
  if (route.view === "ticket") return { view: "ticket", slug: route.slug };
  return null;
}

/** The full-tab route a Sea view is at (its filter left to the page). */
export function fullTabRouteOf(route: SeaRoute): FullTabRoute {
  if (route.view === "project") return { view: "project", project: route.project };
  if (route.view === "ticket") return { view: "ticket", slug: route.slug };
  return SEA_ROUTE;
}

/**
 * Where the Side Panel's ↗ opens the full tab: the ticket or project its
 * Ticket pane shows (`route`), else the ticket of this tab's workspace, else
 * the Sea.
 */
export function fullTabAppHash(opts: { route?: SeaRoute | null; ticketSlug?: string | null } = {}): string {
  const route: FullTabRoute =
    opts.route && opts.route.view !== "overview" ? fullTabRouteOf(opts.route) : opts.ticketSlug ? { view: "ticket", slug: opts.ticketSlug } : SEA_ROUTE;
  return formatFullTabHash(route);
}

/** The full-tab page's URL under the extension's base (`chrome-extension://<id>/`), at `fullTabAppHash(opts)`. */
export function fullTabAppUrl(extBaseUrl: string, opts: { route?: SeaRoute | null; ticketSlug?: string | null } = {}): string {
  return `${fullTabPageUrl(extBaseUrl)}${fullTabAppHash(opts)}`;
}

/** The full-tab page itself, without a hash: what an open one's URL starts with. */
export const fullTabPageUrl = (extBaseUrl: string): string => `${extBaseUrl.replace(/\/*$/, "/")}${FULL_TAB_PAGE}`;

/** Whether a tab's URL is the full-tab page (any hash, never a query or another page). */
export function isFullTabPageUrl(url: string | undefined, extBaseUrl: string): boolean {
  if (!url) return false;
  const page = fullTabPageUrl(extBaseUrl);
  return url === page || url.startsWith(`${page}#`);
}
