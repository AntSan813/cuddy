/**
 * A chat keeps its place in the panel when its session key changes under it.
 * The key says how cuddy knows the chat, not which chat it is: one started by
 * hand is `hc:t5` until he Tracks it, then `run:<id>`, the run on its new
 * draft ticket; a run that ends with its terminal still open is `hc:t5`
 * again. The terminal is the chat, so a key that left the live list while a
 * new key took its terminal moved there, and what he picked by it (the
 * panel's session, a tab's, a site's, his tab bindings) moves with it.
 *
 * Either of two messages can say so first, over the same socket: the hub's
 * `sessions.updated` (sessionKeyMoves), or the answer to his Track
 * (`session.adopt_draft.result`, adoptedSessions). Each is enough alone, and
 * the second finds nothing left to move. Pure: background.ts applies them.
 */
import type { ChromeBinding, ChromeSessionSummary, ChromeTicketSummary, HarnessFeatures } from "../../src/core/chrome-protocol";

/** The terminal a session is in, where the hub says it (`hc` `t5`, `hc` `thinkpad/t5`); null when it doesn't. */
const terminalOf = (s: Pick<ChromeSessionSummary, "backend" | "terminalAddress">): string | null =>
  s.terminalAddress ? `${s.backend}\u0000${s.terminalAddress}` : null;

const terminalKeyOf = (s: Pick<ChromeSessionSummary, "backend" | "terminalAddress">): string | null =>
  s.terminalAddress ? `${s.backend}:${s.terminalAddress}` : null;

const parseTerminalKey = (raw: string): string | null => {
  const m = /^(hc|herdr|tmux):(.+)$/.exec(raw);
  return m ? `${m[1]}\u0000${m[2]}` : null;
};

const MAX_KNOWN_RUN_TERMINALS = 64;

/** Normalize a persisted `run:<id> -> <backend>:<terminalAddress>` map from extension storage. Pure. */
export function normalizeKnownRunTerminals(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_KNOWN_RUN_TERMINALS) break;
    if (!key.startsWith("run:") || typeof val !== "string") continue;
    const clean = val.trim();
    if (!parseTerminalKey(clean)) continue;
    out[key] = clean;
    count++;
  }
  return out;
}

/**
 * Record every live `run:*` session's `<backend>:<terminalAddress>` (plus any explicit
 * extra entries, e.g. from `chatAdopted`) and prune entries that are neither live nor
 * referenced in `savedKeys`, bounded to `MAX_KNOWN_RUN_TERMINALS`. Returns the same
 * object reference when nothing changed. Pure.
 */
export function syncKnownRunTerminals(
  current: Readonly<Record<string, string>>,
  liveSessions: readonly Pick<ChromeSessionSummary, "key" | "backend" | "terminalAddress">[],
  savedKeys: readonly string[],
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  const keep = new Set<string>(savedKeys);
  const merged = new Map<string, string>();
  for (const [k, v] of Object.entries(current)) {
    if (k.startsWith("run:") && parseTerminalKey(v)) merged.set(k, v);
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      const clean = v.trim();
      if (k.startsWith("run:") && parseTerminalKey(clean)) {
        merged.delete(k);
        merged.set(k, clean);
      }
    }
  }
  for (const s of liveSessions) {
    keep.add(s.key);
    const termKey = terminalKeyOf(s);
    if (s.key.startsWith("run:") && termKey) {
      merged.delete(s.key);
      merged.set(s.key, termKey);
    }
  }
  const filtered: [string, string][] = [];
  for (const [k, v] of merged) {
    if (keep.has(k)) filtered.push([k, v]);
  }
  const bounded =
    filtered.length > MAX_KNOWN_RUN_TERMINALS ? filtered.slice(filtered.length - MAX_KNOWN_RUN_TERMINALS) : filtered;
  const curEntries = Object.entries(current);
  if (
    bounded.length === curEntries.length &&
    bounded.every(([k, v], i) => curEntries[i]?.[0] === k && curEntries[i]?.[1] === v)
  ) {
    return current as Record<string, string>;
  }
  return Object.fromEntries(bounded);
}

/**
 * Each key that left the live list while a key new to it took the same terminal: old key → new key.
 * Also recovers any saved terminal-addressed key (`hc:<addr>`, `tmux:<%id>`) whose terminal is now
 * owned by a live run (`run:<id>`) in `next`, AND any saved `run:<id>` key whose last known
 * `<backend>:<terminalAddress>` (in `knownTerminals`) matches a live session in `next` — even after
 * a cold reconnect or MV3 service-worker restart where `prev` was empty.
 */
