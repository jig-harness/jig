// Scope: SQL texts that the reading connection prepares once.
import type { Database } from "bun:sqlite";

const MAX_STATEMENTS = 500;

/** End every statement when the connection closes, and close at once. SQLite
 * keeps a connection open behind its closing for as long as one of its
 * statements is left, which here is until the garbage collector finds it or the
 * process exits. */
export function endStatements(db: Database): void {
  const prepare = db.prepare.bind(db);
  const close = db.close.bind(db);
  type Prepared = WeakRef<ReturnType<typeof prepare>>;
  const left = new Set<Prepared>();
  const collected = new FinalizationRegistry<Prepared>((statement) =>
    left.delete(statement),
  );
  db.prepare = ((...given: Parameters<typeof prepare>) => {
    const statement = prepare(...given);
    const held = new WeakRef(statement);
    left.add(held);
    collected.register(statement, held);
    return statement;
  }) as typeof db.prepare;
  db.close = (throwOnError) => {
    for (const statement of left) statement.deref()?.finalize();
    left.clear();
    try {
      close(true);
    } catch (error) {
      if (throwOnError) throw error;
      close();
    }
  };
}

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
