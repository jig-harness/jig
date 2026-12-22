/**
 * The replacement texts a record's sinks write where they left something out.
 * A credential that is part of one could not be told apart from it, so the
 * credential command's output is never remembered when it collides with one
 * (`provider-credential.ts`). The sinks that write them (the process
 * runtime's output spool and the transcript copy) import them from here.
 */

/** The line written where an oversized line was dropped. */
export const TRUNCATED_LINE = "[redacted: oversized line dropped]";

/** The line a transcript copy writes where lines were left out. */
export const OMITTED_LINE_TEXT = JSON.stringify({ type: "jig-omitted" });
