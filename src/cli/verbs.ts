/**
 * The command line as a projection of the verb table: argv
 * words name a verb, its arguments are read by the table's own spec, the
 * handler runs, and the result prints as text, or with --json as exactly
 * one JSON line on stdout with the text on stderr.
 */
import { parseArgs, type FlagSpecs } from "../core/args";
import { humanOut, withJsonErrors } from "../core/cli-json";
import { runChecks } from "../core/doctor";
import { gatherFacts as gatherDoctorFacts } from "../core/doctor-facts";
import { defaultBackends } from "../core/facts";
import { filedByOrchestrator } from "../core/filed-by";
import { readFuel } from "../core/fuel";
import type { Actor } from "../core/ledger/events";
import { recordToolCall, toolCallContextOf } from "../core/telemetry";
import { agentHere, callerEnvOf, callerHere, type CallerEnv } from "../core/ticket-filing";
import { openTranscriptCache } from "../core/transcripts/cache";
import { agentNotAllowedError, callVerb, flagOf, labelOf, readArgs, VERBS, type Verb, type VerbContext } from "../core/verbs";
import { CuddyError } from "../ui";
import { TEXT } from "./text";

/** Who runs a command line: him, or an agent's session. */
export interface Caller {
  actor: Actor;
  /** The run an agent's session is, when cuddy has it live, or `orchestrator:<project>` for an orchestrator. */
  actorRef: string | null;
  /** The launch id of the agent's session: how ticket file and note know which run asks. */
  launchId: string | null;
  /** The project named by CUDDY_ORCHESTRATOR_PROJECT when called from a project orchestrator. */
  orchestratorProject?: string | null;
}

/**
 * Who runs this command line, read from where it runs through the one seam
 * every surface uses (ticket-filing.ts agentHere), never from its folder:
 * an agent's session when it carries a launch id (cuddy hands one to each
 * session it starts, and to nothing else; one whose run has ended, or that
 * names none, is still an agent's), or when it runs in the terminal of a
 * live run cuddy tracks (an adopted session, which has no launch id), or
 * when it carries CUDDY_ORCHESTRATOR_PROJECT (a per-project orchestrator,
 * gated by AGENT_ALLOWED_VERBS).
 * Anything else is his: a shell in a terminal no live run holds, in a
 * workspace or not.
 */
function callerFromEnv({ launchId, terminal, orchestratorProject }: CallerEnv): Caller {
  const run = agentHere({ launchId, folder: null, terminal, orchestratorProject }).run;
  if (launchId) return { actor: "agent", actorRef: run ? String(run.id) : null, launchId };
  if (run) return { actor: "agent", actorRef: String(run.id), launchId: run.launch_id };
  if (orchestratorProject) {
    return {
      actor: "agent",
      actorRef: filedByOrchestrator(orchestratorProject),
      launchId: null,
      orchestratorProject,
    };
  }
  return { actor: "you", actorRef: null, launchId: null };
}

export function callerOf(env: Readonly<Record<string, string | undefined>>): Caller {
  return callerFromEnv(callerEnvOf(env));
}

/**
 * Refuse an agent on mutating CLI commands outside `VERBS`: refuse any
 * caller identified by `callerOf(env)` as an agent (`CUDDY_LAUNCH_ID`,
 * `CUDDY_ORCHESTRATOR_PROJECT`, or a tracked live run's terminal) with
 * `AGENT_NOT_ALLOWED`.
 */
export function refuseAgentCli(
  commandName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  hint?: string,
): void {
  if (callerOf(env).actor === "agent") {
    throw agentNotAllowedError(commandName, hint);
  }
}

/**
 * What every command-line verb runs with: whoever runs it (callerOf), here,
 * on this machine's tools. Each call is recorded content-free when he has
 * telemetry on (core/telemetry.ts): for the agent's run, or, his own, for
 * the ticket and project of the folder it runs in.
 */
export function cliContext(env: Readonly<Record<string, string | undefined>> = process.env): Omit<VerbContext, "interactive"> {
  const callerEnv = callerEnvOf(env);
  const caller = callerFromEnv(callerEnv);
  const terminal = callerEnv.terminal;
  const cwd = process.cwd();
  const contextHere = () => {
    const here = toolCallContextOf(callerHere({ ...caller, terminal, cwd }));
    return caller.actor === "agent" ? here : { ...here, runId: null };
  };
  return {
    ...caller,
    terminal,
    cwd,
    backends: defaultBackends(),
    transcripts: openTranscriptCache,
    tidy: { doctor: () => runChecks(gatherDoctorFacts()) },
    fuel: () => readFuel(),
    onVerbCall: ({ verb, ok, code, field, durationMs }) => recordToolCall({ surface: "cli", tool: verb, ok, code, field, durationMs }, contextHere),
    now: Date.now,
  };
}

/** The verb argv names: the one led by the most of its words. A verb named by no words (home) takes flags only. */
export function matchVerb(argv: readonly string[]): { verb: Verb; rest: string[] } | null {
  let best: Verb | null = null;
  for (const verb of VERBS) {
    const words = verb.cli;
    if (!words) continue;
    const fits = words.length > 0 ? words.every((w, i) => argv[i] === w) : argv.length === 0 || argv[0].startsWith("-");
    if (fits && (best === null || words.length > best.cli!.length)) best = verb;
  }
  return best && { verb: best, rest: argv.slice(best.cli!.length) };
}

