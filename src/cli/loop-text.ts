/**
 * How the command line writes the loop verbs' results (core/loop-verbs.ts).
 * Pure: a result in, lines out. The loop itself reads as loop_view says it
 * (core/loop.ts renderLoop), so an agent at a terminal and one with tools
 * see the same words.
 */
import { loopStanding, renderLoop } from "../core/loop";
import type { LoopSnapshot } from "../core/loop-schema";
import { bold, dim, icons, yellow } from "../ui";

type Lines = string[];

export function loopViewText(r: { loop: LoopSnapshot }): Lines {
  const [head, ...rest] = renderLoop(r.loop);
  return [bold(head!), ...rest.map((l) => (l.startsWith("- ⚠") ? yellow(l) : l))];
}

/** A change's answer: what it did, where the loop stands now, and anything to look at. */
export function loopChangeText(r: { said: string; loop: LoopSnapshot }): Lines {
  return [`${icons.check} ${r.said}`, dim(`  ${loopStanding(r.loop)}`), ...r.loop.warnings.map((w) => yellow(`  ⚠ ${w}`))];
}
