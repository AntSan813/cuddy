/**
 * When the extension reloads itself into a newer build: the pure decisions
 * behind the background's on-disk `build-info.json` watcher and its Reload,
 * kept apart so they are tested without Chrome.
 *
 * Two records outlive a reload, in `chrome.storage.local`:
 * - `reloadFor`: the hub build the last reload was meant to load. Still set
 *   after the reload means Chrome came back with the old build, and the panel
 *   says so while the hub still offers that build.
 * - the auto-reload attempt (`from` → `to`): the on-disk build this build
 *   already reloaded for once. A folder whose `build-info.json` names a build
 *   its code isn't (a half-copied update, a hand-edited file) would otherwise
 *   reload forever; this stops it after one try.
 */

/** A `chrome.runtime.reload()` the watcher made: from the build that ran to the build on disk it reloaded for. */
export interface AutoReloadAttempt {
  from: string;
  to: string;
}

/** The build an unbundled run reports: it has no build to update, so nothing here acts on it. */
export const DEV_BUILD_ID = "dev";

/** Whether the hub offers a build other than the one running. */
export function isUpdateAvailable(clientBuildId: string, serverBuildId: string | null): boolean {
  return Boolean(serverBuildId && clientBuildId !== DEV_BUILD_ID && serverBuildId !== clientBuildId);
}

/** The `buildId` a parsed `build-info.json` names, or null for anything else. */
export function buildIdOf(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = (raw as { buildId?: unknown }).buildId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * The build in the extension's own folder now, read past every cache; null
 * when the file is missing or half-written (an update still copying).
 */
export async function readDiskBuildId(fetchFn: typeof fetch, url: string): Promise<string | null> {
  try {
    const res = await fetchFn(url, { cache: "no-store" });
    if (!res.ok) return null;
    return buildIdOf(await res.json());
  } catch {
    return null;
  }
}

function attemptOf(raw: unknown): AutoReloadAttempt | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { from, to } = raw as { from?: unknown; to?: unknown };
  return typeof from === "string" && from && typeof to === "string" && to ? { from, to } : null;
}

/**
 * The reload records as this build starts. A `reloadFor` this build is was
 * the reload working: forgotten. One it isn't stays, so the panel can say the
 * reload kept the old build. An attempt made from another build is over.
 */
export function reloadStateAtStartup(
  stored: { reloadFor: unknown; attempt: unknown },
  clientBuildId: string,
): { reloadFor: string | null; attempt: AutoReloadAttempt | null } {
  if (clientBuildId === DEV_BUILD_ID) return { reloadFor: null, attempt: null };
  const reloadFor = typeof stored.reloadFor === "string" && stored.reloadFor ? stored.reloadFor : null;
  const attempt = attemptOf(stored.attempt);
  return {
    reloadFor: reloadFor === clientBuildId ? null : reloadFor,
    attempt: attempt && attempt.from === clientBuildId ? attempt : null,
  };
}

/**
 * `reloadFor` once the hub names its build: a hub on another build than the
 * one reloaded for has moved on (or is the one running), so that reload no
 * longer says anything. Unknown (null) changes nothing.
 */
export function reloadForAfterServerBuild(reloadFor: string | null, serverBuildId: string | null): string | null {
  return reloadFor && serverBuildId && serverBuildId !== reloadFor ? null : reloadFor;
}

/**
 * The on-disk build to reload into now, or null: only with auto-reload on, in
 * a real build, when the folder holds another build, and never twice from
 * this build for the same one.
 */
export function autoReloadTarget(o: {
  autoReload: boolean;
  clientBuildId: string;
  diskBuildId: string | null;
  attempt: AutoReloadAttempt | null;
}): string | null {
  if (!o.autoReload || o.clientBuildId === DEV_BUILD_ID) return null;
  if (!o.diskBuildId || o.diskBuildId === o.clientBuildId) return null;
  if (o.attempt && o.attempt.from === o.clientBuildId && o.attempt.to === o.diskBuildId) return null;
  return o.diskBuildId;
}

/** Whether the panel warns that the last reload kept the old build: it was for the build the hub still offers, and that build isn't running. */
export function reloadKeptOldBuild(s: { staleReloadFor: string | null; serverBuildId: string | null; updateAvailable: boolean }): boolean {
  return Boolean(s.staleReloadFor && s.staleReloadFor === s.serverBuildId && s.updateAvailable);
}

/** Whether to keep checking the folder: auto-reload on in a real build, and an update waiting or a panel open to see one land. */
export function shouldWatchDiskBuild(o: { autoReload: boolean; clientBuildId: string; updateAvailable: boolean; panelCount: number }): boolean {
  return o.autoReload && o.clientBuildId !== DEV_BUILD_ID && (o.updateAvailable || o.panelCount > 0);
}
