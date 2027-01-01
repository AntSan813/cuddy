/**
 * Shared types and localhost invariants for cuddy's Chrome bridge: spoken
 * between `cuddy serve`, `cuddy mcp`, and the Manifest V3 Chrome extension
 * (`extension/`). Pure TypeScript with no Node or Bun imports so both sides
 * share one contract.
 */
import type { PageErrorDigest } from "./chrome-diagnostics";
import type { HarnessId } from "./harness-id";
import type { LoopAmendOp, LoopSnapshot } from "./loop-schema";
import type { MachineIconKind } from "./machine-icon";
import type { StateWord } from "./state-words";
import type { TicketStatus } from "./tickets";

export type * from "./loop-schema";

export const CHROME_PROTOCOL_VERSION = 1;

/** Strictly loopback HTTP(S) URLs (`localhost`, `127.0.0.1`, `[::1]`). */
export function isLocalhostUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
  } catch {
    return false;
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
}

/** True for RFC 1918 private IPv4 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`, `::1`), or IPv6 ULA (`fc00::/7`). Excludes link-local `169.254/16`. */
export function isPrivateLanIp(raw: string): boolean {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  if (addr === "::1") return true;
  const ipv4 = parseIpv4Octets(addr);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  // IPv6 Unique Local Address (fc00::/7 -> fc.. or fd..), valid hex/colon characters only.
  if (/^f[cd][0-9a-f]{2}:[0-9a-f:]+$/i.test(addr) && !addr.includes(":::")) return true;
  return false;
}

/**
 * True for hostnames pointing strictly to loopback or a private home LAN:
 * - `localhost`, `*.localhost` (e.g. `app.feat.dev.localhost`)
 * - loopback or RFC 1918 / IPv6 ULA IP literals (`127.0.0.1`, `192.168.0.10`, `10.x.x.x`, `172.16-31.x.x`, `[::1]`)
 * - `*.local` (mDNS)
 * - `*.sslip.io` ONLY when the embedded IPv4 address is itself RFC 1918 / loopback (cuddy phone previews)
 */
export function isLocalOrLanHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isPrivateLanIp(h)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/.test(h)) return true;
  if (h.endsWith(".sslip.io")) {
    const base = h.slice(0, -".sslip.io".length);
    const dashMatch = /(?:^|\.)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/.exec(base);
    if (dashMatch) {
      return isPrivateLanIp(`${dashMatch[1]}.${dashMatch[2]}.${dashMatch[3]}.${dashMatch[4]}`);
    }
    const dotMatch = /(?:^|\.)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(base);
    if (dotMatch) {
      return isPrivateLanIp(dotMatch[1]);
    }
  }
  return false;
}

/** An http(s) URL's hostname, lowercase; null for any other URL or none. */
function httpHostnameOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Loopback or private-LAN HTTP(S) URLs: the hub's own pages, and where agents may read and drive by default. */
export function isLocalOrLanUrl(raw: string): boolean {
  const host = httpHostnameOf(raw);
  return host !== null && isLocalOrLanHost(host);
}

/** Two or more DNS labels, none starting or ending with a dash, the last not all digits (so never an IP literal). */
function isMultiLabelDnsName(name: string): boolean {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(name)) return false;
  const labels = name.split(".");
  return labels.every((l) => l.length <= 63 && !l.startsWith("-") && !l.endsWith("-")) && !/^\d+$/.test(labels[labels.length - 1]!);
}

/**
 * config.yaml's `preview_domains` as cuddy uses them: each lowercase, without
 * a leading `*.` or `.` or a trailing dot, and kept only when it is a domain
 * of two or more labels (`dev.example.com`; never a bare `com`, a wildcard
 * left inside, a port, a path, or whitespace); first spelling wins. Anything
 * else is dropped, never an error: a typo must not stop cuddy reading its config.
 */
export function normalizePreviewDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .filter((d): d is string => typeof d === "string")
    .map((d) => d.trim().toLowerCase().replace(/^\*?\./, "").replace(/\.$/, ""))
    .filter(isMultiLabelDnsName);
  return [...new Set(out)];
}

/**
 * The configured preview domain `rawHost` is a subdomain of (the longest, when
 * one holds another), or null. Never the bare domain itself, never a host that
 * merely ends in the same letters (`evil-dev.example.com`). `previewDomains`
 * are normalized (normalizePreviewDomains); `rawHost` may carry a port or a
 * trailing dot, and anything that isn't then a DNS name matches nothing.
 */
export function matchPreviewDomain(rawHost: string, previewDomains: readonly string[]): string | null {
  const host = rawHost.trim().toLowerCase().replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  if (!isMultiLabelDnsName(host)) return null;
  return previewDomains.filter((d) => d !== "" && host.endsWith(`.${d}`)).sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Whether `rawHost` is a subdomain of a configured preview domain (matchPreviewDomain). */
export function isPreviewDomainHost(rawHost: string, previewDomains: readonly string[]): boolean {
  return matchPreviewDomain(rawHost, previewDomains) !== null;
}

/**
 * Hosts a tab may be bound to a session and annotated on: loopback and the
 * private LAN, plus subdomains of the preview domains he configured for
 * workspaces another tool serves. Wider than isLocalOrLanHost on purpose;
 * the hub connection, and where agents read and drive by default, stay on that.
 */
export function isWorkspaceTabHost(rawHost: string, previewDomains?: readonly string[]): boolean {
  return isLocalOrLanHost(rawHost) || isPreviewDomainHost(rawHost, previewDomains ?? []);
}

/** An http(s) URL on a workspace tab host (isWorkspaceTabHost). */
export function isWorkspaceTabUrl(raw: string, previewDomains?: readonly string[]): boolean {
  const host = httpHostnameOf(raw);
  return host !== null && isWorkspaceTabHost(host, previewDomains);
}

/** The Chrome match patterns covering every subdomain of a preview domain, https first. */
export function previewDomainPatterns(domain: string): string[] {
  return [`https://*.${domain}/*`, `http://*.${domain}/*`];
}

/**
 * The normalized `http(s)` URL of any web page, or null: the only pages a text
 * selection may be sent from. Chrome hands the selection to the extension on an
 * explicit right-click, so this is wider than `isLocalOrLanUrl` by design.
 */
export function webPageUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a page URL to its stable `origin + pathname` key for anchoring
 * persistent annotation threads across reloads, `#hash` navigation, and
 * volatile query parameters. Drops trailing slashes except for root `/`.
 * Handles invalid URLs gracefully without throwing.
 */
export function normalizePageKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin}${pathname}`;
  } catch {
    const noHash = trimmed.split("#", 1)[0] ?? trimmed;
    const noQuery = noHash.split("?", 1)[0] ?? noHash;
    const stripped = noQuery.replace(/\/+$/, "");
    return stripped || (noQuery.startsWith("/") ? "/" : "");
  }
}

/**
 * One view of a page: its page key (normalizePageKey) and its query, its
 * `#hash` left out. A region pin, which has no element to find, shows only
 * on the view it was pinned on: `?tab=billing` is not `?tab=team`.
 */
export function pageViewKey(rawUrl: string): string {
  const key = normalizePageKey(rawUrl);
  try {
    return `${key}${new URL(rawUrl.trim()).search}`;
  } catch {
    return key;
  }
}

/**
 * A live workspace as the extension matches a tab's URL to it: the ports its
 * addressable services run on (or are allocated), the hostnames Caddy serves
 * them at, its ticket, and the live Herdr session working in it (its key).
 */
export interface ChromeWorkspaceEntry {
  uid: string;
  /** Its Caddy slug; "" when it has none. */
  slug: string;
  project: string;
  branch: string;
  dir: string;
  ticketSlug: string | null;
  ticketTitle: string | null;
  /** The key of the live Herdr agent session in it (or on its ticket): what a tab on it sends to. */
  sessionId: string | null;
  ports: number[];
  /** Lowercase. */
  hosts: string[];
  /**
   * Lowercase names a preview-domain host's first label starts with when it
   * serves this workspace (`proj123` for `proj123-ui.box.dev.example.com`);
   * set only on a live session's folder another tool serves (chrome-workspaces.ts).
   */
  hostPrefixes?: string[];
}

/**
 * The workspace whose host prefix names `label` most specifically: equal to
 * it, or it followed by a dash (`proj123` names `proj123-ui`, never
 * `proj1234`). Null when none does, or when two workspaces tie for the
 * longest: a tab is never bound to a guess between two agents.
 */
function workspaceByHostPrefix(label: string, workspaces: readonly ChromeWorkspaceEntry[]): ChromeWorkspaceEntry | null {
  const scored = workspaces.map((ws) => ({
    ws,
    length: Math.max(-1, ...(ws.hostPrefixes ?? []).filter((p) => p !== "" && (label === p || label.startsWith(`${p}-`))).map((p) => p.length)),
  }));
  const best = Math.max(-1, ...scored.map((s) => s.length));
  const top = scored.filter((s) => s.length === best);
  return best >= 0 && top.length === 1 ? top[0]!.ws : null;
}

