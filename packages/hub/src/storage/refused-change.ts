// Scope: why a recorded row can't be written to this database, in closed words
// that a log may carry. A release meets such a row when a newer one wrote it.
import { SQLiteError } from "bun:sqlite";
import { safeIdentifier } from "../core/redact.ts";
import { HubStorageError } from "./connection.ts";
import { PostgresFailure } from "./postgres/failure.ts";

export const CHANGE_PROBLEMS = [
  /** This release records no such table. */
  "unknown-kind",
  /** The row has a column that this schema lacks. */
  "unknown-column",
  /** The row lacks a column that this schema has. */
  "missing-column",
  /** A constraint of this schema refuses a value. */
  "refused-value",
  /** The row is written, but this release can't read what it says. */
  "unreadable-value",
  /** This database holds another row than the entry replaces or leaves. */
  "different-row",
  /** The row belongs to a partition that the entry may not change. */
  "other-partition",
  /** The entry isn't in the form of the recovery log. */
  "malformed",
] as const;
export type ChangeProblem = (typeof CHANGE_PROBLEMS)[number];

/** What kind of row an entry holds: its table, and for an event its family. */
export interface ChangeKind {
  readonly kind?: string;
  readonly family?: string;
}

/** The Hub writes tables and families from names in its own code, and the log's
 * digests are checked before an entry is read. A newer release's name isn't
 * known here, so no list can close this set. What isn't formed like a name, or
 * has the shape of a secret, is left out, because this reaches a log. */
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const named = (value: unknown) =>
  typeof value === "string" && NAME.test(value)
    ? (safeIdentifier(value) ?? undefined)
    : undefined;

export function changeKind(table: string, family?: unknown): ChangeKind {
  const kind = named(table);
  const event = table === "event_record" ? named(family) : undefined;
  return {
    ...(kind === undefined ? {} : { kind }),
    ...(event === undefined ? {} : { family: event }),
  };
}

export class RefusedChange extends HubStorageError {
  readonly problem: ChangeProblem;
  readonly of: ChangeKind;

  constructor(problem: ChangeProblem, of: ChangeKind = {}, cause?: unknown) {
    super("invalid-database", `invalid recovery row change: ${problem}`, {
      cause,
    });
    this.problem = problem;
    this.of = of;
  }
}

/** Whether the engine refused a value of the statement, which the same
 * statement would meet again. */
function refusesValue(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof SQLiteError)
      // SQLITE_CONSTRAINT and SQLITE_MISMATCH.
      return [19, 20].includes(current.errno & 0xff);
    // The classes of data exceptions and of integrity constraint violations.
    if (current instanceof PostgresFailure) return /^2[23]/.test(current.code);
    current = current.cause;
  }
  return false;
}

/** Run what writes or checks a row, and say of a refusal which kind it was. */
export function namingChange<T>(of: () => ChangeKind, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof RefusedChange)
      throw new RefusedChange(error.problem, of(), error.cause);
    if (refusesValue(error))
      throw new RefusedChange("refused-value", of(), error);
    throw error;
  }
}
