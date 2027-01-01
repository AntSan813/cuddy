/**
 * Pure formatting, grouping, search-filtering, and terminal-zoom helpers for
 * the Chrome Side Panel. Kept DOM-free so unit tests verify every rule directly.
 */
import {
  isLocalOrLanHost,
  isWorkspaceTabUrl,
  matchWorkspaceForUrl,
  type BlockedPromptOption,
  type BlockedRespondStatus,
  type ChromeBinding,
  type ChromeProjectSummary,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeTerminalBackendInfo,
  type ChromeWorkspaceEntry,
  type SessionStateWord,
} from "../../src/core/chrome-protocol";
import type { ConnectionStatus } from "./messages";

export const TERM_FONT_MIN = 8;
export const TERM_FONT_MAX = 20;
export const TERM_FONT_DEFAULT = 12;
export const ORCHESTRATOR_GROUP_NAME = "Orchestrators";
export const TICKET_GROUP_NAME = "Ticket Workspaces";
export const CHATS_GROUP_NAME = "Chats";
export const SHELLS_GROUP_NAME = "Shells";
export const REMOTE_GROUP_PREFIX = "Machine · ";

export function isOrchestratorSession(s: Pick<ChromeSessionSummary, "role"> | null | undefined): boolean {
  return s?.role === "orchestrator";
}

export function isHostAuthSession(s: Pick<ChromeSessionSummary, "role"> | null | undefined): boolean {
  return s?.role === "host-auth";
}

export function isPlainShellSession(s: Pick<ChromeSessionSummary, "kind" | "harness"> | null | undefined): boolean {
  return s?.kind === "shell" || s?.harness === "shell";
}

export function isRemoteSession(
  s: Pick<ChromeSessionSummary, "isHome" | "terminalAddress" | "hcAddress"> | null | undefined,
): boolean {
  if (!s) return false;
  if (typeof s.isHome === "boolean") return !s.isHome;
  const addr = sessionAddress(s);
  return Boolean(addr && addr.includes("/"));
}

export function sessionBadgeKind(
  s: Pick<ChromeSessionSummary, "role" | "kind" | "harness"> | null | undefined,
): "orch" | "auth" | "shell" | null {
  if (!s) return null;
  if (isOrchestratorSession(s)) return "orch";
  if (isHostAuthSession(s)) return "auth";
  if (isPlainShellSession(s)) return "shell";
  return null;
}

// ── Blocked Prompt Banner ───────────────────────────────────────────────────

/** Which prompt a session waits on (its key and hc's message), or null when it isn't blocked: a new one is read again. */
export function blockedPromptSig(s: Pick<ChromeSessionSummary, "key" | "status" | "message"> | null | undefined): string | null {
  return s?.status === "blocked" ? `${s.key}\n${s.message ?? ""}` : null;
}

/**
 * Whether the Blocked Prompt Banner should show on `tab`: never on Terminal
 * (the live terminal right below already shows the prompt) and never on
 * Settings; only on Tasks or Ticket when the active session is blocked.
 */
export function shouldShowBlockedBanner(
  tab: string,
  s: Pick<ChromeSessionSummary, "key" | "status" | "message"> | null | undefined,
): boolean {
  return tab !== "terminal" && tab !== "settings" && blockedPromptSig(s) !== null;
}

/** The banner's button classes for one of a prompt's answers. */
export function promptOptionClass(tone: BlockedPromptOption["tone"]): string {
  if (tone === "primary") return "btn sm blocked-option";
  if (tone === "danger") return "btn sm danger-ghost blocked-option";
  return "btn ghost sm blocked-option";
}

/** What the panel says once his answer to a prompt comes back; null: the background worker went away first. */
export function promptRespondNotice(
  res: { ok: boolean; status: BlockedRespondStatus; message?: string } | null,
): { tone: "info" | "warn" | "error"; text: string } {
  if (!res) return { tone: "error", text: "Lost the extension's background worker — try again." };
  if (res.ok) return { tone: "info", text: "Answered the prompt." };
  switch (res.status) {
    case "stale":
      return { tone: "warn", text: "The prompt changed before your answer landed — check the new one and answer again." };
    case "not_blocked":
      return { tone: "info", text: res.message ?? "Session is no longer waiting on a prompt." };
    default:
      return { tone: "error", text: res.message ?? `Couldn't answer the prompt (${res.status}).` };
  }
}

export function findProjectOrchestrator(
  sessions: readonly ChromeSessionSummary[],
  project: string | null | undefined,
): ChromeSessionSummary | null {
  const clean = project?.trim();
  if (!clean) return null;
  return sessions.find((s) => isOrchestratorSession(s) && s.project === clean) ?? null;
}