/** `127.0.0.1`, any `127/8`, `localhost`, `*.localhost` (RFC 6761) and `[::1]`, as a URL's hostname or a bare host gives it. */
export function isLoopbackHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export interface WorkspaceMatchOptions {
  /** config.yaml's preview domains (normalizePreviewDomains). */
  previewDomains?: readonly string[];
  /**
   * The hosts that reach the machine the workspaces' ports are on, as the
   * caller sees it: loopback (named by any loopback host here) when the
   * browser runs there, that machine's LAN address. A port is only that
   * machine's on one of these: another machine's `192.168.x.y:<port>` is
   * its own service, and from a browser on another machine, its own
   * localhost is too. Absent: every loopback and LAN host counts.
   */
  localHosts?: readonly string[];
}

/**
 * The extension's `localHosts`: the host it reaches the hub at, where the
 * hub's workspaces' ports are. Loopback when the browser runs on the hub's
 * machine; its LAN address from another. Undefined when the URL is unreadable.
 */
export function hubHosts(hubUrl: string | null): string[] | undefined {
  const host = hubUrl ? httpHostnameOf(hubUrl) : null;
  return host === null ? undefined : [host];
}

/** Whether a page's host is the machine the workspaces' ports are on, by `localHosts`. */
function isLocalPortHost(host: string, localHosts: readonly string[] | undefined): boolean {
  if (localHosts === undefined) return true;
  const bare = (h: string) => h.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return localHosts.some((h) => (isLoopbackHost(h) ? isLoopbackHost(host) : bare(h) === bare(host)));
}

/**
 * The live workspace a page belongs to, or null: only an http(s) page on a
 * workspace tab host (isWorkspaceTabHost). First a workspace's exact
 * hostname (a Caddy host, or an explicit preview host); then, on loopback or
 * the LAN, an explicit port one of its services has, on a host that is the
 * workspaces' own machine (`opts.localHosts`; a hostname names one
 * workspace's service, a port only says which); on a preview domain, the
 * host's first label by the workspaces' host prefixes, longest first.
 */
export function matchWorkspaceForUrl(url: string, workspaces: readonly ChromeWorkspaceEntry[], opts: WorkspaceMatchOptions = {}): ChromeWorkspaceEntry | null {
  const hostname = httpHostnameOf(url);
  if (hostname === null) return null;
  const local = isLocalOrLanHost(hostname);
  if (!local && !isPreviewDomainHost(hostname, opts.previewDomains ?? [])) return null;
  const host = local ? hostname : hostname.replace(/\.$/, "");
  const byHost = workspaces.find((ws) => ws.hosts.some((h) => h.toLowerCase() === host));
  if (byHost) return byHost;
  if (!local) return workspaceByHostPrefix(host.split(".")[0]!, workspaces);
  if (!isLocalPortHost(host, opts.localHosts)) return null;
  const rawPort = new URL(url).port;
  const port = rawPort ? Number(rawPort) : null;
  return port === null ? null : (workspaces.find((ws) => ws.ports.includes(port)) ?? null);
}

export interface ChromeTab {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  updatedAt: number;
  /** Set only on a non-local tab the user allowed agents on, from the Side Panel: the one origin that grant covers. */
  agentGrantOrigin?: string;
}

export type SessionStateWord = "working" | "idle" | "done" | "blocked" | "error" | "unknown";

export type ChromeTerminalBackendId = "hc" | "herdr" | "tmux";

export interface ChromeTerminalCapabilities {
  status: boolean;
  machines: boolean;
  events: boolean;
  attach: boolean;
  manageHosts: boolean;
  daemonControl: boolean;
}

export interface ChromeDaemonStatus {
  running: boolean;
  version: string | null;
  homeHost: string | null;
  detail?: string | null;
}

export interface ChromeMachineDetail {
  name: string;
  state: "connected" | "connecting" | "needs_login" | "unreachable";
  host?: string | null;
  target?: string | null;
  version?: string | null;
  home?: boolean;
}

/** The terminal backends he may choose for new terminals (config.yaml terminal_backend; `backend.select`). */
export type ChromeSelectableBackend = "hc" | "tmux";

export interface ChromeTerminalBackendInfo {
  /** The backend new terminals start in: the one he chose (config.yaml terminal_backend). */
  id: ChromeTerminalBackendId;
  label: string;
  version: string | null;
  capabilities: ChromeTerminalCapabilities;
  daemon: ChromeDaemonStatus | null;
  machines: ChromeMachineDetail[];
  /** What `backend.select` may choose. Absent from an older hub: none to choose, Herdr only. */
  availableBackends?: readonly ChromeSelectableBackend[];
}

export interface ChromeProjectSummary {
  name: string;
  path: string;
}

export type ChromeFiledByKind = "you" | "agent" | "orchestrator";

/** Optional filing lineage fields carried on tickets filed by an agent or orchestrator (and on ChromeTicketDetail). */
export interface ChromeTicketLineage {
  filedByKind?: ChromeFiledByKind;
  filedByLabel?: string | null;
  filedByProject?: string | null;
  filedByTicketSlug?: string | null;
  filedByOrchestratorLive?: boolean | null;
  orchestratorGone?: boolean;
  filedReason?: string | null;
}

/** Optional filing lineage fields carried on sessions working on a ticket filed by an orchestrator or another agent. */
export interface ChromeSessionLineage {
  lineageKind?: "orchestrator" | "agent" | null;
  lineageLabel?: string | null;
  lineageProject?: string | null;
  lineageTicketSlug?: string | null;
  orchestratorGone?: boolean;
}

export interface ChromeTicketSummary extends ChromeTicketLineage {
  slug: string;
  title: string;
  status: string;
  project: string;
  /** When it last changed: any edit moves it. Absent from an older hub. */
  updatedAt?: number;
  /** An adopted chat's ticket, not yet on his backlog (`ticket.promote` puts it there). Absent from an older hub: not a draft. */
  draft?: boolean;
  /** Who filed it, in the two-way shape (`"you" | "agent"`). Present when agent/orchestrator-filed or on detail views. */
  filedBy?: "you" | "agent";
}

export type ChromeSessionKind = "agent" | "shell";
export type ChromeSessionHarness = HarnessId | "shell";
export type ChromeHarnessStatus = "off" | "adopted" | "workspace";
export type ChromeToolReadiness = "native" | "cli" | "shell";

// ── Per-session Harness feature configuration (pure, browser-safe) ──────────

export type HarnessFeatureKey = "tasks" | "loop" | "telemetry";
export const HARNESS_FEATURE_KEYS: readonly HarnessFeatureKey[] = ["tasks", "loop", "telemetry"];

export interface HarnessFeatures {
  tasks: boolean;
  loop: boolean;
  telemetry: boolean;
}

export type HarnessFeaturesPatch = Partial<HarnessFeatures>;

/** Default per-session harness features: drafts start with Dev Loop off; real tickets have all three on. */
export function defaultHarnessFeatures(opts: { isDraft: boolean }): HarnessFeatures {
  return {
    tasks: true,
    loop: !opts.isDraft,
    telemetry: true,
  };
}

/**
 * Fail-safe reader for `runs.features_json`: parses a JSON object if valid,
 * picks only own boolean values for `"tasks" | "loop" | "telemetry"`, and
 * ignores unknown keys, non-booleans, and malformed JSON without throwing.
 */
export function parseHarnessFeaturesPatch(raw: string | null | undefined): HarnessFeaturesPatch {
  if (typeof raw !== "string" || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const out: HarnessFeaturesPatch = {};
  for (const key of HARNESS_FEATURE_KEYS) {
    if (Object.hasOwn(obj, key) && typeof obj[key] === "boolean") {
      out[key] = obj[key] as boolean;
    }
  }
  return out;
}

/**
 * Strict validator for user-supplied feature patches (`agent.adopt --features`,
 * WS `session.configure` / `session.adopt_draft` / `terminal.launch`): requires
 * a plain object whose own keys are strictly a subset of `tasks | loop | telemetry`
 * with boolean values. Rejects prototype keys, arrays, unknown keys, and non-booleans.
 */
export function validateHarnessFeaturesPatch(
  raw: unknown,
  opts: { requireNonEmpty?: boolean } = {},
): { ok: true; value: HarnessFeaturesPatch } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "features must be a JSON object with boolean keys (tasks, loop, telemetry)." };
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, error: "features must be a plain object with boolean keys (tasks, loop, telemetry)." };
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.getOwnPropertyNames(obj);
  const out: HarnessFeaturesPatch = {};
  for (const key of keys) {
    if (key !== "tasks" && key !== "loop" && key !== "telemetry") {
      return { ok: false, error: `Unknown harness feature "${key}". Allowed: ${HARNESS_FEATURE_KEYS.join(", ")}.` };
    }
    const val = obj[key];
    if (typeof val !== "boolean") {
      return { ok: false, error: `Harness feature "${key}" must be a boolean.` };
    }
    out[key] = val;
  }
  if (opts.requireNonEmpty && Object.keys(out).length === 0) {
    return { ok: false, error: `features must include at least one key (${HARNESS_FEATURE_KEYS.join(", ")}).` };
  }
  return { ok: true, value: out };
}

/** Resolve effective harness features for a run by merging its stored sparse overrides onto defaults. */
export function resolveHarnessFeatures(raw: string | null | undefined, opts: { isDraft: boolean }): HarnessFeatures {
  return {
    ...defaultHarnessFeatures(opts),
    ...parseHarnessFeaturesPatch(raw),
  };
}

