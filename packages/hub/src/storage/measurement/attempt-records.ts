// Scope: every attempt of one work item as an export tells of it: its run
// record, and the machine it ran on, which the caller shows only to whoever may
// see that machine. Each attempt is read on its own: an item can have hundreds,
// and a damaged row must cost no more than itself.
import { SQLiteError } from "bun:sqlite";
import { sql } from "drizzle-orm/sql";
import {
  DamagedDatabase,
  HubStorageError,
  type Queries,
  readQuery,
  storedInteger,
} from "../connection.ts";
import { PostgresFailure } from "../postgres/failure.ts";
import { agentRunOf } from "../publication.ts";
import { boundaryReader, type MeasurementReader, sightOf } from "./boundary.ts";
import { runRecordReader, type RunRecord } from "./run-records.ts";

export interface AttemptRecord {
  readonly run: RunRecord;
  readonly hostId: string;
  /** How it ended, or null while it is open. */
  readonly terminal: string | null;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
}

/** One attempt by its number, which is read when it is asked for. */
export interface StoredAttempt {
  readonly attempt: number;
  readonly read: () => AttemptRecord;
}

type Refused = Extract<ReturnType<typeof sightOf>, { readonly ok: false }>;
/** The attempts of a work item in their order, or why the reader gets none of
 * any. */
export type AttemptRecordsRead =
  | Refused
  | { readonly of: (workId: string) => readonly StoredAttempt[] };

/** Whether a read failed on what a row holds, and not on the store. PostgreSQL
 * then reads nothing more in the same transaction. */
export function isDamagedRow(error: unknown): boolean {
  if (!(error instanceof HubStorageError) || error instanceof DamagedDatabase)
    return false;
  const { code, cause } = error;
  return (
    code === "invalid-database" ||
    cause instanceof TypeError ||
    (cause instanceof SQLiteError && cause.message === "malformed JSON") ||
    (cause instanceof PostgresFailure && cause.code.startsWith("22"))
  );
}

/** The grant is read again here, at the moment of the rows. */
export function attemptRecords(
  db: Queries,
  reader: MeasurementReader,
  nowMs: number,
): AttemptRecordsRead {
  const sight = readQuery(() => sightOf(db, reader, nowMs));
  if ("ok" in sight) return sight;
  return {
    of: (workId) => {
      const stored = readQuery(() =>
        db.all<{
          attempt_no: bigint;
          host_id: string;
          terminal: string | null;
        }>(
          sql`SELECT attempt_no,host_id,terminal FROM attempt WHERE p='work' AND work_id=${workId}`,
        ),
      );
      if (!stored.length) return [];
      // What was also offered on a repository that the reader does not see is
      // told of by no row, and so by no damage either.
      const inputs = readQuery(() =>
        boundaryReader(db).qualifiedInputs(workId),
      );
      if (sight.of(inputs) !== "visible") return [];
      const attempts = new Map(stored.map((row) => [row.attempt_no, row]));
      const runs = readQuery(() =>
        runRecordReader(db, sight, workId, nowMs, true),
      );
      return runs.rows
        .flatMap((row) => {
          const own = attempts.get(row.attempt_no);
          if (!own) return [];
          const attempt = storedInteger(row.attempt_no, "attempt number", 1);
          const read = () =>
            readQuery((): AttemptRecord => {
              const { startedAtMs, endedAtMs } =
                agentRunOf(db, workId, attempt) ?? {};
              return {
                run: runs.recordOf(row),
                hostId: own.host_id,
                terminal: own.terminal,
                ...(startedAtMs === undefined ? {} : { startedAtMs }),
                ...(endedAtMs === undefined ? {} : { endedAtMs }),
              };
            });
          return [{ attempt, read }];
        })
        .toSorted((a, b) => a.attempt - b.attempt);
    },
  };
}