/** Pick the most likely registered project for a browser tab, falling back to the first project. */
export function guessProjectForTab(
  tab: Pick<ChromeTab, "url" | "title"> | null | undefined,
  projects: readonly ChromeProjectSummary[],
): string | null {
  if (projects.length === 0) return null;
  if (tab) {
    const titleLower = (tab.title ?? "").toLowerCase();
    let hostLower = "";
    try {
      hostLower = new URL(tab.url).hostname.toLowerCase();
    } catch {
      hostLower = "";
    }
    const matchesToken = (haystack: string, name: string): boolean => {
      if (!haystack) return false;
      const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(haystack);
    };
    const byHost = projects.find((p) => matchesToken(hostLower, p.name));
    if (byHost) return byHost.name;
    const byTitle = projects.find((p) => matchesToken(titleLower, p.name));
    if (byTitle) return byTitle.name;
  }
  return projects[0].name;
}

export function clampTermFontSize(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return TERM_FONT_DEFAULT;
  return Math.max(TERM_FONT_MIN, Math.min(TERM_FONT_MAX, Math.round(n)));
}

export function shortFolder(folder: string): string {
  const cleaned = folder.replace(/^\/home\/[^/]+/, "~");
  const parts = cleaned.split("/").filter(Boolean);
  if (cleaned.startsWith("~") && parts.length <= 3) return cleaned;
  return parts.length <= 2 ? cleaned : `…/${parts.slice(-2).join("/")}`;
}

export type SessionGroupKind = "orchestrators" | "tickets" | "chats" | "shells" | "remote";

export interface SessionGroupOptions {
  /** True when a session's ticket is an internal backing draft (keeps it under `Chats` until promoted or workspace-managed). */
  isBackingDraft?: (s: ChromeSessionSummary) => boolean;
}

/**
 * The Session Picker group a session sits in, from facts about it alone: a
 * remote machine's sessions under that machine; at home, orchestrators, then
 * agents on a visible ticket (one group per project), other agents including
 * adopted backing drafts (Chats), and plain shells with host logins. Where
 * Herdr filed it plays no part.
 */
export function sessionGroupOf(
  s: ChromeSessionSummary,
  opts?: SessionGroupOptions,
): { kind: SessionGroupKind; label: string } {
  if (isRemoteSession(s)) return { kind: "remote", label: `${REMOTE_GROUP_PREFIX}${s.machine?.trim() || "remote"}` };
  if (isOrchestratorSession(s)) return { kind: "orchestrators", label: ORCHESTRATOR_GROUP_NAME };
  if (isPlainShellSession(s) || isHostAuthSession(s)) return { kind: "shells", label: SHELLS_GROUP_NAME };
  const backingDraft = opts?.isBackingDraft?.(s) === true;
  if (s.ticketSlug && !backingDraft) {
    const project = s.project?.trim();
    return { kind: "tickets", label: project ? `${TICKET_GROUP_NAME} · ${project}` : TICKET_GROUP_NAME };
  }
  return { kind: "chats", label: CHATS_GROUP_NAME };
}

const URGENCY: Readonly<Record<SessionStateWord, number>> = { blocked: 0, error: 1, working: 2, idle: 3, done: 3, unknown: 4 };

/** How soon a session wants him, lowest first: blocked, errored, working, resting (idle or done), then unknown. */
export function sessionUrgency(s: Pick<ChromeSessionSummary, "status">): number {
  return URGENCY[s.status] ?? URGENCY.unknown;
}

export function sessionTitle(s: ChromeSessionSummary): string {
  const explicit = s.name?.trim();
  if (explicit) return explicit;
  const ticketTitle = s.ticketTitle?.trim();
  if (ticketTitle) return ticketTitle;
  return shortFolder(s.folder);
}

export function sessionAddress(s: Pick<ChromeSessionSummary, "terminalAddress" | "hcAddress">): string | null {
  return s.terminalAddress ?? s.hcAddress ?? null;
}

/** Machine label displayed on every session row in the Session Picker (e.g. `dev-server`, `workstation`). */
export function sessionMachineLabel(s: Pick<ChromeSessionSummary, "machine">): string {
  return s.machine?.trim() || "home";
}

export function sessionSubtitle(s: ChromeSessionSummary): string {
  const parts: string[] = [s.harness];
  const addr = sessionAddress(s);
  if (addr) parts.push(addr);
  if (s.folder) parts.push(shortFolder(s.folder));
  return parts.join(" · ");
}

