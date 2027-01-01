/**
 * How a call ended, as an observer of calls hears it: the agent tools'
 * (mcp/protocol.ts onToolCall) and the verbs' (core/verbs.ts onVerbCall).
 * Whether it answered, the refusal's code and the argument it is about, and
 * how long it took: never what it was given or what it answered, which may
 * hold his text. A code or field that isn't a plain identifier is dropped
 * rather than passed on, so nothing a caller typed can ride along in one.
 */
import { logWarn, toErrorPayload, type LogSource } from "./logger";

export interface CallOutcome {
  ok: boolean;
  /** The refusal's code; null when it answered. */
  code: string | null;
  /** The argument the refusal names, when it names one. */
  field: string | null;
  durationMs: number;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const identifier = (v: unknown): string | null => (typeof v === "string" && IDENTIFIER.test(v) ? v : null);

/**
 * A call begun at `began` (performance.now()) that answered (`failure` null)
 * or was refused with `failure`'s code and field. When `allowedFields` is
 * given, only a field declared by the verb or tool itself passes through, so
 * caller-supplied keys (such as unknown query parameters) can never leak.
 */
export function outcomeOf(began: number, failure: { code?: unknown; field?: unknown } | null, allowedFields?: ReadonlySet<string>): CallOutcome {
  const rawField = failure === null ? null : identifier(failure.field);
  const field = rawField !== null && (!allowedFields || allowedFields.has(rawField)) ? rawField : null;
  return {
    ok: failure === null,
    code: failure === null ? null : (identifier(failure.code) ?? "ERROR"),
    field,
    durationMs: Math.round(performance.now() - began),
  };
}

/** Tell `observer` how a call went. One that throws is logged, and never becomes the call's failure. */
export function tellObserver<T>(source: LogSource, observer: ((heard: T) => void) | undefined, heard: T): void {
  if (!observer) return;
  try {
    observer(heard);
  } catch (err) {
    logWarn(source, "call_observer_failed", toErrorPayload(err));
  }
}