/**
 * Sparse diff serializer for `runs.features_json`: emits ONLY keys differing
 * from `defaultHarnessFeatures(opts)` in deterministic order (`tasks`, `loop`,
 * `telemetry`), returning `null` when all keys equal defaults.
 */
export function encodeHarnessFeatures(resolved: HarnessFeatures, opts: { isDraft: boolean }): string | null {
  const defaults = defaultHarnessFeatures(opts);
  const diff: HarnessFeaturesPatch = {};
  let hasDiff = false;
  for (const key of HARNESS_FEATURE_KEYS) {
    if (resolved[key] !== defaults[key]) {
      diff[key] = resolved[key];
      hasDiff = true;
    }
  }
  return hasDiff ? JSON.stringify(diff) : null;
}

/**
 * Plain-text CLI orientation prompt sent when the user explicitly clicks Brief
 * on a tracked terminal. Tailored to which of `tasks` and `loop` are
 * enabled; defaults to both on (byte-for-byte identical to the 2-line prompt).
 */
export function formatSessionBrief(ticketSlug: string, features?: Pick<HarnessFeatures, "tasks" | "loop">): string {
  const tasks = features?.tasks ?? true;
  const loop = features?.loop ?? true;
  const tasksLine = `Track multi-step work on the cuddy Tasks board: cuddy task add "<title>" --ticket ${ticketSlug} · cuddy task start <id> · cuddy task done <id> · cuddy task block <id> "<reason>"`;
  const loopLine = `Move the dev loop as stages progress: cuddy loop view --ticket ${ticketSlug} · cuddy loop start <step> --ticket ${ticketSlug} · cuddy loop done <step> --ticket ${ticketSlug}`;
  if (tasks && loop) {
    return [`This terminal is tracked by cuddy on ticket ${ticketSlug}. ${tasksLine}`, loopLine].join("\n");
  }
  if (tasks) {
    return `This terminal is tracked by cuddy on ticket ${ticketSlug}. ${tasksLine}`;
  }
  if (loop) {
    return `This terminal is tracked by cuddy on ticket ${ticketSlug}. ${loopLine}`;
  }
  return "";
}

export interface ChromeSessionSummary extends ChromeSessionLineage {
  /** Canonical cuddy session key: "run:<id>" or "<backend>:<address>". */
  key: string;
  /** Target string accepted by Peek / terminal attach (run id, ticket slug, or terminal address). */
  target: string;
  /** Terminal backend hosting this session ("hc" | "herdr" | "tmux"). */
  backend: ChromeTerminalBackendId;
  /** Whether this session is an AI coding agent/orchestrator or a plain shell terminal (defaults to `"agent"`). */
  kind?: ChromeSessionKind;
  /** Whether this session runs on the hub's home machine (`true`) or a remote connected machine (`false`). */
  isHome?: boolean;
  /** Backend-neutral terminal address (e.g. "t7" or "machine/t7"), or null when unavailable. */
  terminalAddress: string | null;
  /** Herdr Core address ("t7" or "machine/t7"), kept alongside `terminalAddress` for backwards compatibility. */
  hcAddress: string | null;
  /** Human-readable session name resolved from ticket, Herdr tab/name/title, or chat transcript. */
  name?: string | null;
  /** Herdr space / tab location from `labels.where` (e.g. `"Projects / cuddy v2"`), or null. */
  where?: string | null;
  /** Role from Herdr `cuddy.role` label (e.g. `"orchestrator"` or `"host-auth"`), or null. */
  role?: "orchestrator" | "host-auth" | null;
  /** Project from Herdr `cuddy.project` label (or run/ticket project), or null. */
  project?: string | null;
  harness: ChromeSessionHarness;
  machine: string;
  folder: string;
  ticketSlug: string | null;
  ticketTitle: string | null;
  status: SessionStateWord;
  blockedKind: "question" | "permission" | "auth" | null;
  message: string | null;
  /** Whether cuddy can send prompts and attach a live terminal via Herdr Core. */
  controllable: boolean;
  reachable: boolean;
  /** Whether cuddy's harness tracking is off, adopted ad-hoc, or workspace-managed. Absent from an older hub. */
  harnessStatus?: ChromeHarnessStatus;
  /** Resolved per-session harness features; populated when tracked (`run !== null`), omitted for untracked/shell sessions. */
  features?: HarnessFeatures;
  /** Whether the session has native cuddy MCP/extension tools wired, falls back to CLI, or is a plain shell. Absent from an older hub. */
  toolReadiness?: ChromeToolReadiness;
  /** When its terminal's status last changed (epoch ms): the Tasks tab's Now strip counts from it. Null or absent when unknown. */
  statusAt?: number | null;
  /**
   * What it is doing, in a line: Herdr Core's status message, else the step
   * its own to-do list is on. Null or absent when neither says.
   */
  statusMessage?: string | null;
  /** How many turns its terminal has run (hc counts one each time it stops working). Null or absent when unknown. */
  turnCount?: number | null;
  /**
   * Its harness's own to-do list (Claude's TodoWrite, Codex's update_plan),
   * read from its transcript: read only, never cuddy tasks. Absent when it
   * kept none.
   */
  transcriptTodos?: TranscriptTodo[];
}

/** One step of a session's own to-do list, as its transcript last listed it. */
export interface TranscriptTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

// ── The sea, for the Side Panel's Sea tab ─────────────────────────────────

/** One chat at sea: a Live Now row, or a Harbor row. */
export interface ChromeSeaSession extends ChromeSessionLineage {
  /** Canonical cuddy session key: "run:<id>" or "hc:<address>". */
  key: string;
  /** Its terminal's address when it has one ("t3", "workstation/t3"), else the word that names it to a verb. */
  target: string;
  /** What the Deck calls it: its ticket's title, else its own name, else its folder's. */
  name: string;
  project: string | null;
  harness: HarnessId;
  /** The hull's letter: C claude, X codex, P pi, A agy. */
  letter: string;
  machine: string;
  machineIconKind: MachineIconKind;
  /** "workstation (Linux machine over SSH)": the icon's hover text. */
  machineTitle: string;
  isHome: boolean;
  status: StateWord;
  /** Whether attention is asked of him: blocked, or it died. */
  attention: boolean;
  role: "orchestrator" | null;
  ticketSlug: string | null;
  ticketTitle: string | null;
  turns: number | null;
  /** How long it has been in its state, compact ("<1m", "4m", "2h", "3d"); null when no source says. */
  ageLabel: string | null;
  message: string | null;
  outOfReach: boolean;
  /** Whether its project can be changed (session.setProject): a live Herdr chat on no ticket, not an orchestrator. */
  canMapProject: boolean;
}

/** A sailing boat drawn on a project card's route, at the stage its ticket is in (null: on no ticket). */
export interface ChromeSeaBoat {
  key: string;
  name: string;
  status: StateWord;
  stage: "todo" | "ready" | "in_progress" | "in_review" | "done" | "blocked" | null;
  harness: HarnessId;
  letter: string;
}

export interface ChromeSeaTicket {
  slug: string;
  title: string;
  /** blocked, in_progress or in_review: the active ones. */
  status: TicketStatus;
  /** Things waiting on it with no agent on it (a buoy). */
  waiting: number;
}

/** One project card: a project's route. */
export interface ChromeSeaProject {
  /** The route's key: "project:<name>". */
  key: string;
  /** The project it names. */
  slug: string;
  name: string;
  /** Where the Chart shows its tickets. */
  chartHref: string;
  counts: { todo: number; ready: number; inProgress: number; inReview: number; blocked: number; doneToday: number };
  /** Blocked, then in progress, then in review; newest first within each. */
  activeTickets: ChromeSeaTicket[];
  /** Live sessions sailing on it now (sailing or quiet), in urgency order. */
  activeBoats: ChromeSeaBoat[];
  threadCount: number;
  readyThreadCount: number;
  /** Unstarted inbox tickets proposed by an orchestrator or workspace agent in this project. */
  agentInboxCount?: number;
}

/** The Deck's sea in one payload: the same tiers the Deck draws, so the Side Panel needs no logic of its own. */
export interface ChromeSeaSnapshot {
  at: number;
  summary: { waiting: number; sailing: number; anchored: number; shippedToday: number };
  liveNow: ChromeSeaSession[];
  projects: ChromeSeaProject[];
  harbor: ChromeSeaSession[];
  /** The projects a chat may be mapped to (session.setProject), sorted. */
  availableProjects: string[];
}

// ── Tickets on demand, for the Sea tab's project and ticket views ───────────
//
// Asked for when he opens one (tickets.list, ticket.get), never pushed: the
// recurring welcome and sea.updated carry no ticket's description.

/** Rows per tickets.list page: asked for when a query names none, and the most one answer holds. */
export const TICKET_PAGE_DEFAULT = 50;
export const TICKET_PAGE_MAX = 200;

/** Which tickets `tickets.list` pages through. */
export interface ChromeTicketQuery {
  /** One project's; every project's when absent. */
  project?: string;
  /** Only these statuses; every one but archived when absent or empty. */
  statuses?: TicketStatus[];
  /** "today": only those moved to done since local midnight, as the Deck counts shipped today. Default "all". */
  period?: "all" | "today";
  /** The previous page's `nextCursor`. */
  cursor?: string;
  /** Rows per page: default 50, at most 200. */
  limit?: number;
}

