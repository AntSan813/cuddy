/**
 * Where Chrome Canvas keeps its captures and briefs: a leaf with no imports
 * beyond paths.ts, so the thread store can name their directories without
 * loading the brief writers (chrome-feedback.ts) and all they import.
 */
import { isAbsolute, join, relative, sep } from "path";
import { cuddyDir } from "./paths";

export function feedbackRootDir(): string {
  return join(cuddyDir(), "tmp", "chrome-feedback");
}

export function snapshotsRootDir(): string {
  return join(cuddyDir(), "tmp", "chrome-snapshots");
}

/** A saved capture's path relative to `feedbackRootDir()`, as stored on thread messages. */
export function feedbackRelPath(absPath: string): string {
  return relative(feedbackRootDir(), absPath).split(sep).join("/");
}

/** The capture directory (its name under the root) a saved brief or screenshot is in; null for a file in none the pruner removes. */
export function captureDirOf(absPath: string): string | null {
  const rel = feedbackRelPath(absPath);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : rel.split("/", 1)[0]!;
}
