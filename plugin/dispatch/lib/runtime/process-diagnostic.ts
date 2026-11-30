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
/** Shorter values are common words and paths' fragments, not request contents. */
const OMIT_MIN_CHARS = 8;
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
          typeof value === "string" && value.length >= OMIT_MIN_CHARS,
      ),
    ),
  ].sort((a, b) => b.length - a.length);
}

/** One bounded line of `text` with every omitted value and credential removed. */
export function diagnostic(text: string, omit: readonly string[] = []): string {
  let line = text;
  for (const value of omit) line = line.split(value).join(OMITTED);
  line = maskCredentials(line, "[redacted]")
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