export function sessionKeyMoves(
  prev: readonly Pick<ChromeSessionSummary, "key" | "backend" | "terminalAddress">[],
  next: readonly Pick<ChromeSessionSummary, "key" | "backend" | "terminalAddress">[],
  savedKeys: readonly string[] = [],
  knownTerminals: Readonly<Record<string, string>> = {},
): Map<string, string> {
  const had = new Set(prev.map((s) => s.key));
  const has = new Set(next.map((s) => s.key));
  const arrived = new Map<string, string>();
  const byTerminal = new Map<string, string>();
  for (const s of next) {
    const terminal = terminalOf(s);
    if (!terminal) continue;
    byTerminal.set(terminal, s.key);
    if (!had.has(s.key)) arrived.set(terminal, s.key);
  }
  const moves = new Map<string, string>();
  for (const s of prev) {
    const terminal = terminalOf(s);
    const to = terminal && !has.has(s.key) ? arrived.get(terminal) : undefined;
    if (to) moves.set(s.key, to);
  }
  for (const key of savedKeys) {
    if (has.has(key) || moves.has(key)) continue;
    const directTerminal = parseTerminalKey(key);
    const resolvedTerminal =
      directTerminal ?? (key.startsWith("run:") && knownTerminals[key] ? parseTerminalKey(knownTerminals[key]) : null);
    if (!resolvedTerminal) continue;
    const to = byTerminal.get(resolvedTerminal);
    if (to && to !== key) moves.set(key, to);
  }
  return moves;
}

/** What the background holds by session key. */
export interface SessionPicks {
  selected: string | null;
  tabSessions: Record<number, string>;
  preferredSessions: Record<string, string>;
  bindings: ChromeBinding[];
}

/**
 * `picks` with every moved key followed, each part the same object when
 * nothing in it moved; `rebound` lists his own tab bindings that moved, for
 * the hub to bind again. An agent's binding is the hub's to keep, never
 * taken over as his.
 */
export function followSessionKeys(picks: SessionPicks, moves: ReadonlyMap<string, string>): SessionPicks & { rebound: ChromeBinding[] } {
  const to = (key: string): string => moves.get(key) ?? key;
  const followRecord = <K extends string | number>(rec: Record<K, string>): Record<K, string> => {
    const entries = Object.entries(rec) as [K, string][];
    return entries.some(([, key]) => moves.has(key)) ? (Object.fromEntries(entries.map(([k, key]) => [k, to(key)])) as Record<K, string>) : rec;
  };
  const rebound = picks.bindings.filter((b) => b.boundBy === "user" && moves.has(b.sessionKey)).map((b) => ({ ...b, sessionKey: to(b.sessionKey) }));
  return {
    selected: picks.selected === null ? null : to(picks.selected),
    tabSessions: followRecord(picks.tabSessions),
    preferredSessions: followRecord(picks.preferredSessions),
    bindings: rebound.length > 0 ? picks.bindings.map((b) => rebound.find((r) => r.tabId === b.tabId) ?? b) : picks.bindings,
    rebound,
  };
}

/**
 * The live list once his Enable harness / Track of `fromKey` was answered with
 * its run: its entry under `run:<id>`, on the ticket with `harnessStatus`
 * updated, until the hub's own list says the same. The list as it is when that
 * list came first.
 */
export function adoptedSessions(
  sessions: ChromeSessionSummary[],
  fromKey: string,
  runKey: string,
  ticket: Pick<ChromeTicketSummary, "slug" | "title" | "project">,
  features?: HarnessFeatures,
): ChromeSessionSummary[] {
  if (fromKey === runKey || sessions.some((s) => s.key === runKey)) {
    if (!features || !sessions.some((s) => s.key === runKey && !s.features)) return sessions;
    return sessions.map((s) => (s.key === runKey && !s.features ? { ...s, features } : s));
  }
  return sessions.map((s) =>
    s.key === fromKey
      ? {
          ...s,
          key: runKey,
          ticketSlug: ticket.slug,
          ticketTitle: ticket.title,
          project: ticket.project,
          harnessStatus: s.harnessStatus === "workspace" ? "workspace" : "adopted",
          ...(features ? { features } : {}),
        }
      : s,
  );
}

/**
 * The live list once his Disable harness (`session.detach`) of `fromKey` was
 * answered with its underlying `terminalKey`: its entry moves back from
 * `run:<id>` to `terminalKey`, clearing ticket metadata and setting
 * `harnessStatus: "off"`, until the hub's own `sessions.updated` says the same.
 * The list as it is when `terminalKey` is null, unchanged, or already listed.
 */
export function detachedSessions(
  sessions: ChromeSessionSummary[],
  fromKey: string,
  terminalKey: string | null,
): ChromeSessionSummary[] {
  if (!terminalKey || fromKey === terminalKey || sessions.some((s) => s.key === terminalKey)) return sessions;
  let changed = false;
  const next = sessions.map((s) => {
    if (s.key !== fromKey) return s;
    changed = true;
    return {
      ...s,
      key: terminalKey,
      ticketSlug: null,
      ticketTitle: null,
      harnessStatus: "off" as const,
      features: undefined,
    };
  });
  return changed ? next : sessions;
}