/** One row of a project's ticket list. */
export interface ChromeTicketRow extends ChromeTicketLineage {
  slug: string;
  title: string;
  status: TicketStatus;
  project: string;
  updatedAt: number;
  /** Its active (not resolved) annotation threads. */
  threadCount: number;
  /** Who filed it, in the two-way shape (`"you" | "agent"`). Present on agent/orchestrator-filed rows. */
  filedBy?: "you" | "agent";
}

/** The filter pills' counts: the project's tickets by what they ask of him, whatever the query filtered. */
export interface ChromeTicketCounts {
  /** To do, ready, in progress, blocked and in review. */
  open: number;
  blocked: number;
  doing: number;
  review: number;
  /** To do and ready. */
  queued: number;
  doneToday: number;
}

/** A page of `tickets.list`: blocked first, then in progress, in review, ready, to do; his Chart order within each; done ones newest first. */
export interface ChromeTicketList {
  tickets: ChromeTicketRow[];
  /** How many match the query, across every page. */
  total: number;
  /** Where the next page starts; null on the last. */
  nextCursor: string | null;
  counts: ChromeTicketCounts;
}

/** Another ticket a ticket waits on or holds up. */
export interface ChromeTicketMention {
  slug: string;
  title: string;
  status: TicketStatus;
}

/** One ticket whole, as the Sea tab's ticket view shows it (`ticket.get`): its written fields, links, work and tasks. */
export interface ChromeTicketDetail extends ChromeTicketLineage {
  slug: string;
  title: string;
  status: TicketStatus;
  project: string;
  /** What it delivers: a change, or findings (research, audit, spike). */
  deliverable: "change" | "findings";
  isEpic: boolean;
  /** Its overview, Markdown. */
  description: string;
  requirements: string;
  technicalDetails: string;
  story: string;
  blockedReason: string | null;
  externalRef: string | null;
  filedBy: "you" | "agent";
  /** As ChromeTicketSummary's. Absent from an older hub: not a draft. */
  draft?: boolean;
  createdAt: number;
  updatedAt: number;
  waitsOn: ChromeTicketMention[];
  holdsUp: ChromeTicketMention[];
  /** Its live workspace (the one its run is in, else its own); null with none. */
  workspace: { branch: string; slug: string | null; machine: string | null } | null;
  /** The live session on it, by key; null with none. */
  sessionKey: string | null;
  /** Its dev loop as it stands; its `pr` step carries its pull requests. */
  loop: LoopSnapshot;
  /** Every task on it, done ones included, in board order. */
  tasks: ChromeTaskSummary[];
  /** His pins on it its agent hasn't triaged yet. */
  annotations: ChromeAnnotationSummary[];
}

export interface ChromeBinding {
  tabId: number;
  sessionKey: string;
  boundBy: "user" | "agent";
  boundAt: number;
  url: string;
  title: string;
}

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementTarget {
  selector: string;
  tag: string;
  id: string | null;
  classes: string[];
  role: string | null;
  ariaLabel: string | null;
  text: string;
  outerHtml: string;
  rect: ElementRect;
  computedStyles: Record<string, string>;
  reactComponents?: string[];
}

export interface ViewportInfo {
  width: number;
  height: number;
  dpr: number;
  scrollX?: number;
  scrollY?: number;
}

export interface FeedbackPin {
  id: string;
  index: number;
  kind: "element" | "group" | "region";
  url: string;
  title: string;
  viewport: ViewportInfo;
  note: string;
  elements: ElementTarget[];
  regionRect: ElementRect;
  cropPngBase64?: string | null;
  createdAt: number;
}

export interface FeedbackBatch {
  id: string;
  sessionKey: string;
  tabId: number | null;
  url: string;
  title: string;
  viewport: ViewportInfo;
  message: string;
  pins: FeedbackPin[];
  viewportPngBase64?: string | null;
  ticketSlug?: string | null;
  /** The page's recent console errors and failed requests when the user annotated it; absent when it had none. */
  pageErrors?: PageErrorDigest | null;
}

/** Text the user selected on any web page and sent to a session from Chrome's right-click menu. */
export interface SelectionSend {
  sessionKey: string;
  /** Chrome's `info.selectionText`: untrusted page text, clamped by the hub. */
  text: string;
  pageUrl: string;
  pageTitle: string;
}

export interface DomHeading {
  level: number;
  text: string;
  selector: string;
}

export interface DomInteractiveElement {
  /** Handle for agent actions (`e1`, `e2`, ... in document order), valid until the next snapshot of the tab. */
  ref?: string;
  tag: string;
  role: string | null;
  label: string;
  /** An `<input>`'s type. */
  type?: string;
  /** An editable control's current value; never a password or payment field's, which say `redacted` instead. */
  value?: string;
  redacted?: true;
  scrollable?: true;
  disabled?: true;
  selector: string;
  rect: ElementRect;
}

export interface DomSnapshot {
  tabId: number;
  url: string;
  title: string;
  viewport: ViewportInfo;
  headings: DomHeading[];
  interactive: DomInteractiveElement[];
  textPreview: string;
  screenshotPngBase64?: string | null;
  screenshotError?: string | null;
}

export type AnnotationThreadStatus = "open" | "acknowledged" | "done" | "resolved";
export type AnnotationThreadKind = "element" | "region" | "note";
export type AnnotationThreadAuthor = "user" | "agent";

/** Normalize external or legacy thread status strings (`"answered"` -> `"acknowledged"`). */
export function normalizeThreadStatus(raw: string): AnnotationThreadStatus | null {
  const s = raw.trim().toLowerCase();
  if (s === "open" || s === "acknowledged" || s === "done" || s === "resolved") return s;
  if (s === "answered") return "acknowledged";
  return null;
}

export interface AnnotationThreadAnchor {
  selector: string | null;
  tag: string | null;
  textSnippet: string | null;
  pinKind?: "element" | "group" | "region";
  docX: number;
  docY: number;
  rect: ElementRect;
  viewport: ViewportInfo;
  reactComponents?: string[];
}

/** A screenshot saved with a thread message: the element crop, the annotated viewport, or one he attached to a reply. */
export type ThreadAttachmentKind = "crop" | "viewport" | "screenshot";

/** How a screenshot's thumbnail is captioned, wherever one is drawn. */
export const ATTACHMENT_KIND_LABEL: Readonly<Record<ThreadAttachmentKind, string>> = { crop: "Crop", viewport: "Viewport", screenshot: "Screenshot" };

/** The image types a reply's attached screenshot may be (checked by its bytes as well). */
export const REPLY_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ReplyImageMime = (typeof REPLY_IMAGE_MIMES)[number];
/** The largest screenshot a reply may attach, the same 8 MB as an image pasted into a terminal. */
export const MAX_REPLY_IMAGE_BYTES = 8 << 20;

/** A screenshot attached to a reply, as the Side Panel sends it: its bytes as base64, and its type. Both or neither. */
export interface ReplyImage {
  imageBase64?: string;
  imageMime?: string;
}

export interface AnnotationThreadAttachment {
  kind: ThreadAttachmentKind;
  /** Relative to `~/.cuddy/tmp/chrome-feedback/` (`<capture-dir>/pin-1.png`); served only by its message position, never as a client-supplied path. */
  relPath: string;
}

export interface AnnotationThreadMessage {
  id: string;
  threadId: string;
  author: AnnotationThreadAuthor;
  body: string;
  authorLabel: string | null;
  createdAt: number;
  /** Screenshots captured with this message (crop first, then viewport); absent when none. */
  attachments?: AnnotationThreadAttachment[];
}

/**
 * A thread's id and its messages' ids, as attachment routes match them: a
 * task's (`tsk-`, `tmsg-`), one imported from chrome-threads.db (`th-`,
 * `msg-`), or an annotation's (`ann-`), whose screenshots are its own, so
 * it stands in for its message too. Each is 6 or 8 hex digits, 4 more when
 * the first draw was taken.
 */
export const THREAD_ID_PATTERN = "(?:tsk|th|ann)-[0-9a-f]{6,12}";
export const THREAD_MESSAGE_ID_PATTERN = "(?:tmsg|msg|ann)-[0-9a-f]{8,12}";

/** Token-authed hub path serving a message's `index`th attachment to the Side Panel. */
export function chromeAttachmentPath(threadId: string, messageId: string, index: number): string {
  return `/chrome/attachments/${encodeURIComponent(threadId)}/${encodeURIComponent(messageId)}/${index}`;
}

export interface AnnotationThread {
  id: string;
  /** The task's title (LLM-authored on triage, or overridden by the dev). Absent from an older hub. */
  title?: string;
  pageUrl: string;
  pageKey: string;
  pageTitle: string;
  kind: AnnotationThreadKind;
  selector: string | null;
  targetText: string | null;
  anchor: AnnotationThreadAnchor;
  sessionId: string | null;
  ticketSlug: string | null;
  status: AnnotationThreadStatus;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  messages: AnnotationThreadMessage[];
  /**
   * "queued" while what it says waits for its session to stop waiting on a
   * prompt: saved, but not yet sent, and sent only by his explicit Send.
   * Left out once sent (or for a thread that never waited).
   */
  deliveryState?: "sent" | "queued";
  /**
   * "pending" for a pin that is no thread yet: a pending annotation drawn on
   * its page while its agent triages it (pendingAnnotationPins). It takes no
   * thread action; the Side Panel's Pending triage section acts on it.
   */
  triage?: "pending";
}