/** The session picker button's tooltip: its name, ticket (slug and title, omitted for hidden backing drafts), where it runs, harness, terminal address and folder; the button itself shows the name alone. */
export function sessionTriggerTitle(s: ChromeSessionSummary, opts?: { hideTicket?: boolean }): string {
  const ticket = !opts?.hideTicket && s.ticketSlug ? ` · ${s.ticketSlug}${s.ticketTitle ? `: ${s.ticketTitle}` : ""}` : "";
  return `${sessionTitle(s)}${ticket}${s.where ? ` (${s.where})` : ""} · ${sessionSubtitle(s)}`;
}

export function shortSessionLabel(s: ChromeSessionSummary): string {
  const title = sessionTitle(s);
  const addr = sessionAddress(s);
  return addr ? `${title} [${addr}]` : title;
}

export function sessionSearchHaystack(s: ChromeSessionSummary, opts?: SessionGroupOptions): string {
  const backingDraft = opts?.isBackingDraft?.(s) === true;
  return [
    s.name ?? "",
    s.where ?? "",
    s.role ?? "",
    isOrchestratorSession(s) ? "orch orchestrator" : "",
    isPlainShellSession(s) ? "shell terminal" : "",
    isHostAuthSession(s) ? "auth login ssh host" : "",
    isRemoteSession(s) ? `remote machine ${s.machine}` : "",
    sessionGroupOf(s, opts).label,
    backingDraft ? "" : (s.project ?? ""),
    backingDraft ? "" : (s.ticketSlug ?? ""),
    backingDraft ? "" : (s.ticketTitle ?? ""),
    s.lineageLabel ?? "",
    s.orchestratorGone ? "orchestrator gone" : "",
    s.harness,
    sessionAddress(s) ?? "",
    s.folder,
    s.machine,
    s.status,
  ]
    .join(" ")
    .toLowerCase();
}

export interface SessionGroup {
  kind: SessionGroupKind;
  label: string;
  items: ChromeSessionSummary[];
}

const GROUP_RANK: Readonly<Record<SessionGroupKind, number>> = {
  orchestrators: 0,
  tickets: 1,
  chats: 2,
  shells: 3,
  remote: 4,
};

/**
 * The Session Picker's groups (sessionGroupOf) of the sessions matching every
 * word of `rawQuery`, in GROUP_RANK order, ticket projects and machines A–Z.
 * In each, sessions he can attach come first, the most urgent of them first.
 */
export function groupAndFilterSessions(
  sessions: readonly ChromeSessionSummary[],
  rawQuery: string,
  opts?: SessionGroupOptions,
): SessionGroup[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const filtered = tokens.length === 0
    ? [...sessions]
    : sessions.filter((s) => {
        const hay = sessionSearchHaystack(s, opts);
        return tokens.every((tok) => hay.includes(tok));
      });

  filtered.sort(
    (a, b) =>
      Number(b.controllable) - Number(a.controllable) ||
      sessionUrgency(a) - sessionUrgency(b) ||
      Number(isPlainShellSession(a)) - Number(isPlainShellSession(b)) ||
      sessionTitle(a).localeCompare(sessionTitle(b), undefined, { sensitivity: "base" }) ||
      a.key.localeCompare(b.key),
  );

  const groups = new Map<string, SessionGroup>();
  for (const s of filtered) {
    const { kind, label } = sessionGroupOf(s, opts);
    const existing = groups.get(label);
    if (existing) existing.items.push(s);
    else groups.set(label, { kind, label, items: [s] });
  }

  return Array.from(groups.values()).sort(
    (a, b) =>
      GROUP_RANK[a.kind] - GROUP_RANK[b.kind] ||
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
  );
}

// ── The panel's body tab, kept across reloads ───────────────────────────────

/** The panel's tabs under its header; Settings replaces them and is never saved. */
export type BodyTab = "terminal" | "threads" | "ticket";

/** A body tab as saved in chrome.storage.local, or Terminal for anything else. */
export function normalizeBodyTab(raw: unknown): BodyTab {
  return raw === "threads" || raw === "ticket" ? raw : "terminal";
}

/**
 * The body tab a reopened panel shows: the one he last picked (`saved`),
 * except Terminal while Settings must open (no token, or a refused one) and
 * Ticket when this tab is on no ticket. Null while the hub has yet to say
 * whether it is (connecting): the panel asks again on its next state.
 */
