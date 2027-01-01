/**
 * The agent sessions cuddy shows, worked out from Facts (pure). A session is
 * either a live run, matched to its terminal by label and then by id, or a live terminal hc names a harness for that no run
 * claims: one he started by hand, which cuddy keeps no history of.
 *
 * A run's label value is its launch_id (`cuddy.run=<launch_id>`); an
 * adopted run has none and is found at its ref (runRef: the bare terminal
 * id with the machine beside it).
 */
import { harnessOf, HARNESS } from "./agents/harness";
import { isOrchestratorTerminal, matchRun, parseTerminalAddress, projectLabelOf, RUN_LABEL, type Machine, type TerminalFacts } from "./agents/terminal";
import { basename } from "path";
import type { Facts, ListedTerminal, ProjectFact, Reach, TicketFact, WorkspaceFact } from "./facts";
import type { HarnessId } from "./harness-id";
import { isStarting, runRef, type Run, type TerminalBackend } from "./ledger/runs";
import { ancestors } from "./paths";
import type { ChatRecord } from "./transcripts/reader";
import { CuddyError } from "../ui";

export interface Session {
  /** "run:12" for a run; "<backend>:<address>" ("hc:t5" or "tmux:%12") for a session no run claims. */
  key: string;
  /** Terminal backend owning this session ("hc" or "tmux"); omitted only in legacy fixtures (use sessionBackend). */
  backend?: TerminalBackend;
  run: Run | null;
  /** Its live terminal; null when it was lost, or its machine is out of reach. */
  terminal: TerminalFacts | null;
  /** What a person runs to attach to it, when it has a terminal. */
  attach: string[] | null;
  harness: HarnessId;
  /** null = home. */
  machine: Machine;
  folder: string;
  /** Its run's ticket; for a session no run claims, the ticket whose workspace holds its folder. */
  ticket: TicketFact | null;
  /** Role from Herdr `cuddy.role` label (e.g. `"orchestrator"`), or null. */
  role: "orchestrator" | null;
  /**
   * The project it works on: its run's, else its ticket's, else its
   * terminal's Herdr `cuddy.project` label (an orchestrator's, or a chat
   * mapped by hand), else its folder's (projectAt, then
   * projectByFolderName); null for none.
   */
  project: string | null;
  reach: Reach;
  /** A live run whose terminal is gone from a machine that answered, with no exit seen (and not one still being started). */
  lost: boolean;
  /** Its chat, when its session id names it, or exactly one transcript begun since it began does. */
  chat: ChatRecord | null;
}

export const runKey = (runId: number): string => `run:${runId}`;

/** The terminal backend a session belongs to: its explicit backend, its run's backend, or its key prefix. */
export function sessionBackend(s: Pick<Session, "backend" | "run" | "key">): TerminalBackend {
  if (s.backend) return s.backend;
  if (s.run?.terminal_backend) return s.run.terminal_backend;
  return s.key.startsWith("tmux:") ? "tmux" : "hc";
}

const address = (t: TerminalFacts): string => (t.ref.machine ? `${t.ref.machine}/${t.ref.id}` : t.ref.id);

/**
 * Whether a session's terminal can be held from Peek:
 * "herdr" for a live terminal in Herdr within reach, which cuddy attaches
 * to; "tmux" for one it can't; null with no live terminal to reach.
 */
export function holdOf(s: Session | null): "herdr" | "tmux" | null {
  if (!s?.terminal || s.terminal.state !== "live" || s.reach === "out-of-reach") return null;
  return sessionBackend(s) === "hc" ? "herdr" : "tmux";
}

/** How a source answered for a backend on a machine. A source nobody asked about is out of reach. */
export function reachOf(facts: Facts, backend: ListedTerminal["backend"], machine: Machine): Reach {
  return facts.sources.find((s) => s.backend === backend && s.machine === machine)?.reach ?? "out-of-reach";
}