export type ChromeTaskSource = "human" | "agent";
/** `task` for a plain task; a Chrome annotation keeps its kind. */
export type ChromeTaskKind = "task" | AnnotationThreadKind;
export type ChromeTaskStatus = "todo" | "doing" | "review" | "done";
/** What the Side Panel's task.status may do to a task (core/tasks.ts, as the user). */
export type ChromeTaskAction = "start" | "done" | "resolve" | "reopen" | "unblock";
export const CHROME_TASK_ACTIONS: readonly ChromeTaskAction[] = ["start", "done", "resolve", "reopen", "unblock"];

/**
 * A task in cuddy.db as the Side Panel lists it (core/tasks.ts): his pins
 * and tasks (`human`) and a workspace agent's plan (`agent`). A pin is also
 * an AnnotationThread, by the same id; its messages here are the thread's.
 */
export interface ChromeTaskSummary {
  id: string;
  ticketSlug: string | null;
  title: string;
  source: ChromeTaskSource;
  kind: ChromeTaskKind;
  status: ChromeTaskStatus;
  /** Why it is blocked; null when it isn't. */
  blockedReason: string | null;
  /** Its place among its ticket's tasks. */
  position: number;
  sessionId: string | null;
  pageUrl: string | null;
  pageTitle: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  /** The step of its ticket's loop it belongs to; null for none. Absent from an older hub. */
  loopStepId?: string | null;
  /** Oldest first; `threadId` is the task's id. */
  messages: AnnotationThreadMessage[];
}

/**
 * Whether his Reply & Unblock reached the task's session: `sent`; `blocked`
 * (it waits on a prompt, never forced past); `no_session` (none to send
 * to, or not one that takes prompts); `gone`; `error` (the send failed).
 * Saved and unblocked in every case.
 */
export type UnblockDelivery = "sent" | "blocked" | "no_session" | "gone" | "error";

/** His override of a ticket's loop from the Side Panel: skip a step with a reason, restore a skipped one, or amend the graph. */
export type ChromeLoopAction = "skip" | "require" | "amend";

/**
 * A pin he dropped on a workspace's tab, held for its agent to triage
 * (core/annotations.ts), as the Side Panel lists it: welcome and
 * threads.updated carry every pending one.
 */
export interface ChromeAnnotationSummary {
  id: string;
  ticketSlug: string | null;
  /** The task it was attached to; null while pending. */
  taskId: string | null;
  triageState: "pending" | "attached" | "dismissed";
  kind: AnnotationThreadKind;
  sessionId: string | null;
  pageUrl: string | null;
  pageKey: string | null;
  pageTitle: string;
  selector: string | null;
  targetText: string | null;
  anchor: AnnotationThreadAnchor | null;
  /** What he wrote on it. */
  comment: string;
  /** Crop first, then viewport; served at chromeAttachmentPath(id, id, index). */
  attachments: AnnotationThreadAttachment[];
  /** "queued" while its prompt waits for his Send now. */
  deliveryState: "sent" | "queued";
  createdAt: number;
  updatedAt: number;
}

/**
 * His triage of a pending annotation from the Side Panel or the Ticket
 * page, when its agent hasn't: a task added for it, attached to one of its
 * ticket's (`taskId`), or dismissed (`reason`, else a default). None types
 * into a terminal; `deliver` is his Send now of a queued one's prompt, the
 * only one that does.
 */
export type ChromeAnnotationTriageAction = "create_task" | "attach" | "dismiss" | "deliver";
export const CHROME_ANNOTATION_TRIAGE_ACTIONS: readonly ChromeAnnotationTriageAction[] = ["create_task", "attach", "dismiss", "deliver"];

/**
 * Pending annotations as the pins a page draws (extension content.ts): each
 * a thread by its own id, open, `triage: "pending"`, his comment its one
 * message. One with no page or pin draws none; a triaged one is no pin of
 * its own (the task it was attached to carries it), so nothing is drawn twice.
 */
export function pendingAnnotationPins(annotations: readonly ChromeAnnotationSummary[]): AnnotationThread[] {
  return annotations.flatMap((a): AnnotationThread[] =>
    a.triageState === "pending" && a.pageUrl && a.pageKey && a.anchor
      ? [
          {
            id: a.id,
            pageUrl: a.pageUrl,
            pageKey: a.pageKey,
            pageTitle: a.pageTitle,
            kind: a.kind,
            selector: a.selector,
            targetText: a.targetText,
            anchor: a.anchor,
            sessionId: a.sessionId,
            ticketSlug: a.ticketSlug,
            status: "open",
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
            resolvedAt: null,
            messages: [
              {
                id: a.id,
                threadId: a.id,
                author: "user",
                body: a.comment,
                authorLabel: "pending triage",
                createdAt: a.createdAt,
                ...(a.attachments.length > 0 ? { attachments: a.attachments } : {}),
              },
            ],
            ...(a.deliveryState === "queued" ? { deliveryState: "queued" as const } : {}),
            triage: "pending",
          },
        ]
      : [],
  );
}

/** One answer a blocked agent's prompt offers, as a button (blocked-prompt.ts). */
export interface BlockedPromptOption {
  id: string;
  /** 1-based, as the prompt numbers it; 0 for an answer cuddy adds (Cancel). */
  index: number;
  label: string;
  /** Where the prompt's cursor is now. */
  selected: boolean;
  /** What answering it presses, in hc's key names: ["enter"], ["down", "enter"], ["esc"]. */
  keys: string[];
  tone: "primary" | "default" | "danger";
}

/** A blocked agent's prompt, as its screen and hc's status say it: what it asks, and the answers it takes. */
export interface BlockedPromptSnapshot {
  kind: "question" | "permission" | "auth" | null;
  /** hc's status message, verbatim: a response names it, so a prompt that changed since isn't answered blind. */
  message: string | null;
  title: string;
  /** The screen's lines around the prompt, without colour codes: at most 18 lines, 1200 characters. */
  excerpt: string;
  options: BlockedPromptOption[];
  /** Whether a typed answer fits: the prompt has a box to tell it what to change, or asks an open question. */
  allowsFreeText: boolean;
  /** The keys that move to the prompt's own typing box before a typed answer, when it has one (never Enter). */
  freeTextKeys: string[];
}

/** How a response to a blocked prompt went: sent, or why nothing was. */
export type BlockedRespondStatus = "sent" | "not_blocked" | "stale" | "gone" | "error";

// ── Insights (core/insights.ts): read from cuddy.db, nothing typed into a terminal ──

/** The windows insights are read over, in days back from now. */
export const INSIGHTS_RANGE_DAYS = [7, 30, 90] as const;
export type InsightsRangeDays = (typeof INSIGHTS_RANGE_DAYS)[number];

/**
 * His Tier 1 telemetry settings (config.yaml `telemetry`): whether each
 * verb and agent tool call is recorded (`tool_calls`), off unless he turned
 * it on, and the projects never recorded even then.
 */
export interface ChromeTelemetrySettings {
  enabled: boolean;
  excludedProjects: string[];
}

/**
 * One thing worth looking at, from a fixed rule whose threshold the range's
 * data crossed: never a guess. `metric` is the measured value that crossed
 * it (a rate from 0 to 1, a count, or milliseconds, as its rule says);
 * `targetHint` names what it is about (a tool, a loop step), or null.
 */
export interface ChromeInsightsLead {
  id: string;
  severity: "warn" | "info";
  title: string;
  detail: string;
  targetHint: string | null;
  metric: number;
}

/** Time agents spent stopped for him, of one blocked kind or one project. */
export interface ChromeInsightsAttentionRow {
  count: number;
  totalMs: number;
  avgMs: number;
}

/** One tool on one surface: how often it was called and refused, the refusal seen most, and how long a call took. */
export interface ChromeInsightsToolRow {
  tool: string;
  surface: string;
  calls: number;
  refusals: number;
  topCode: string | null;
  topField: string | null;
  avgDurationMs: number;
}

/** One loop step across tickets, replayed from loop_events: passes at it, how they ended, and how often the work came back to it. */
export interface ChromeInsightsLoopStage {
  stepId: string;
  entries: number;
  completions: number;
  skips: number;
  /** Entries after a step that comes after it had been worked on: going back. */
  backwardReturns: number;
  /** From entering it to completing or leaving it; null when no pass ended in the range. */
  avgDurationMs: number | null;
}

/**
 * What cuddy.db says about how the work went over a range: always-on
 * ledger facts (runs, blocked spans, task and annotation events, loop
 * events), and the tool calls he opted into. Every number is counted, none
 * estimated; a section with nothing to count is empty, and so are `leads`.
 */
