import type { Outcome } from "../../shared/outcome.ts";
import type { BaseSQLiteDatabase } from "../../shared/vendor/drizzle.mjs";
import type { StorageOperation } from "../core/storage.ts";

/** A synchronous SQLite database through Drizzle, as every adapter opens one. */
export type HubDatabase = BaseSQLiteDatabase<"sync", unknown>;

/** A statement prepared to be sent: its SQL and parameters, for a query plan. */
export interface PreparedStatement {
  getQuery(): { sql: string; params: unknown[] };
}

/** An operation's statements, prepared, and how to send them for its result. */
export interface Prepared<Result> {
  readonly statements: readonly PreparedStatement[];
  /** Sends the statements, synchronously, and reads the result. */
  run(): Result;
}

/** One operation's implementation: prepares its statements for one partition and input. */
export interface Implementation<Input, Result> {
  readonly op: StorageOperation<Input, Result>;
  prepare(
    db: HubDatabase,
    partition: string,
    input: Input,
  ): Outcome<Prepared<Result>, "refused">;
}

export function implement<Input, Result>(
  op: StorageOperation<Input, Result>,
  prepare: Implementation<Input, Result>["prepare"],
): Implementation<Input, Result> {
  return { op, prepare };
}