/** The live workspace on `machine` that holds `folder`, nearest first, whichever ticket it is for. */
export function workspaceAt<W extends Pick<WorkspaceFact, "dir" | "machine">>(facts: { readonly workspaces: readonly W[] }, folder: string, machine: Machine): W | null {
  const byDir = new Map(facts.workspaces.filter((w) => w.machine === machine).map((w) => [w.dir, w]));
  for (const dir of ancestors(folder)) {
    const ws = byDir.get(dir);
    if (ws) return ws;
  }
  return null;
}

/**
 * The project `folder` on `machine` is in: its workspace's, else the one
 * whose checkout (`repo`) holds it, deepest first; null for a folder in
 * neither.
 */
export function projectAt(facts: Pick<Facts, "workspaces" | "projects">, folder: string, machine: Machine): string | null {
  const byRepo = new Map(facts.projects.map((p) => [p.repo, p.name]));
  return workspaceAt(facts, folder, machine)?.project ?? ancestors(folder).map((d) => byRepo.get(d)).find((p) => p !== undefined) ?? null;
}

/**
 * The project of a folder in another clone of it, a guess for grouping
 * only (never to refuse anything): the one whose checkout's folder name
 * `folder` or its nearest ancestor has. A name two checkouts share names
 * neither.
 */
export function projectByFolderName(projects: readonly ProjectFact[], folder: string): string | null {
  // null: a folder name two checkouts share.
  const byName = new Map<string, string | null>();
  for (const p of projects) byName.set(basename(p.repo), byName.has(basename(p.repo)) ? null : p.name);
  return ancestors(folder).map((d) => byName.get(basename(d))).find((p) => !!p) ?? null;
}

/** Whether `slug` is a whole token of `branch` (bounded by its start or end, or `-`, `_`, `/`): cuddy-21 isn't in feat-cuddy-210-x. */
export function branchNames(branch: string, slug: string): boolean {
  const bounded = (s: string) => `-${s.toLowerCase().replace(/[_/]/g, "-")}-`;
  return slug !== "" && bounded(branch).includes(bounded(slug));
}

/**
 * The ticket a workspace is for: the one it was made for, else, for one
 * made with no ticket (`cuddy workspace create feat-cuddy-210-x`), the
 * one its branch names as a whole token; of a branch naming two, the
 * longer slug, the more specific name.
 */
export function workspaceTicket<T extends Pick<TicketFact, "id" | "slug">>(ws: Pick<WorkspaceFact, "ticket_id" | "branch">, tickets: readonly T[]): T | null {
  if (ws.ticket_id !== null) return tickets.find((t) => t.id === ws.ticket_id) ?? null;
  return tickets.filter((t) => branchNames(ws.branch, t.slug)).sort((a, b) => b.slug.length - a.slug.length)[0] ?? null;
}

/** The ticket of the workspace that holds `folder` on `machine`. */
function ticketByFolder(facts: Facts, folder: string, machine: Machine): TicketFact | null {
  const ws = workspaceAt(facts, folder, machine);
  return ws ? workspaceTicket(ws, facts.tickets) : null;
}

