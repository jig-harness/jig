/**
 * The process runtime's recorded failures. With no terminal to look at, the
 * recorded failure is the only evidence a person gets, so each one names the
 * step that failed and carries the scheduler's or the system's own
 * diagnostic: one bounded line, with every value of the run's environment,
 * its token and its account directory left out, and credentials masked.
 */
import {
  credentialRanges,
  occurrenceRanges,
  redactRanges,
} from "../../../shared/credentials.ts";
import type { Failure } from "../../../shared/outcome.ts";

export type ProcessStep =
  | "workspace check"
  | "launch record check"
  | "request preparation"
  | "socket binding"
  | "service submission"
  | "wrapper startup"
  | "job retirement";

/** How many characters of a diagnostic a recorded failure keeps. */
export const DIAGNOSTIC_CHARS = 400;
export const OMITTED = "[omitted]";

/** What a run's diagnostic must never carry: its environment's values and its secrets. */
export function omissions(
  env: Record<string, string | undefined> | undefined,
  ...values: (string | null | undefined)[]
): string[] {
  const all = [...Object.values(env ?? {}), ...values];
  return [
    ...new Set(
      all.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      ),
    ),
  ].sort((a, b) => b.length - a.length);
}

/** Replace every exact omitted value without leaking an overlap's suffix. */
export function omitValues(text: string, omit: readonly string[]): string {
  return redactRanges(
    text,
    occurrenceRanges(text, omit).map((range) => ({ ...range, mark: OMITTED })),
  );
}

/** A half-open range of the original text and the mark that replaces it. */
export type Redaction = { start: number; end: number; mark: string };

/**
 * Every range a diagnostic must not carry, found in the original text: each
 * occurrence of an omitted value, each credential span and each exact
 * secret this process holds. No search sees another's replacement.
 */
export function diagnosticRanges(
  text: string,
  omit: readonly string[],
): Redaction[] {
  return [
    ...occurrenceRanges(text, omit).map((range) => ({
      ...range,
      mark: OMITTED,
    })),
    ...credentialRanges(text).map((range) => ({
      ...range,
      mark: "[redacted]",
    })),
  ];
}

/** Redact environment values and credentials from their original, unmodified text. */
export function redactDiagnostic(
  text: string,
  omit: readonly string[],
): string {
  return redactRanges(text, diagnosticRanges(text, omit));
}

/** One bounded line of `text` with every omitted value and credential removed. */
export function diagnostic(text: string, omit: readonly string[] = []): string {
  const line = redactDiagnostic(text, omit)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  return line.length > DIAGNOSTIC_CHARS
    ? `${line.slice(0, DIAGNOSTIC_CHARS - 1)}…`
    : line;
}

/** What a caught throw says, as a diagnostic. */
export function causeText(
  cause: unknown,
  omit: readonly string[] = [],
): string {
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const text =
      typeof code === "string" && !cause.message.includes(code)
        ? `${code}: ${cause.message}`
        : cause.message;
    return diagnostic(text, omit);
  }
  return diagnostic(String(cause), omit);
}

/** A bounded reason and cause for a failed read, retaining the cause's error code. */
export function failureDiagnostic(failure: Failure): string {
  const reason = diagnostic(failure.reason);
  if (failure.cause === undefined) return reason;
  const cause = causeText(failure.cause);
  return reason.includes(cause) ? reason : `${cause} (${reason})`;
}

/** `<step>: <what failed>`, with the diagnostic after it when there is one. */
export function stepFailure(
  step: ProcessStep,
  what: string,
  detail = "",
): string {
  return detail === "" ? `${step}: ${what}` : `${step}: ${what}: ${detail}`;
}