export interface ChromeInsightsSnapshot {
  rangeDays: InsightsRangeDays;
  /** null: every project. */
  project: string | null;
  generatedAt: number;
  telemetry: ChromeTelemetrySettings & {
    /** Every tool call stored, whatever the range or project: what clearing deletes. */
    totalToolCalls: number;
    oldestCallAt: number | null;
  };
  /** What each source can see, so no harness is ranked on what it doesn't report. */
  coverage: {
    /** Harnesses whose terminal reports blocked and idle, so their blocked time is counted. */
    statusHarnesses: HarnessId[];
    /** Harnesses whose transcripts cuddy reads. */
    transcriptHarnesses: HarnessId[];
    /** Whether tool calls are recorded for this view's project (all projects: whether they are on at all). */
    toolCallsEnabled: boolean;
  };
  summary: {
    ticketsTouched: number;
    runsCount: number;
    blockedSpansCount: number;
    totalBlockedMs: number;
    tasksCompleted: number;
    tasksReopened: number;
    annotationsTriaged: number;
    toolCallsCount: number;
    /** Refused calls over all calls; null when there were none. */
    toolRefusalRate: number | null;
  };
  /** At most five, warnings first. */
  leads: ChromeInsightsLead[];
  attention: {
    byKind: (ChromeInsightsAttentionRow & { kind: string })[];
    byProject: (ChromeInsightsAttentionRow & { project: string })[];
  };
  toolFriction: {
    rows: ChromeInsightsToolRow[];
    adoption: { totalRuns: number; runsWithTasks: number; runsWithLoop: number };
  };
  loopRework: {
    stages: ChromeInsightsLoopStage[];
    tasksReopened: number;
    /** His annotations on a ticket while its loop's hand-off stood done. */
    postHandoffAnnotations: number;
  };
}

export type ChromeTicketTimelineKind = "run" | "blocked" | "loop" | "task" | "annotation";

/**
 * One moment, or one span, of a ticket's work on one axis (the full-tab
 * Ticket view): a run, a stop for him, a loop step's change, a task's move
 * or an annotation's triage. Said in cuddy's words from ids and states,
 * never a title, note or comment.
 */
export interface ChromeTicketTimelineItem {
  kind: ChromeTicketTimelineKind;
  at: number;
  /** Where a span ends: a run's end, a block's; null while it lasts, and for a moment. */
  endAt: number | null;
  actor: "you" | "agent" | "daemon" | null;
  runId: number | null;
  /** What it is about: a harness, a blocked kind, a step id, a task or annotation id. */
  ref: string | null;
  label: string;
}

// ── Platform Settings, Projects & Live Doctor ────────────────────
// Pure browser-safe types and helpers; zero Node/Bun imports.

export type ChromeDoctorCheckState = "passed" | "failed" | "unknown";

export interface ChromeDoctorCheck {
  name: string;
  state: ChromeDoctorCheckState;
  detail: string;
  fix?: string;
}

export interface ChromeDoctorSnapshot {
  ok: boolean;
  checkedAt: number;
  durationMs: number;
  summary: {
    passed: number;
    failed: number;
    unknown: number;
    total: number;
  };
  checks: ChromeDoctorCheck[];
}

/** A fix split as CheckResult.fix lays it out: the sentence, and the command after its last line ending in a colon. */
export function doctorFixParts(fix: string): { say: string; run: string | null } {
  const lines = fix.split(/\r?\n/);
  const at = lines.findLastIndex((l) => l.trimEnd().endsWith(":"));
  if (at === -1 || at === lines.length - 1) return { say: lines.join("\n"), run: null };
  return { say: lines.slice(0, at + 1).join(" "), run: lines.slice(at + 1).join("\n") };
}

const DOCTOR_STATE_ORDER: Readonly<Record<ChromeDoctorCheckState, number>> = {
  failed: 0,
  unknown: 1,
  passed: 2,
};

/** Sort doctor checks by concern: failed -> unknown -> passed, preserving relative order within each state. */
export function sortDoctorChecks<T extends { state: ChromeDoctorCheckState }>(checks: readonly T[]): T[] {
  return [...checks].sort((a, b) => DOCTOR_STATE_ORDER[a.state] - DOCTOR_STATE_ORDER[b.state]);
}

export interface ChromeUserConfig {
  org: string;
  base_domain: string;
  quiet_nudges: boolean;
  min_free_memory_mb: number;
  terminal_backend: ChromeSelectableBackend;
  require_pairing: boolean;
  serve_host: string;
  previews: boolean;
  preview_domain: string | null;
  preview_port: number | null;
  preview_port_invalid: boolean;
  preview_domains: string[];
}

export interface ChromeUserConfigState {
  config: ChromeUserConfig;
  defaults: Pick<ChromeUserConfig, "org" | "base_domain" | "quiet_nudges" | "min_free_memory_mb" | "terminal_backend">;
  path: string;
  editable: readonly string[];
  fileOnly: readonly string[];
  retired: string[];
}

export interface ChromeProjectServiceSummary {
  name: string;
  path: string;
  port: number | null;
  addressable: boolean;
  hostname: string | null;
  hasHealth: boolean;
  hasInstall: boolean;
  hookCount: number;
  dependsOn: string[];
}

export interface ChromeProjectConfigSummary {
  name: string;
  workspacesDir: string;
  baseBranch: string;
  maxWorkspaces: number;
  defaultTemplate: string | null;
  syncFilesCount: number;
  serviceCount: number;
  services: ChromeProjectServiceSummary[];
}

export interface ChromeProjectWorkspaceRepo {
  project: string;
  branch: string;
  repoPath: string;
  worktreeDir: string;
}

export interface ChromeProjectWorkspaceEntry {
  branch: string;
  dir: string;
  layout: "folder" | "worktree";
  ticketSlug: string | null;
  repos: ChromeProjectWorkspaceRepo[];
}

export interface ChromeSettingsProject {
  name: string;
  repo: string;
  present: boolean;
  archived: boolean;
  workspaces: number;
  yamlState: "ok" | "missing" | "invalid" | "refused" | null;
  yamlError: string | null;
  configSummary: ChromeProjectConfigSummary | null;
  workspaceRepos: ChromeProjectWorkspaceEntry[];
}

/**
 * Typed RPC methods `cuddy serve` (on behalf of `cuddy mcp` / walkthroughs)
 * can invoke on the connected Chrome extension. Later walkthrough / UI
 * driving primitives extend this union over the exact same WebSocket.
 */
export type ExtensionRpcMethod = "tabs.list" | "tab.snapshot" | "tab.highlight" | "tab.act" | "tab.diagnostics";

export type BackendActionKind =
  | "daemon"
  | "machine.add"
  | "machine.login"
  | "machine.update"
  | "machine.rename"
  | "machine.remove";

