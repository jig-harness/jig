/**
 * Helpers for the two things a `catch` usually needs: the error's system code,
 * and a way to drop an error on purpose without losing it.
 *
 * Dropping an error and answering with a default (`catch { return null; }`)
 * turns a failure into an ordinary answer, and nothing records why. Where the
 * default really is the right answer (a cache entry that cannot be read is
 * read fresh), `swallow(err, reason)` says so in the code and writes the
 * error at debug level, so `JIG_LOG=debug` shows what was dropped and why.
 * `Defect` and `JigError` live in `outcome.ts`, which imports nothing, so a
 * browser bundle can hold them; they are exported here too.
 */
import { reportDroppedWith } from "./dropped.ts";
import { type Fields, log, MAX_CAUSE_DEPTH } from "./log.ts";
import { JigError } from "./outcome.ts";

/**
 * The `code` of a system error (`ENOENT`, `EACCES`, ...), if it has one. A
 * `JigError`'s code is the plugin's own failure code, never a system one.
 */
export function errnoCode(err: unknown): string | undefined {
  if (
    typeof err !== "object" ||
    err === null ||
    err instanceof JigError ||
    !("code" in err)
  )
    return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

/**
 * What a log line shows of a failure: the error with its stack, each cause
 * (`cause`, `cause2`, ... up to `MAX_CAUSE_DEPTH`), and the error output a
 * failed child left (`stderrTail`, see `proc.ts`), the innermost one found.
 */
export function failureFields(err: unknown): Fields {
  const fields: Record<string, unknown> = { error: err };
  let at: unknown = err;
  for (
    let depth = 0;
    at instanceof Error && depth <= MAX_CAUSE_DEPTH;
    depth++
  ) {
    if (
      "stderrTail" in at &&
      typeof at.stderrTail === "string" &&
      at.stderrTail !== ""
    )
      fields.stderrTail = at.stderrTail;
    const cause: unknown = at.cause;
    if (cause === undefined || depth === MAX_CAUSE_DEPTH) break;
    fields[depth === 0 ? "cause" : `cause${depth + 1}`] = cause;
    at = cause;
  }
  return fields;
}

/** A failure as one line: its message, or `an unknown failure` when it has no text form. */
export function failureText(err: unknown): string {
  let message: string;
  try {
    message = err instanceof Error ? String(err.message) : String(err);
  } catch {
    // A value with no text form (a null-prototype object, a throwing toString) is still a failure to report.
    message = "";
  }
  return message.split("\n")[0]?.trim() || "an unknown failure";
}

/**
 * Drop `err` deliberately: `reason` says why carrying on is right. Written at
 * debug level as the boundary reports a failure: the error, its causes and a
 * failed child's error output.
 */
export function swallow(err: unknown, reason: string): void {
  log.debug(reason, failureFields(err));
}

// The portable modules drop errors through `dropped.ts`; on a machine they
// are written as this module writes its own.
reportDroppedWith(swallow);

export { Defect, JigError } from "./outcome.ts";