export function restoreWorkspaceTab(
  saved: unknown,
  ctx: { connection: ConnectionStatus; hasTicket: boolean; hasTasks?: boolean },
): BodyTab | null {
  if (ctx.connection === "no_token" || ctx.connection === "auth_error") return "terminal";
  const tab = normalizeBodyTab(saved);
  if (tab === "ticket") {
    if (ctx.hasTicket) return tab;
    return ctx.connection === "connecting" ? null : "terminal";
  }
  if (tab === "threads") {
    if (ctx.hasTasks ?? true) return tab;
    return ctx.connection === "connecting" ? null : "terminal";
  }
  return tab;
}

export const DEFAULT_EXT_DIR_POSIX = "~/cuddy-extension";
export const DEFAULT_EXT_DIR_WINDOWS = "C:\\cuddy-extension";

/** Whether this browser runs on Windows, which picks the update commands' shell and their default folder. */
export function clientOnWindows(nav: { platform?: string; userAgent?: string } | undefined = globalThis.navigator): boolean {
  return /win/i.test(nav?.platform || nav?.userAgent || "");
}

export interface ExtensionUpdateCommands {
  zipUrl: string;
  macLinux: string;
  windows: string;
}

export interface ExtensionUpdateCommandOptions {
  macLinuxDir?: string;
  windowsDir?: string;
}