export type ClientMessage =
  | { type: "hello"; token: string; version: number; extensionId?: string }
  | { type: "ping" }
  | { type: "backend.refresh" }
  | { type: "backend.daemon"; requestId: string; action: "start" | "restart" }
  | { type: "backend.machine.add"; requestId: string; target: string; name?: string; interactive?: boolean }
  | { type: "backend.machine.login"; requestId: string; name: string }
  | { type: "backend.machine.update"; requestId: string; name: string }
  | { type: "backend.machine.rename"; requestId: string; name: string; nextName: string }
  | { type: "backend.machine.remove"; requestId: string; name: string }
  /** His choice of the backend new terminals start in, saved to config.yaml; answered with `backend.select.result`, then `backend.updated` to every client. */
  | { type: "backend.select"; requestId: string; backend: ChromeSelectableBackend }
  | {
      type: "terminal.launch";
      requestId: string;
      machine: string | null;
      mode: "shell" | "agent";
      cwd?: string;
      harness?: HarnessId;
      name?: string;
      enableHarness?: boolean;
      features?: HarnessFeaturesPatch;
      tabId?: number;
      url?: string;
      title?: string;
    }
  | { type: "tabs.sync"; tabs: ChromeTab[] }
  | { type: "session.bind"; tabId: number; sessionKey: string; url: string; title: string }
  | { type: "session.unbind"; tabId: number }
  | { type: "session.read"; requestId: string; sessionKey: string; lines?: number }
  /** A blocked session's prompt, read from its screen. */
  | { type: "session.prompt.read"; requestId: string; sessionKey: string }
  /** His answer to a blocked session's prompt: keys pressed, or text typed (after `keys`, when given). Refused when the prompt's message isn't `expectedMessage` any more. */
  | {
      type: "session.prompt.respond";
      requestId: string;
      sessionKey: string;
      action: "keys" | "text";
      keys?: string[];
      text?: string;
      expectedMessage?: string | null;
    }
  /** Send a queued thread's saved prompt now: his explicit click; `force` sends even while hc reports blocked. */
  | { type: "thread.deliver"; requestId: string; threadId: string; force?: boolean }
  /** Map a chat to a project (its terminal's address as `target`), or take it off one with `project: null`. */
  | { type: "session.setProject"; requestId: string; target: string; project: string | null }
  | { type: "orchestrator.start"; requestId: string; project: string; tabId?: number; url?: string; title?: string }
  | { type: "feedback.send"; requestId: string; batch: FeedbackBatch }
  /** Answered with `feedback.result`, like `feedback.send`. */
  | { type: "selection.send"; requestId: string; selection: SelectionSend }
  | {
      type: "threads.list";
      requestId: string;
      pageUrl?: string;
      ticketSlug?: string;
      status?: AnnotationThreadStatus | "active" | "all";
      includeResolved?: boolean;
      limit?: number;
    }
  | ({
      type: "thread.reply";
      requestId: string;
      threadId: string;
      body: string;
      sessionId?: string | null;
      /** Fresh best-effort captures of the thread's page, taken as the user replied. */
      viewportPngBase64?: string | null;
      cropPngBase64?: string | null;
    } & ReplyImage)
  | { type: "thread.link"; requestId: string; threadId: string; ticketSlug: string | null }
  | { type: "thread.split"; requestId: string; threadId: string; title?: string; project?: string }
  | { type: "thread.resolve"; requestId: string; threadId: string }
  | { type: "thread.reopen"; requestId: string; threadId: string }
  | { type: "thread.delete"; requestId: string; threadId: string }
  /** Tasks in cuddy.db, all tickets' unless `ticketSlug` says one; done ones only with `includeDone`. */
  | { type: "tasks.list"; requestId: string; ticketSlug?: string; includeDone?: boolean }
  /** A page of tickets, read only: the Sea tab's project view. */
  | ({ type: "tickets.list"; requestId: string } & ChromeTicketQuery)
  /** One ticket whole, read only: the Sea tab's ticket view. */
  | { type: "ticket.get"; requestId: string; slug: string }
  /**
   * Adopt the chat `sessionKey` names (`hc:t4`, `hc:<machine>/t4`, or its `run:<id>`) onto a new draft ticket, or
   * answer with the run and ticket it already has; `initialTask`, when given, is his task on it. Writes cuddy.db
   * only: nothing is typed into its terminal.
   */
  | { type: "session.adopt_draft"; requestId: string; sessionKey: string; title?: string; project?: string | null; initialTask?: { title: string; body?: string }; features?: HarnessFeaturesPatch }
  /** Configure per-session harness features (`tasks`, `loop`, `telemetry`) on any live run (adopted or workspace). Never types into a terminal. */
  | { type: "session.configure"; requestId: string; sessionKey: string; features: HarnessFeaturesPatch }
  /** Detach cuddy's harness tracking from a live run without killing its terminal or deleting its ticket/tasks. */
  | { type: "session.detach"; requestId: string; sessionKey: string }
  /** Explicit user-clicked CLI orientation for a tracked terminal: sent via the single audited explicit-Send seam. */
  | { type: "session.brief"; requestId: string; sessionKey: string }
  /** Put a draft on his backlog (`cuddy ticket promote`): in `project`, else the one it is in; `title` renames it. */
  | { type: "ticket.promote"; requestId: string; slug: string; project?: string; title?: string }
  /** Make the ticket's workspace in its project (`cuddy workspace create <slug> --ticket <slug>`), within the project's max_workspaces. */
  | { type: "ticket.workspace_create"; requestId: string; slug: string }
  /** Start an agent on a ticket via the human-only `agent.start` verb (creates its workspace if needed and launches its agent). */
  | { type: "ticket.start"; requestId: string; slug: string; harness?: HarnessId; machine?: string | null; tabId?: number }
  /** A task he adds or renames under a ticket. Like task.status and task.reply, it writes cuddy.db and types into no terminal. */
  | { type: "task.create"; requestId: string; ticketSlug: string; title: string; body?: string }
  | { type: "task.update"; requestId: string; taskId: string; title: string }
  | { type: "task.status"; requestId: string; taskId: string; action: ChromeTaskAction }
  | ({ type: "task.reply"; requestId: string; taskId: string; body: string } & ReplyImage)
  /**
   * His Reply & Unblock on a blocked task: the reply (and screenshot) saved on
   * it, the block cleared, and the reply sent to its session as his explicit
   * Send — to `sessionId` when given, else the task's own. Never forced
   * past a prompt the session waits on: then it is saved and unblocked, not sent.
   */
  | ({ type: "task.unblock_reply"; requestId: string; taskId: string; body: string; sessionId?: string | null } & ReplyImage)
  /** His triage of a pending annotation (ChromeAnnotationTriageAction): `taskId` for attach, `title`, `reason`, `ticketSlug`, `force` (for deliver) optional. Only `deliver` types into a terminal, as his Send now. */
  | {
      type: "annotation.triage";
      requestId: string;
      annotationId: string;
      action: ChromeAnnotationTriageAction;
      taskId?: string;
      title?: string;
      reason?: string;
      ticketSlug?: string;
      force?: boolean;
    }
  /** His change to a ticket's loop, recorded as his in cuddy.db (core/loop.ts). Like the task requests, it types into no terminal. */
  | {
      type: "loop.action";
      requestId: string;
      ticketSlug: string;
      action: ChromeLoopAction;
      stepId?: string;
      reason?: string;
      expectedRevision?: number;
      ops?: LoopAmendOp[];
    }
  /** Insights over the last `rangeDays` days (default 30), of `project` or every one (null, the default). Reads cuddy.db only. */
  | { type: "insights.get"; requestId: string; rangeDays?: InsightsRangeDays; project?: string | null }
  /** His telemetry settings changed in config.yaml: `enabled`, the whole `excludedProjects` list, or both. */
  | { type: "insights.config"; requestId: string; enabled?: boolean; excludedProjects?: string[] }
  /** Every recorded tool call deleted, on his asking. */
  | { type: "insights.clear"; requestId: string }
  /** One ticket's timeline (ChromeTicketTimelineItem), read only. */
  | { type: "insights.ticket"; requestId: string; slug: string }
  /** Platform config (~/.cuddy/config.yaml), projects, cuddy.yaml, and on-demand Doctor: never types into a terminal. */
  | { type: "settings.config.get"; requestId: string }
  | { type: "settings.config.set"; requestId: string; updates: Record<string, unknown> }
  | { type: "settings.projects.list"; requestId: string }
  | { type: "settings.project.add"; requestId: string; source: string; name?: string; dir?: string }
  | { type: "settings.project.edit"; requestId: string; project: string; name?: string; repo?: string }
  | { type: "settings.project.archive"; requestId: string; name: string; archived: boolean }
  | { type: "settings.project.yaml.get"; requestId: string; project: string }
  | { type: "settings.project.yaml.save"; requestId: string; project: string; text: string; was: string | null }
  | { type: "settings.doctor.run"; requestId: string; fresh?: boolean }
  | { type: "rpc.response"; id: string; ok: true; result: unknown }
  | { type: "rpc.response"; id: string; ok: false; error: { code: string; message: string } };

