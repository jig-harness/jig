// Scope: what a decision writes in PostgreSQL, as recovery entries have it. The
// triggers that record a row stand in the schema (`functions.ts`). They work
// only in a session that has asked for it here.
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import {
  type Cell,
  type Column,
  type RowChange,
  rowCodec,
} from "../row-changes.ts";

/** What a session runs once before its first recorded decision. */
export const RECORDING = [
  `CREATE TEMP TABLE recovery_changes (serial BIGINT GENERATED ALWAYS AS IDENTITY,
    table_name TEXT, before_row TEXT, after_row TEXT) ON COMMIT DELETE ROWS`,
  "SET hub.redo = 'on'",
];

/** The text with its question marks bound to these values. */
function bound(text: string, args: readonly Cell[]): SQL {
  const [head = "", ...rest] = text.split("?");
  return sql.join([
    sql.raw(head),
    ...rest.flatMap((part, at) => [sql`${args[at]}`, sql.raw(part)]),
  ]);
}

export function postgresRecoveryRows(
  db: Queries,
  topicMigrations?: readonly string[],
) {
  const { encode, apply, writes } = rowCodec(
    {
      columns: (table) =>
        db.all<Column>(
          // The row's number is this engine's own.
          sql.raw(`SELECT a.attname::text AS name,
            CASE WHEN a.attnum=ANY(i.indkey) THEN 1 ELSE 0 END AS pk
          FROM pg_attribute AS a JOIN pg_index AS i ON i.indrelid=a.attrelid AND i.indisprimary
          WHERE a.attrelid='${table}'::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'rowid'
          ORDER BY a.attnum`),
        ),
      first: (text, args) => db.all(bound(text, args))[0],
      run: (text, args) => void db.run(bound(text, args)),
    },
    topicMigrations,
  );
  const count = () =>
    db.all<{ count: bigint }>(sql`SELECT total_changes() AS count`)[0]?.count ??
    0n;

  return {
    apply,
    writes,
    /** Begin inside the transaction of a decision. What is returned gives the
     * payload for everything that the decision wrote from here on. */
    capture(partition: string) {
      const before = count();
      return (discarded = 0n) =>
        encode(
          partition,
          db.all<RowChange>(
            sql`SELECT table_name,before_row,after_row FROM recovery_changes ORDER BY serial`,
          ),
          count() - before - discarded,
        );
    },
  };
}
