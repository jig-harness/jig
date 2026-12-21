// Scope: SQL texts that the reading connection prepares once.
import type { Database } from "bun:sqlite";

const MAX_STATEMENTS = 500;

/** Prepare each SQL text once for this connection. A list of thousands of rows
 * runs the same few statements for each of them, and preparing them again took
 * half of its time. Values are bound, so the texts are few; the bound guards
 * against one that isn't. A kept statement would still answer after the
 * connection closes, so closing ends them all. */
export function keepStatements(reader: Database): void {
  const prepare = reader.prepare.bind(reader);
  const kept = new Map<string, ReturnType<typeof prepare>>();
  reader.prepare = ((text: string) => {
    const known = kept.get(text);
    if (known) return known;
    const statement = prepare(text);
    if (kept.size < MAX_STATEMENTS) kept.set(text, statement);
    return statement;
  }) as typeof reader.prepare;
  const close = reader.close.bind(reader);
  reader.close = (throwOnError) => {
    for (const statement of kept.values()) statement.finalize();
    kept.clear();
    close(throwOnError);
  };
}