function cleanDir(raw: string | undefined, fallback: string, isWindows: boolean): string {
  const trimmed = (raw ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return fallback;
  // Never allow a root path (`/` or `C:` or `~`) to reach `rm -rf` / `Remove-Item`.
  if (trimmed === "~" || trimmed === "/" || /^[a-zA-Z]:$/.test(trimmed)) return fallback;
  if (isWindows && !trimmed.includes("\\") && trimmed.includes("/")) {
    return trimmed.replace(/\//g, "\\");
  }
  return trimmed;
}

/** `target` and `glob` as words of a command; `value`, the folder as a variable's value (no `~`, which not every shell expands there). */
function formatPosixDir(dir: string): { target: string; glob: string; value: string } {
  if (dir === DEFAULT_EXT_DIR_POSIX) {
    return { target: "~/cuddy-extension", glob: "~/cuddy-extension/*", value: '"$HOME"/cuddy-extension' };
  }
  if (dir.startsWith("~/")) {
    const rest = dir.slice(2).replace(/'/g, "'\\''");
    return { target: `"$HOME"/'${rest}'`, glob: `"$HOME"/'${rest}'/*`, value: `"$HOME"/'${rest}'` };
  }
  const escaped = dir.replace(/'/g, "'\\''");
  return { target: `'${escaped}'`, glob: `'${escaped}'/*`, value: `'${escaped}'` };
}

function formatPowerShellDir(dir: string): { target: string; glob: string } {
  // Expand only when the user explicitly wrote a PowerShell variable (`$HOME`, `$env:...`).
  if (dir.startsWith("$")) {
    const escaped = dir.replace(/"/g, '`"');
    return { target: `"${escaped}"`, glob: `"${escaped}\\*"` };
  }
  const escaped = dir.replace(/'/g, "''");
  return { target: `'${escaped}'`, glob: `'${escaped}\\*'` };
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** The hub's web root, `http://<host>:<port>`, an IPv6 host bracketed. */
function hubOrigin(host: string, port: number): string {
  return `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

/**
 * Shared POSIX folder guard + staged install that replaces the unpacked
 * extension and publishes `build-info.json` LAST via atomic rename, so
 * Chrome's on-disk auto-reload never sees a half-extracted folder. Refuses any
 * git checkout or non-empty folder that isn't an existing cuddy extension.
 */
const POSIX_FOLDER_GUARD =
  `[ -e "$t/.git" ] && { echo "Not a cuddy extension folder, left alone: $t" >&2; exit 1; }; ` +
  `[ -z "$(ls -A "$t")" ] || { [ -f "$t/manifest.json" ] && [ -f "$t/background.js" ] && grep -Eq '"name"[[:space:]]*:[[:space:]]*"cuddy"' "$t/manifest.json"; } || { echo "Not a cuddy extension folder, left alone: $t" >&2; exit 1; }`;

/** Shared PowerShell folder guard using `-LiteralPath` everywhere so bracket paths (`[dev]`) never expand as wildcards. */
const PS_FOLDER_GUARD =
  `if ((Get-ChildItem -LiteralPath $t -Force | Measure-Object).Count) { ` +
  `$m=Join-Path $t 'manifest.json'; ` +
  `if ((Test-Path -LiteralPath (Join-Path $t '.git')) -or -not (Test-Path -LiteralPath $m) -or -not (Test-Path -LiteralPath (Join-Path $t 'background.js')) -or ((Get-Content -Raw -LiteralPath $m | ConvertFrom-Json).name -ne 'cuddy')) { ` +
  `Write-Warning "Not a cuddy extension folder, left alone: $t"; return } }`;

/** Shared POSIX stage-and-swap body (publishes `build-info.json` last via atomic rename). */
function posixStageAndSwap(sedBuildId: string): string {
  return [
    `s=$(mktemp -d)`,
    `curl -fsSL --max-time 300 "$z" -o "$s/x.zip"`,
    `unzip -oq "$s/x.zip" -d "$s/x"`,
    `n=$(${sedBuildId} "$s/x/build-info.json")`,
    `[ -n "$n" ]`,
    `mv "$s/x/build-info.json" "$s/bi"`,
    `find "$t" -mindepth 1 -maxdepth 1 -not -name build-info.json -exec rm -rf {} +`,
    `cp -R "$s/x/." "$t/"`,
    `cp "$s/bi" "$t/.build-info.json.part"`,
    `mv -f "$t/.build-info.json.part" "$t/build-info.json"`,
  ].join(" && ");
}

/** One-line in-place update commands for macOS/Linux and Windows PowerShell (preserves Host, token, and extension ID). */
export function extensionUpdateCommands(
  host: string,
  port: number,
  opts: ExtensionUpdateCommandOptions = {},
): ExtensionUpdateCommands {
  const zipUrl = `${hubOrigin(host, port)}/chrome/extension.zip`;
  const dir = formatPosixDir(cleanDir(opts.macLinuxDir, DEFAULT_EXT_DIR_POSIX, false)).value;
  const winDir = formatPowerShellDir(cleanDir(opts.windowsDir, DEFAULT_EXT_DIR_WINDOWS, true)).target;
  const macLinux = [
    `(z=${posixSingleQuote(zipUrl)}; t=${dir}`,
    `mkdir -p "$t" || exit 1`,
    POSIX_FOLDER_GUARD,
    `s=''; { ${posixStageAndSwap(SED_BUILD_ID)}; }; rc=$?; [ -z "$s" ] || rm -rf "$s"; exit $rc)`,
  ].join("; ");
  const windows = [
    `& { $ErrorActionPreference='Stop'; $z=${psSingleQuote(zipUrl)}; $t=${winDir}`,
    `New-Item -ItemType Directory -Force -Path $t | Out-Null`,
    PS_FOLDER_GUARD,
    `$s=Join-Path ([IO.Path]::GetTempPath()) ('cuddy-ext-' + [guid]::NewGuid())`,
    `try { New-Item -ItemType Directory -Force -Path $s | Out-Null; Invoke-WebRequest -Uri $z -OutFile "$s.zip" -UseBasicParsing; Expand-Archive -LiteralPath "$s.zip" -DestinationPath $s -Force; $n=(Get-Content -Raw -LiteralPath (Join-Path $s 'build-info.json') | ConvertFrom-Json).buildId; if (-not $n) { throw 'the archive has no build-info.json' }; Get-ChildItem -LiteralPath $t -Force | Where-Object Name -ne 'build-info.json' | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }; Get-ChildItem -LiteralPath $s -Force | Where-Object Name -ne 'build-info.json' | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $t -Recurse -Force }; Copy-Item -Force -LiteralPath (Join-Path $s 'build-info.json') -Destination (Join-Path $t '.build-info.json.part'); Move-Item -Force -LiteralPath (Join-Path $t '.build-info.json.part') -Destination (Join-Path $t 'build-info.json') } finally { Remove-Item -LiteralPath $s -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath "$s.zip" -Force -ErrorAction SilentlyContinue } }`,
  ].join("; ");
  return { zipUrl, macLinux, windows };
}

export interface ExtensionWatchCommands {
  /** What the commands poll every 2 s: the hub's build id, with nothing zipped. */
  buildUrl: string;
  zipUrl: string;
  macLinux: string;
  windows: string;
}

/** `sed` taking `buildId` out of the hub's one-line JSON or a folder's pretty-printed `build-info.json`: no `jq` needed. */
const SED_BUILD_ID = `sed -n 's/.*"buildId": *"\\([^"]*\\)".*/\\1/p'`;

/**
 * Commands that keep an extension folder on the hub's latest build: each
 * polls `/chrome/extension-build` every 2 s and, when the build changes,
 * unpacks `extension.zip` into a scratch folder, replaces the folder's files,
 * and puts `build-info.json` in last (renamed into place). The extension
 * reloads itself the moment that file names a new build (auto-reload.ts), so
 * it must never see one over half a copy. A folder that is neither empty nor
 * an existing cuddy extension is refused, never emptied. Ctrl-C stops either.
 *
 * `macLinux` runs in sh, bash and zsh (macOS's default) with only curl,
 * unzip, sed, grep, find and cp. It has no `!`, which an interactive shell would
 * take for history, and runs in a subshell, so neither its variables nor its
 * `exit` reach his shell. `windows` is PowerShell, using `-LiteralPath` everywhere
 * so bracketed folder names never expand as wildcards.
 */
export function extensionWatchCommands(host: string, port: number, opts: ExtensionUpdateCommandOptions = {}): ExtensionWatchCommands {
  const origin = hubOrigin(host, port);
  const buildUrl = `${origin}/chrome/extension-build`;
  const zipUrl = `${origin}/chrome/extension.zip`;
  const dir = formatPosixDir(cleanDir(opts.macLinuxDir, DEFAULT_EXT_DIR_POSIX, false)).value;
  const winDir = formatPowerShellDir(cleanDir(opts.windowsDir, DEFAULT_EXT_DIR_WINDOWS, true)).target;
  const at = "[$(date +%H:%M:%S)]";
  const short = (name: string) => `$(printf %s "$${name}" | cut -c1-7)`;
  const update = [
    posixStageAndSwap(SED_BUILD_ID),
    `last=$n`,
    `echo "${at} Updated cuddy extension -> ${short("n")}"`,
  ].join(" && ");
  const macLinux = [
    `(u=${posixSingleQuote(buildUrl)}; z=${posixSingleQuote(zipUrl)}; t=${dir}`,
    `mkdir -p "$t" || exit 1`,
    POSIX_FOLDER_GUARD,
    `last=$(${SED_BUILD_ID} "$t/build-info.json" 2>/dev/null)`,
    `echo "Watching $u -> $t (Ctrl-C to stop)"`,
    `while :; do b=$(curl -fsS --max-time 10 "$u" 2>/dev/null | ${SED_BUILD_ID})`,
    `if [ -n "$b" ]; then [ "$b" = "$last" ] || { s=''; ${update} || echo "${at} Update to ${short("b")} failed; retrying" >&2; [ -z "$s" ] || rm -rf "$s"; }; fi`,
    `sleep 2; done)`,
  ].join("; ");
  const windows = [
    `& { $ErrorActionPreference='Stop'; $u=${psSingleQuote(buildUrl)}; $z=${psSingleQuote(zipUrl)}; $t=${winDir}`,
    `New-Item -ItemType Directory -Force -Path $t | Out-Null`,
    PS_FOLDER_GUARD,
    `$last=$null; try { $last=(Get-Content -Raw -LiteralPath (Join-Path $t 'build-info.json') | ConvertFrom-Json).buildId } catch {}`,
    `Write-Host "Watching $u -> $t (Ctrl-C to stop)"`,
    `while ($true) { $b=$null; try { $b=(Invoke-RestMethod -Uri $u -TimeoutSec 10).buildId } catch {}`,
    `if ($b -and $b -ne $last) { $s=Join-Path ([IO.Path]::GetTempPath()) ('cuddy-ext-' + [guid]::NewGuid()); try { New-Item -ItemType Directory -Force -Path $s | Out-Null; Invoke-WebRequest -Uri $z -OutFile "$s.zip" -UseBasicParsing; Expand-Archive -LiteralPath "$s.zip" -DestinationPath $s -Force; $n=(Get-Content -Raw -LiteralPath (Join-Path $s 'build-info.json') | ConvertFrom-Json).buildId; if (-not $n) { throw 'the archive has no build-info.json' }; Get-ChildItem -LiteralPath $t -Force | Where-Object Name -ne 'build-info.json' | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }; Get-ChildItem -LiteralPath $s -Force | Where-Object Name -ne 'build-info.json' | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $t -Recurse -Force }; Copy-Item -Force -LiteralPath (Join-Path $s 'build-info.json') -Destination (Join-Path $t '.build-info.json.part'); Move-Item -Force -LiteralPath (Join-Path $t '.build-info.json.part') -Destination (Join-Path $t 'build-info.json'); $last=$n; Write-Host "[$(Get-Date -Format HH:mm:ss)] Updated cuddy extension -> $($n.Substring(0, [Math]::Min(7, $n.Length)))" } catch { Write-Warning "cuddy extension update failed, retrying: $_" } finally { Remove-Item -LiteralPath $s -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath "$s.zip" -Force -ErrorAction SilentlyContinue } }`,
    `Start-Sleep -Seconds 2 } }`,
  ].join("; ");
  return { buildUrl, zipUrl, macLinux, windows };
}

function withV(version: string): string {
  const clean = version.trim();
  if (!clean || clean === "dev") return "dev";
  return clean.startsWith("v") ? clean : `v${clean}`;
}

/** Human-readable installed version + short build hash for Settings. */
export function formatInstalledVersion(version: string, buildId: string): string {
  const ver = withV(version);
  const shortBuild = buildId.trim().slice(0, 7);
  if (!shortBuild || shortBuild === "dev") return ver;
  return `${ver} · build ${shortBuild}`;
}

/** Compact before -> after range for the Update drawer header. */
export function formatUpdateRange(
  clientVersion: string,
  clientBuildId: string,
  serverVersion: string | null,
  serverBuildId: string | null,
): string {
  const fromBuild = clientBuildId.trim().slice(0, 7);
  const toBuild = serverBuildId?.trim().slice(0, 7) ?? "";
  if (serverVersion && serverVersion.trim() && serverVersion.trim() !== clientVersion.trim()) {
    return toBuild ? `${withV(clientVersion)} → ${withV(serverVersion)} (${toBuild})` : `${withV(clientVersion)} → ${withV(serverVersion)}`;
  }
  if (toBuild) {
    return `${withV(clientVersion)} (${fromBuild || "dev"} → ${toBuild})`;
  }
  return "";
}

/**
 * Which live session a tab shows and annotates to. Only a workspace tab (a
 * local, LAN or preview host: isWorkspaceTabUrl) keeps a session of its own:
 * the one he picked on it (`tabSessions`, then his hub binding), else the
 * live agent of the workspace it is on, else the one he picked for its site.
 * Every other tab, and a workspace tab with none of those, keeps
 * `currentSessionKey`, the session he picked last, so moving between tabs
 * never empties the picker or asks him to pick again. Callers that map tabs
 * to the sessions they belong to (tab groups, alert focus) pass null for it.
 */
export function resolveTabSessionKey(opts: {
  tab: Pick<ChromeTab, "tabId" | "url"> | null;
  tabSessions?: Readonly<Record<number, string>>;
  bindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  /** The live workspaces: a tab on one's app belongs to its agent, with nothing picked by hand. */
  workspaces?: readonly ChromeWorkspaceEntry[];
  /** The hub's preview domains: a tab on one's subdomain matches a workspace by its host prefixes. */
  previewDomains?: readonly string[];
  /** The hosts that reach the hub's machine (WorkspaceMatchOptions.localHosts): only there is a port a workspace's. */
  localHosts?: readonly string[];
  preferredSessions: Readonly<Record<string, string>>;
  sessions: readonly Pick<ChromeSessionSummary, "key">[];
  currentSessionKey: string | null;
}): string | null {
  const isLive = (key: string | null | undefined): string | null =>
    key && opts.sessions.some((s) => s.key === key) ? key : null;
  const picked = isLive(opts.currentSessionKey);
  const { tab } = opts;
  if (!tab || !isWorkspaceTabUrl(tab.url, opts.previewDomains)) return picked;
  return (
    isLive(opts.tabSessions?.[tab.tabId]) ??
    isLive(opts.bindings.find((b) => b.tabId === tab.tabId && b.boundBy === "user")?.sessionKey) ??
    isLive(matchWorkspaceForUrl(tab.url, opts.workspaces ?? [], { previewDomains: opts.previewDomains, localHosts: opts.localHosts })?.sessionId) ??
    isLive(opts.preferredSessions[new URL(tab.url).origin]) ??
    picked
  );
}

/**
 * Where an annotation on a tab is filed, for the composer's pill: a task of the ticket of the workspace the tab is on
 * (one on no ticket says its branch), or, on any other tab, the orchestrator's.
 */
export function tabRouteLabel(workspace: Pick<ChromeWorkspaceEntry, "ticketSlug" | "branch"> | null): string {
  if (!workspace) return "Main tab · Orchestrator";
  return workspace.ticketSlug ? `Workspace · ${workspace.ticketSlug} · adds Task` : `Workspace · ${workspace.branch}`;
}

/** Concise `host` (with port) for empty-state copy, e.g. `127.0.0.1:8169` or `github.com`, or `"this tab"` for chrome:// / blank pages. */
export function formatTabHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "this tab";
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "this tab";
    return u.host || "this tab";
  } catch {
    return rawUrl;
  }
}

/** A host as it goes in a URL: an IPv6 address in brackets. */
export const hostForUrl = (host: string): string => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/** The hub's origin for its saved host and port, e.g. `http://192.168.0.10:8558`. */
export const hubOriginOf = (hub: { host: string; port: number }): string => new URL(`http://${hostForUrl(hub.host)}:${hub.port}`).origin;

/** The connection to cuddy serve, in a word (Settings' badge, the full tab's pill). */
export const CONNECTION_WORD: Readonly<Record<ConnectionStatus, string>> = {
  connected: "Connected",
  connecting: "Connecting…",
  no_token: "No token",
  auth_error: "Auth error",
  disconnected: "Offline",
};

/** What a terminal backend says it can do, in Settings' words, in Settings' order. */
export const CAPABILITY_LABELS: readonly [keyof ChromeTerminalBackendInfo["capabilities"], string][] = [
  ["attach", "Live attach"],
  ["status", "Status"],
  ["events", "Events"],
  ["machines", "Machines"],
  ["manageHosts", "Manage hosts"],
  ["daemonControl", "Daemon control"],
];

/** A machine's state as words: `needs_login` → `needs login`. */
export const formatMachineStateLabel = (st: string): string => st.replace(/_/g, " ");

/** The connection's hover text: the hub it is connected to, else why not. */
export function connectionTitle(s: { connection: ConnectionStatus; connectionError: string | null; settings: { host: string; port: number } }): string {
  const hub = `${s.settings.host}:${s.settings.port}`;
  return s.connection === "connected" ? `Connected to ${hub}` : (s.connectionError ?? `Disconnected (${hub})`);
}

// ── Saved Hub profiles (stored locally in chrome.storage.local) ─────────────

export interface SavedHubProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  token: string;
  updatedAt: number;
}

function cleanHubHost(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed || !isLocalOrLanHost(trimmed)) return null;
  return trimmed;
}

function cleanHubPort(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Sanitize and deduplicate stored hub profiles read from chrome.storage.local. */
export function normalizeSavedHubs(raw: unknown): SavedHubProfile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedHubProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<SavedHubProfile>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : null;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : null;
    const host = cleanHubHost(rec.host);
    const port = cleanHubPort(rec.port);
    const token = typeof rec.token === "string" ? rec.token.trim() : "";
    if (!id || !name || !host || port === null || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      host,
      port,
      token,
      updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    });
  }
  return out;
}