export type ServerMessage =
  | {
      type: "welcome";
      protocolVersion: number;
      serverVersion: string;
      extensionBuildId?: string | null;
      extensionVersion?: string | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      sessions: ChromeSessionSummary[];
      /** The Deck's sea, when the first read of it answered. */
      sea?: ChromeSeaSnapshot;
      projects?: ChromeProjectSummary[];
      bindings: ChromeBinding[];
      threads: AnnotationThread[];
      tickets?: ChromeTicketSummary[];
      /** Every task, done ones included. */
      tasks: ChromeTaskSummary[];
      /** The loops of the tickets with a live workspace, by ticket slug. Absent from an older hub: none. */
      loops?: Record<string, LoopSnapshot>;
      /** Every pending annotation, oldest first. Absent from an older hub: none. */
      annotations?: ChromeAnnotationSummary[];
      /** The live workspaces a tab's URL is matched to (matchWorkspaceForUrl). */
      workspaces: ChromeWorkspaceEntry[];
      /** config.yaml's preview_domains, normalized: tabs on their subdomains are workspace tabs too (isWorkspaceTabUrl). Absent from an older hub: none. */
      previewDomains?: string[];
      /** Current Tier 1 telemetry settings (`config.yaml` telemetry). Absent from an older hub. */
      telemetry?: ChromeTelemetrySettings;
    }
  | { type: "pong" }
  /** Pushed live to all connected extensions when Tier 1 telemetry settings change (`insights.config`). */
  | { type: "telemetry.updated"; telemetry: ChromeTelemetrySettings }
  /** The hub's `extension/dist` build changed (rebuilt, or removed: null), pushed live so an open extension sees its update without reconnecting. */
  | { type: "extension.build"; extensionBuildId: string | null; extensionVersion: string | null }
  | { type: "backend.updated"; terminalBackend: ChromeTerminalBackendInfo }
  | {
      type: "backend.action.result";
      requestId: string;
      action: BackendActionKind;
      ok: boolean;
      detail?: string;
      hint?: string;
      needsInteractiveAuth?: boolean;
      authSessionKey?: string | null;
      authSession?: ChromeSessionSummary | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      error?: string;
    }
  | {
      type: "terminal.launch.result";
      requestId: string;
      ok: boolean;
      session?: ChromeSessionSummary | null;
      /** Non-fatal warning when the terminal launched successfully but optional follow-up (e.g. enableHarness adopt) could not complete. */
      warning?: string;
      error?: string;
    }
  /** Answers backend.select: the backend info as it now stands. */
  | ({ type: "backend.select.result"; requestId: string } & ({ ok: true; terminalBackend: ChromeTerminalBackendInfo } | { ok: false; error: string }))
  /** Answers session.adopt_draft: the chat's ticket (a draft when it made one), its run, its resolved features, and the task it added. */
  | ({ type: "session.adopt_draft.result"; requestId: string } & ({ ok: true; ticket: ChromeTicketSummary; runId: number; task?: ChromeTaskSummary; features?: HarnessFeatures } | { ok: false; error: string }))
  /** Answers session.configure: the live run's updated resolved harness features. */
  | ({ type: "session.configure.result"; requestId: string } & ({ ok: true; runId: number; features: HarnessFeatures } | { ok: false; error: string; code?: string }))
  /** Answers session.detach: the terminal key (`hc:<addr>` or `tmux:<%id>`) bindings migrated back to, or null. */
  | ({ type: "session.detach.result"; requestId: string } & ({ ok: true; terminalKey: string | null } | { ok: false; error: string }))
  /** Answers session.brief: whether the CLI orientation went to the terminal, plus `briefText` for Copy fallback when blocked/tmux. */
  | {
      type: "session.brief.result";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      briefText?: string;
      message?: string;
    }
  /** Answers ticket.promote. */
  | ({ type: "ticket.promote.result"; requestId: string } & ({ ok: true; ticket: ChromeTicketSummary } | { ok: false; error: string }))
  /** Answers ticket.workspace_create: the workspace as a tab's URL is matched to it. */
  | ({ type: "ticket.workspace_create.result"; requestId: string } & ({ ok: true; workspace: ChromeWorkspaceEntry } | { ok: false; error: string }))
  /** Answers ticket.start: structured launch result with session/run/workspace details or a CuddyError code. */
  | {
      type: "ticket.start.result";
      requestId: string;
      ok: boolean;
      slug: string;
      session?: ChromeSessionSummary;
      runId?: number;
      workspaceDir?: string;
      createdWorkspace?: boolean;
      error?: string;
      code?: string;
    }
  | { type: "error"; code: string; message: string }
  | { type: "sessions.updated"; sessions: ChromeSessionSummary[]; projects?: ChromeProjectSummary[] }
  | { type: "bindings.updated"; bindings: ChromeBinding[] }
  | {
      type: "threads.updated";
      threads: AnnotationThread[];
      tickets?: ChromeTicketSummary[];
      tasks: ChromeTaskSummary[];
      /** As welcome's. Absent from an older hub: the loops stay as they were. */
      loops?: Record<string, LoopSnapshot>;
      /** As welcome's. Absent from an older hub: none. */
      annotations?: ChromeAnnotationSummary[];
    }
  | { type: "session.read.result"; requestId: string; ok: boolean; text?: string; complete?: boolean; error?: string }
  | { type: "session.prompt.result"; requestId: string; ok: boolean; sessionKey: string; prompt?: BlockedPromptSnapshot; error?: string }
  | { type: "session.prompt.respond.result"; requestId: string; ok: boolean; status: BlockedRespondStatus; message?: string }
  | {
      type: "thread.deliver.result";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      thread?: AnnotationThread;
      message?: string;
    }
  | { type: "session.setProject.result"; requestId: string; ok: boolean; target?: string; project?: string | null; error?: string }
  | { type: "sea.updated"; sea: ChromeSeaSnapshot; workspaces: ChromeWorkspaceEntry[]; previewDomains?: string[] }
  | {
      type: "orchestrator.start.result";
      requestId: string;
      ok: boolean;
      created?: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | {
      type: "feedback.result";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      briefPath?: string | null;
      threadIds?: string[];
      /** The pending annotations his pins on a workspace's tab were filed as, instead of threads. */
      annotationIds?: string[];
      message?: string;
    }
  | { type: "threads.list.result"; requestId: string; ok: boolean; threads?: AnnotationThread[]; error?: string }
  | {
      type: "thread.reply.result";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      thread?: AnnotationThread | null;
      briefPath?: string | null;
      message?: string;
    }
  | {
      type: "thread.mutation.result";
      requestId: string;
      ok: boolean;
      thread?: AnnotationThread | null;
      ticket?: ChromeTicketSummary | null;
      deletedId?: string;
      error?: string;
    }
  | { type: "tasks.list.result"; requestId: string; ok: boolean; tasks?: ChromeTaskSummary[]; error?: string }
  | ({ type: "tickets.list.result"; requestId: string } & (({ ok: true } & ChromeTicketList) | { ok: false; error: string }))
  /** `error` says why there is none: no such ticket, or a request that names none. */
  | ({ type: "ticket.get.result"; requestId: string } & ({ ok: true; ticket: ChromeTicketDetail } | { ok: false; error: string }))
  /** Answers task.create, task.update, task.status and task.reply. */
  | { type: "task.mutation.result"; requestId: string; ok: boolean; task?: ChromeTaskSummary; error?: string }
  /**
   * Answers task.unblock_reply: `ok` once the reply is saved and the task
   * unblocked; `delivery` says whether it reached the session too, and
   * `message` why not.
   */
  | {
      type: "task.unblock_reply.result";
      requestId: string;
      ok: boolean;
      task?: ChromeTaskSummary;
      delivery?: UnblockDelivery;
      message?: string;
      error?: string;
    }
  /**
   * Answers annotation.triage: the annotation as it now stands and, attached, its task. `deliver`'s `status`
   * says whether its prompt went (`sent`) or why it still waits (`blocked`, `gone`, `error`, with `error` saying why).
   */
  | {
      type: "annotation.triage.result";
      requestId: string;
      ok: boolean;
      status?: "sent" | "blocked" | "gone" | "error";
      annotation?: ChromeAnnotationSummary;
      task?: ChromeTaskSummary;
      error?: string;
    }
  /** Answers loop.action: the loop as it now stands, or why nothing was written. */
  | { type: "loop.action.result"; requestId: string; ok: boolean; loop?: LoopSnapshot; error?: string }
  /** Answers insights.get. */
  | ({ type: "insights.result"; requestId: string } & ({ ok: true; insights: ChromeInsightsSnapshot } | { ok: false; error: string }))
  /** Answers insights.config: the settings as saved, or why nothing was. */
  | ({ type: "insights.config.result"; requestId: string } & ({ ok: true; settings: ChromeTelemetrySettings } | { ok: false; error: string }))
  /** Answers insights.clear: how many tool calls were deleted. */
  | ({ type: "insights.clear.result"; requestId: string } & ({ ok: true; deleted: number } | { ok: false; error: string }))
  /** Answers insights.ticket. */
  | ({ type: "insights.ticket.result"; requestId: string } & ({ ok: true; slug: string; timeline: ChromeTicketTimelineItem[] } | { ok: false; error: string }))
  /** Answers settings.config.get. */
  | ({ type: "settings.config.result"; requestId: string } & ({ ok: true; state: ChromeUserConfigState } | { ok: false; error: string; code?: string }))
  /** Answers settings.config.set. */
  | ({ type: "settings.config.set.result"; requestId: string } & (
      | { ok: true; state: ChromeUserConfigState; changed: string[] }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  /** Answers settings.projects.list. */
  | ({ type: "settings.projects.list.result"; requestId: string } & (
      | { ok: true; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string }
    ))
  /** Answers settings.project.add. */
  | ({ type: "settings.project.add.result"; requestId: string } & (
      | { ok: true; project: { name: string; repo: string; cloned: boolean; hasConfig: boolean }; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  /** Answers settings.project.edit. */
  | ({ type: "settings.project.edit.result"; requestId: string } & (
      | {
          ok: true;
          edit: {
            from: string;
            name: string;
            repo: string;
            renamed: boolean;
            repointed: boolean;
            yamlUpdated: boolean;
            yamlRefused: string | null;
            terminalsRelabeled: number;
          };
          projects: ChromeSettingsProject[];
        }
      | { ok: false; error: string; code?: string; field?: string }
    ))
  /** Answers settings.project.archive. */
  | ({ type: "settings.project.archive.result"; requestId: string } & (
      | { ok: true; name: string; archived: boolean; already: boolean; projects: ChromeSettingsProject[] }
      | { ok: false; error: string; code?: string }
    ))
  /** Answers settings.project.yaml.get. */
  | ({ type: "settings.project.yaml.result"; requestId: string } & (
      | {
          ok: true;
          project: string;
          repo: string;
          exists: boolean;
          path: string;
          text: string;
          was: string | null;
          suggestedText?: string;
          parsed: ChromeProjectConfigSummary | null;
          parseError: string | null;
          refused: string | null;
        }
      | { ok: false; error: string; code?: string }
    ))
  /** Answers settings.project.yaml.save. */
  | ({ type: "settings.project.yaml.save.result"; requestId: string } & (
      | {
          ok: true;
          project: string;
          changed: boolean;
          was: string;
          text: string;
          parsed: ChromeProjectConfigSummary | null;
          projects: ChromeSettingsProject[];
        }
      | { ok: false; error: string; code?: string; currentText?: string; currentWas?: string }
    ))
  /** Answers settings.doctor.run. */
  | ({ type: "settings.doctor.result"; requestId: string } & (
      | { ok: true; doctor: ChromeDoctorSnapshot }
      | { ok: false; error: string; code?: string }
    ))
  | { type: "rpc.request"; id: string; method: ExtensionRpcMethod; params: Record<string, unknown> };
