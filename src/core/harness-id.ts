/**
 * The agent command-line tools cuddy knows. Its own module,
 * importing nothing, because the ledger, the transcript readers and the
 * harness adapters all name them, and `transcripts` may not import from
 * `agents`.
 */
export const HARNESSES = ["claude", "codex", "pi", "agy"] as const;
export type HarnessId = (typeof HARNESSES)[number];

/** The harness a start uses unless it names one (`cuddy start`, and every Start on a page). */
export const DEFAULT_HARNESS: HarnessId = "claude";
