/**
 * The process runtime's recorded failures. With no terminal to look at, the
 * recorded failure is the only evidence a person gets, so each one names the
 * step that failed and carries the scheduler's or the system's own
 * diagnostic: one bounded line, with every value of the run's environment,
 * its token and its account directory left out, and credentials masked.
 */
import { maskCredentials } from "../../../shared/credentials.ts";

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
  env: Record<string, string> | undefined,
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
  const ranges: Array<{ start: number; end: number }> = [];
  for (const value of omit)
    for (let start = text.indexOf(value); start >= 0; ) {
      ranges.push({ start, end: start + value.length });
      start = text.indexOf(value, start + 1);
    }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start < previous.end)
      previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  let last = 0;
  let redacted = "";
  for (const range of merged) {
    redacted += text.slice(last, range.start) + OMITTED;
    last = range.end;
  }
  return redacted + text.slice(last);
}

/** One bounded line of `text` with every omitted value and credential removed. */
export function diagnostic(text: string, omit: readonly string[] = []): string {
  // Recognize credential assignments before a short omitted value can split
  // their keys (for example, omitting `C` from `SECRET=value`).
  const line = omitValues(maskCredentials(text, "[redacted]"), omit)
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

/** `<step>: <what failed>`, with the diagnostic after it when there is one. */
export function stepFailure(
  step: ProcessStep,
  what: string,
  detail = "",
): string {
  return detail === "" ? `${step}: ${what}` : `${step}: ${what}: ${detail}`;
}