/** Create or update a saved hub profile (matching by id, host+port, or case-insensitive name). */
export function upsertSavedHub(
  hubs: readonly SavedHubProfile[],
  input: { id?: string; name: string; host: string; port: number; token: string },
  now = Date.now(),
): SavedHubProfile[] {
  const host = cleanHubHost(input.host);
  const port = cleanHubPort(input.port);
  const name = input.name.trim() || (host ? `${host}:${port ?? 8558}` : "");
  if (!host || port === null || !name) return [...hubs];

  const token = input.token.trim();
  const nameLower = name.toLowerCase();
  const hostLower = host.toLowerCase();
  const existing = hubs.find(
    (h) =>
      (input.id && h.id === input.id) ||
      (h.host.toLowerCase() === hostLower && h.port === port) ||
      h.name.toLowerCase() === nameLower,
  );
  const id = existing?.id ?? input.id?.trim() ?? `hub-${hostLower.replace(/[^a-z0-9]+/g, "-")}-${port}-${now.toString(36)}`;
  const nextProfile: SavedHubProfile = { id, name, host, port, token, updatedAt: now };
  const rest = hubs.filter((h) => h.id !== id);
  return [nextProfile, ...rest];
}

export function removeSavedHub(hubs: readonly SavedHubProfile[], id: string): SavedHubProfile[] {
  return hubs.filter((h) => h.id !== id);
}

/** Find the saved hub profile matching the active connection settings (preferring exact token match). */
export function findMatchingSavedHub(
  hubs: readonly SavedHubProfile[],
  active: { host: string; port: number; token?: string },
): SavedHubProfile | null {
  const hostLower = active.host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const matches = hubs.filter((h) => h.host.toLowerCase() === hostLower && h.port === active.port);
  if (matches.length === 0) return null;
  if (active.token !== undefined) {
    const trimmed = active.token.trim();
    const exact = matches.find((h) => h.token === trimmed);
    if (exact) return exact;
  }
  return matches[0];
}