export function sessionsOf(facts: Facts): Session[] {
  const ticketOf = (id: number) => facts.tickets.find((t) => t.id === id) ?? null;
  const claimed = new Set<ListedTerminal>();

  const runSessions = facts.runs
    .filter((run) => run.ended_at === null)
    .flatMap((run): Omit<Session, "chat">[] => {
      const listed = facts.terminals.filter((t) => t.backend === run.terminal_backend);
      const found = matchRun(listed.map((t) => t.facts), { id: run.launch_id, ref: runRef(run) });
      const entry = found ? listed.find((t) => t.facts === found)! : null;
      if (entry) claimed.add(entry);
      const reach = reachOf(facts, run.terminal_backend, run.machine);
      // It ended while nobody was watching: the supervisor ends the run. It isn't live, and it wasn't lost.
      if (entry && entry.facts.state === "finished") return [];
      const ticket = ticketOf(run.ticket_id);
      return [
        {
          key: runKey(run.id),
          backend: run.terminal_backend,
          run,
          terminal: entry?.facts ?? null,
          attach: entry?.attach ?? null,
          harness: run.harness,
          machine: run.machine,
          folder: run.folder,
          ticket,
          role: null,
          project: run.project,
          reach,
          // One being started has no terminal yet, and isn't lost for that.
          lost: entry === null && reach === "reachable" && !isStarting(run, facts.now),
        },
      ];
    });

  const handStarted = facts.terminals
    .filter((t) => (t.backend === "hc" || t.backend === "tmux") && t.facts.state === "live" && !claimed.has(t))
    .flatMap((t): Omit<Session, "chat">[] => {
      // A terminal labelled for a run that is still live belongs to it, even if matching chose another.
      const owner = t.facts.labels[RUN_LABEL];
      if (owner !== undefined && facts.runs.some((r) => r.launch_id === owner && r.ended_at === null)) return [];
      const isOrch = isOrchestratorTerminal(t.facts);
      // Freshly spawned orchestrator terminals may briefly lack `foreground`/`app` before agy initializes.
      const harness = harnessOf(t.facts) ?? (isOrch ? HARNESS.agy : null);
      if (!harness) return [];
      const machine = t.facts.ref.machine;
      const ticket = isOrch ? null : ticketByFolder(facts, t.facts.cwd, machine);
      // Its ticket's project wins; the label maps a session on no ticket (an orchestrator, or a chat he mapped), and is his word, so it outranks its folder's.
      const project =
        ticket?.project ?? projectLabelOf(t.facts) ?? projectAt(facts, t.facts.cwd, machine) ?? projectByFolderName(facts.projects, t.facts.cwd);
      return [
        {
          key: `${t.backend}:${address(t.facts)}`,
          backend: t.backend,
          run: null,
          terminal: t.facts,
          attach: t.attach,
          harness: harness.id,
          machine,
          folder: t.facts.cwd,
          ticket,
          role: isOrch ? "orchestrator" : null,
          project,
          reach: "reachable",
          lost: false,
        },
      ];
    });

  const all = [...runSessions, ...handStarted];
  return all.map((s) => ({ ...s, chat: chatOf(facts, all, s) }));
}

/**
 * When a session began, as far as the facts say: the earlier of its run's
 * start and its terminal's. A run cuddy starts is written before its
 * terminal exists; an adopted one began with its terminal, before the
 * adoption.
 */
