// Scope: the one place that says a storage statement in PostgreSQL's words.
import type { SQL } from "drizzle-orm/sql";
import { PgDialect } from "drizzle-orm/pg-core";

const dialect = new PgDialect();

/** A statement as PostgreSQL takes it, with numbered parameters. */
export function postgresStatement(query: SQL): {
  readonly text: string;
  readonly params: readonly unknown[];
} {
  const { sql, params } = dialect.sqlToQuery(query);
  // Text sorts and compares by its bytes on both engines; only the name differs.
  return { text: sql.replaceAll("COLLATE BINARY", 'COLLATE "C"'), params };
}