/** The verbs grouped under a first word that is not a verb itself: `view` has save, list, rm, … */
export function groupOf(word: string): Verb[] {
  if (VERBS.some((v) => v.cli?.length === 1 && v.cli[0] === word)) return [];
  return VERBS.filter((v) => v.cli && v.cli.length > 1 && v.cli[0] === word);
}

// ── Usage ───────────────────────────────────────────────────────────────────

function argsUsage(verb: Verb): string {
  return verb.args
    .map((a) => (a.positional ? labelOf(a) : a.kind === "boolean" ? `[--${flagOf(a)}]` : `[${labelOf(a)}]`))
    .join(" ");
}

export function usageOf(verb: Verb): string {
  const line = ["cuddy", ...verb.cli!, argsUsage(verb), "[--json]"].filter(Boolean).join(" ");
  const group = verb.cli!.length > 1 ? `\n\nRun cuddy ${verb.cli![0]} --help for every subcommand.` : "";
  return `Usage: ${line}${group}`;
}

/** Words wrapped to `width`, as lines. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}

/** The narrowest a summary beside its subcommand may be; a group whose flags leave less puts each under its subcommand. */
const MIN_SUMMARY_WIDTH = 20;

export function groupUsage(word: string): string {
  const verbs = groupOf(word);
  const heads = verbs.map((v) => [v.cli!.slice(1).join(" "), argsUsage(v)].filter(Boolean).join(" "));
  const width = Math.max(...heads.map((h) => h.length)) + 2;
  const beside = 76 - width >= MIN_SUMMARY_WIDTH;
  const rows = verbs.flatMap((v, i) => {
    if (!beside) return [`  ${heads[i]}`, ...wrap(`${v.summary}.`, 72).map((l) => `      ${l}`)];
    const [first, ...rest] = wrap(`${v.summary}.`, 76 - width);
    return [`  ${heads[i].padEnd(width)}${first}`, ...rest.map((l) => `  ${" ".repeat(width)}${l}`)];
  });
  const note = "Every subcommand takes --json: exactly one JSON line on stdout, human text on stderr.";
  return [`Usage: cuddy ${word} <subcommand>`, "", ...rows, "", ...wrap(note, 74).map((l) => `  ${l}`)].join("\n");
}

const helpOf = (verb: Verb): string => `${usageOf(verb).split("\n\n")[0]}\n\n  ${wrap(`${verb.summary}.`, 74).join("\n  ")}`;

// ── Running ─────────────────────────────────────────────────────────────────

/** argv after a verb's words, as its arguments. */
export function argvArgs(verb: Verb, rest: readonly string[]): Record<string, unknown> {
  const usage = usageOf(verb);
  const spec: FlagSpecs = { json: "boolean" };
  for (const a of verb.args) {
    if (a.positional) continue;
    const kind = a.kind === "boolean" ? "boolean" : "string";
    spec[flagOf(a)] = a.alias ? { kind, alias: a.alias } : kind;
  }
  const positional = verb.args.filter((a) => a.positional);
  const { flags, positionals } = parseArgs(rest, spec, usage, positional.length);
  const raw: Record<string, unknown> = {};
  positional.forEach((a, i) => {
    if (positionals[i] !== undefined) raw[a.name] = positionals[i];
  });
  for (const a of verb.args) if (!a.positional && flags[flagOf(a)] !== undefined) raw[a.name] = flags[flagOf(a)];
  return readArgs(verb, raw, (a) => `Missing ${labelOf(a)}.\n\n${usage}`);
}

/** Run `verb` on its argv. `ctxOf` is asked only once help is ruled out, so a ledger it can't read still keeps --json's one line. */
export async function runVerb(verb: Verb, rest: string[], ctxOf: () => Omit<VerbContext, "interactive">): Promise<void> {
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(helpOf(verb));
    return;
  }
  // Known before parsing, so a usage error still keeps --json's one line.
  const json = rest.includes("--json");
  await withJsonErrors(json, async () => {
    const result = await callVerb(verb, { ...ctxOf(), interactive: { json } }, () => argvArgs(verb, rest));
    if (json) console.log(JSON.stringify({ ok: true, ...result }));
    const say = humanOut(json);
    for (const line of TEXT[verb.name](result)) say(line);
  });
}

async function runGroup(word: string, rest: string[]): Promise<void> {
  const sub = rest[0];
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(groupUsage(word));
    return;
  }
  await withJsonErrors(rest.includes("--json"), () => {
    throw new CuddyError(`Unknown subcommand: ${sub}\n\n${groupUsage(word)}`, "USAGE");
  });
}

/**
 * The command argv names, if the verb table has it: a verb, or a group of
 * them. A group whose first word v1 still owns (`ticket`, where only
 * `ready`, `file` and `note` are verbs yet) is v1's for every other
 * subcommand, so `ticket new` still runs: `v1Owns` says which words those are.
 */
export function verbCommand(
  argv: readonly string[],
  o: { v1Owns?: (word: string) => boolean } = {},
): { name: string; run: () => Promise<void> } | null {
  const match = matchVerb(argv);
  if (match) return { name: match.verb.name, run: () => runVerb(match.verb, match.rest, cliContext) };
  const word = argv[0];
  if (word && groupOf(word).length > 0 && !o.v1Owns?.(word)) return { name: word, run: () => runGroup(word, argv.slice(1)) };
  return null;
}