function beganAt(s: Omit<Session, "chat">): number | null {
  const times = [s.run?.started_at ?? null, s.terminal?.startedAt ?? null].filter((t): t is number => t !== null);
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * A session's chat. A run that knows its session id has that session's
 * chat, or none. Otherwise a chat is its only when it is the one transcript
 * of its harness, filed under its folder, that began after the session did,
 * and no other live session of that harness shares the folder. An older
 * transcript there is an earlier session's, and a wrong chat link is worse
 * than none.
 */
function chatOf(facts: Facts, all: readonly Omit<Session, "chat">[], s: Omit<Session, "chat">): ChatRecord | null {
  if (HARNESS[s.harness].transcripts() === null) return null;
  const sessionId = s.run?.harness_session_id;
  if (sessionId) return facts.chats.find((c) => c.harness === s.harness && c.sessionId === sessionId) ?? null;
  // Transcripts are read on home only.
  if (s.machine !== null) return null;
  const began = beganAt(s);
  if (began === null) return null;
  const sharing = all.filter((o) => o.machine === null && o.harness === s.harness && o.folder === s.folder);
  if (sharing.length !== 1) return null;
  const claimedIds = new Set(all.flatMap((o) => (o.run?.harness_session_id ? [o.run.harness_session_id] : [])));
  const since = facts.chats.filter(
    (c) => c.harness === s.harness && c.folder === s.folder && !claimedIds.has(c.sessionId) && c.startedAt >= began,
  );
  return since.length === 1 ? since[0] : null;
}

// ── What a session calls itself ─────────────────────────────────────────────

/** Lowercase letters and digits only, so "cuddy v2", "cuddy-v2" and "Cuddy V2" are one name. */
const nameKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** A program's or shell's bare name, as nameKey has it: a title that says only this names nothing. */
const PROGRAM_NAMES = new Set(["agy", "antigravity", "claude", "claudecode", "codex", "pi", "zsh", "bash", "sh", "fish", "node", "bun", "vim", "nvim"]);

/** Known harness, shell, and runtime binaries whose echoed CLI invocations are never human session titles. */
const RAW_CMD_BINARIES = new Set(["agy", "antigravity", "claude", "codex", "pi", "zsh", "bash", "sh", "fish", "node", "bun", "python", "python3", "uv"]);

/** Runtime & shell binaries that commonly invoke a script filename directly at arg 1 (`node server.js`). */
const RAW_CMD_SCRIPT_RUNNERS = new Set(["node", "bun", "python", "python3", "sh", "bash", "zsh", "fish"]);

/** Lowercase CLI subcommands that, immediately at arg 1 after a known binary, identify a raw command line rather than prose. */
const RAW_CMD_SUBCOMMANDS = new Set(["resume", "exec", "run", "mcp", "serve", "test"]);

/** Bare RFC-4122 UUID (e.g. a conversation or session id echoed alone). */
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Flag token (`-r`, `--resume`), requiring a non-empty flag name (excludes bare `-` and `--`). */
const CLI_FLAG_TOKEN_RE = /^-(?:[a-zA-Z0-9?]|-[a-zA-Z0-9])/;

/** Explicit path prefix (`/a`, `./a`, `../a`, `~/a`), excluding lone `/` and prose slashes (`UI/UX`, `CI/CD`, `20/22`). */
const CLI_EXPLICIT_PATH_RE = /^(?:\/[^\s/]|~\/[^\s]|\.\.?\/[^\s])/;

/** Script filename passed directly as arg 1 to a runtime/shell binary (`node server.js`, `python3 app.py`). */
const CLI_SCRIPT_ARG_RE = /^[a-zA-Z0-9._-]+\.(?:[cm]?[jt]sx?|py|sh|zsh|bash)$/i;

/** Environment assignment prefix (`FOO=1`, `NODE_ENV=test`). */
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `env` options that consume the following argv token as their argument. */
const ENV_ARG_FLAGS = new Set(["-u", "-C", "--unset", "--chdir"]);

/** Base executable name of an argv element (strips directory path and leading login-shell `-`). */
function argvBasename(arg: string): string {
  const parts = arg.split(/[\\/]/);
  return (parts[parts.length - 1] ?? arg).replace(/^-+/, "");
}

/** Strip leading `KEY=VAL` assignments and `env [flags] [KEY=VAL ...]` wrappers from tokenized command lines. */
function stripEnvPrefixes(tokens: readonly string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      i++;
      continue;
    }
    if (argvBasename(tok) === "env") {
      i++;
      while (i < tokens.length) {
        const flag = tokens[i]!;
        if (flag === "--") {
          i++;
          break;
        }
        if (ENV_ASSIGN_RE.test(flag)) {
          i++;
          continue;
        }
        if (flag.startsWith("-")) {
          i++;
          if (ENV_ARG_FLAGS.has(flag) && i < tokens.length) i++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/** Remove terminal-added trailing ellipsis (`…` or `...`) before prefix-matching against `fgArgv`. */
const stripTrailingEllipsis = (s: string): string => s.replace(/(?:…|\.{3})\s*$/, "").trim();

function matchesFgArgv(candidate: string, fgArgv: readonly string[]): boolean {
  const deEllip = stripTrailingEllipsis(candidate);
  const effective = deEllip || candidate;
  const joined = fgArgv.join(" ").trim().replace(/\s+/g, " ");
  if (candidate === joined || effective === joined) return true;
  if (deEllip && deEllip !== candidate && joined.startsWith(deEllip)) return true;

  const parts = effective.split(" ");
  const candBin = argvBasename(parts[0] ?? "");
  if (!candBin) return false;
  const candRest = parts.slice(1).join(" ");
  const candNorm = candRest ? `${candBin} ${candRest}` : candBin;

  for (let i = 0; i < fgArgv.length; i++) {
    const bin = argvBasename(fgArgv[i]!);
    if (!bin || bin !== candBin) continue;
    const tail = [bin, ...fgArgv.slice(i + 1)].join(" ").trim().replace(/\s+/g, " ");
    if (candNorm === tail) return true;
    if (fgArgv.length - i >= 2 && candRest) {
      const tailRest = fgArgv.slice(i + 1).join(" ").trim().replace(/\s+/g, " ");
      if (tailRest && (tailRest.startsWith(candRest) || candRest.startsWith(tailRest))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether an already-trimmed OSC terminal title is a raw CLI command invocation
 * (e.g. `agy -r <uuid>`, `claude --resume ...`, `codex exec ...`,
 * `./bin/agy -r ...`, `env FOO=1 claude --resume ...`), a bare UUID, or a
 * direct (optionally ellipsis-truncated) echo of the terminal's foreground `argv`.
 */
export function isRawCommandTitle(cleaned: string, fgArgv?: readonly string[] | null): boolean {
  const norm = cleaned.trim().replace(/\s+/g, " ");
  if (!norm) return true;
  if (BARE_UUID_RE.test(norm)) return true;

  const rawTokens = norm.split(" ");
  const cmdTokens = stripEnvPrefixes(rawTokens);
  const hadEnvPrefix = cmdTokens.length < rawTokens.length;

  if (fgArgv && fgArgv.length > 0) {
    if (matchesFgArgv(norm, fgArgv)) return true;
    if (hadEnvPrefix && cmdTokens.length > 0 && matchesFgArgv(cmdTokens.join(" "), fgArgv)) return true;
  }

  if (cmdTokens.length >= 1) {
    const first = cmdTokens[0]!;
    const hasPathSep = /[\\/]/.test(first);
    const rawBin = argvBasename(first);
    const binLower = rawBin.toLowerCase();
    // Require exact lowercase binary name unless an explicit path separator was given (`./bin/agy`),
    // so capitalized prose ("Claude UI/UX polish", "Node 20/22 migration plan") is never stripped.
    if ((rawBin === binLower || hasPathSep) && RAW_CMD_BINARIES.has(binLower)) {
      if (cmdTokens.length === 1) return hadEnvPrefix || hasPathSep;
      const second = cmdTokens[1]!;
      if (CLI_FLAG_TOKEN_RE.test(second)) return true;
      if (RAW_CMD_SUBCOMMANDS.has(second)) return true;
      if (RAW_CMD_SCRIPT_RUNNERS.has(binLower) && CLI_SCRIPT_ARG_RE.test(second)) return true;
      if (cmdTokens.slice(1).some((tok) => BARE_UUID_RE.test(tok) || CLI_EXPLICIT_PATH_RE.test(tok))) return true;
    }
  }
  return false;
}

/** Herdr's own tab names, which say nothing about what runs in them. */
const DEFAULT_TAB = /^(?:tab\s*\d+|main|shell|terminal)$/i;

/**
 * A name as a person reads it: without the status glyph an agent puts
 * before its title (● ✳ ⠋ ◑), and none at all when what is left is a path,
 * a shell's user@host prompt, the bare name of the program, or (for OSC
 * terminal titles only) a raw CLI command invocation.
 */
function cleanName(
  raw: string | null | undefined,
  opts?: { checkRawCommand?: boolean; fgArgv?: readonly string[] | null },
): string | null {
  const name = raw?.replace(/^[\p{So}•·\s]+/u, "").trim();
  if (
    !name ||
    /^(?:\/|~(?:[/\\]|$))/.test(name) ||
    /^[\w.-]+@[\w.-]+:/.test(name) ||
    PROGRAM_NAMES.has(nameKey(name)) ||
    (opts?.checkRawCommand && isRawCommandTitle(name, opts.fgArgv))
  ) {
    return null;
  }
  return name;
}

/** Herdr's tab, from `where` ("space / tab"), unless it is one Herdr named. */
function tabOf(where: string | undefined): string | null {
  const w = where?.trim();
  if (!w) return null;
  const slash = w.indexOf(" / ");
  const tab = cleanName(slash === -1 ? w : w.slice(slash + 3));
  return tab && !DEFAULT_TAB.test(tab) ? tab : null;
}

/**
 * What a session is called, apart from its ticket: the name its Herdr
 * terminal was given, else the tab it sits in, else the title its terminal
 * or chat shows; a title that says the name and more stands for it, and a
 * tab with a different title says both. null when it has none of these, so
 * a caller falls back to its folder.
 */
export function sessionDisplayName(s: Pick<Session, "terminal" | "chat">): string | null {
  if (isOrchestratorTerminal(s.terminal)) return "Orchestrator";
  const name = cleanName(s.terminal?.name);
  const tab = tabOf(s.terminal?.labels.where);
  const title = cleanName(s.terminal?.title, { checkRawCommand: true, fgArgv: s.terminal?.foreground?.argv }) ?? cleanName(s.chat?.title);
  const fuller = (short: string): string | null => {
    const [k, t] = [nameKey(short), title === null ? "" : nameKey(title)];
    return k !== "" && t !== k && t.includes(k) ? title : null;
  };
  if (name) return fuller(name) ?? name;
  if (tab && title) return fuller(tab) ?? (nameKey(tab) === nameKey(title) ? tab : `${tab} — ${title}`);
  return tab ?? title;
}

// ── Naming a session ────────────────────────────────────────────────────────

/** What a verb was asked about: a ticket, a run, or a terminal, and the session it names, if any is live. */
export interface Target {
  ticket: TicketFact | null;
  run: Run | null;
  session: Session | null;
}

/**
 * A target as he types it: a ticket's slug (its live run's session, else a
 * session in its workspace), a run id (`12`), or a terminal (`t3`,
 * `thinkpad/t3`, `hc:t3`, `%12`, `tmux:%12`).
 */
export function findTarget(facts: Facts, sessions: readonly Session[], target: string): Target {
  const ticket = facts.tickets.find((t) => t.slug === target);
  if (ticket) {
    const onTicket = sessions.filter((s) => s.ticket?.id === ticket.id);
    const session = onTicket.find((s) => s.run !== null) ?? onTicket[0] ?? null;
    return { ticket, run: session?.run ?? null, session };
  }
  if (/^\d+$/.test(target)) {
    const run = facts.runs.find((r) => r.id === Number(target)) ?? null;
    if (run) {
      return { ticket: facts.tickets.find((t) => t.id === run.ticket_id) ?? null, run, session: sessions.find((s) => s.key === runKey(run.id)) ?? null };
    }
  }
  const parsed = parseTerminalAddress(target);
  if (parsed) {
    const session =
      sessions.find(
        (s) =>
          s.terminal !== null &&
          sessionBackend(s) === parsed.backend &&
          s.terminal.ref.id === parsed.ref.id &&
          s.terminal.ref.machine === parsed.ref.machine,
      ) ?? null;
    if (session) return { ticket: session.ticket, run: session.run, session };
  }
  throw new CuddyError(`Nothing called "${target}" is here: no ticket, run or agent's terminal by that name.`, "TARGET_NOT_FOUND", {
    hint: "Name a ticket (acme-126), a run (12) or a terminal (t3, thinkpad/t3, or tmux:%12).",
  });
}
