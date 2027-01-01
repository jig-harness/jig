// Scope: when a list is read a second time, past damaged items, and what that
// read has found. A first read is always strict. Only one that a stored record
// ended is made again, by a reader that carries this mark. No other reader has
// it, so everything else that reads the same rows refuses a damaged one.
import { SQLiteError } from "bun:sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { dropped } from "../../../../plugin/shared/dropped.ts";
import {
  DamagedDatabase,
  ForeignInstance,
  HubStorageError,
  type Queries,
  storageFailure,
} from "./connection.ts";
import { PostgresFailure } from "./postgres/failure.ts";

/** A damaged record that many items share, such as a repository's policy. No
 * item is the damaged one, so the whole read ends, as a strict one does. */
export class DamagedSharedRecord extends HubStorageError {
  constructor(cause: HubStorageError) {
    super(cause.code, cause.message, { cause });
  }
}

/** PostgreSQL says 22P05 only of JSON that holds what no text can. 22P02 it says
 * of any text that a type refuses, and in every language it names the type: of
 * another one than JSON it is a mistake in a query. */
const saysNoJson = (cause: unknown) =>
  (cause instanceof SQLiteError && cause.message === "malformed JSON") ||
  (cause instanceof PostgresFailure &&
    (cause.code === "22P05" ||
      (cause.code === "22P02" && /\bjsonb?\b/.test(cause.message))));

/** The line between a damaged record and every other failure: the Hub's own
 * decoder refused what a record says, or the database says that its text is no
 * JSON. A full or failing disk, a damaged file, a lost connection, a time limit
 * and a mistake of the program are none of that. */
export function isUnreadableRecord(error: unknown): boolean {
  if (
    !(error instanceof HubStorageError) ||
    error instanceof DamagedDatabase ||
    error instanceof DamagedSharedRecord ||
    error instanceof ForeignInstance
  )
    return false;
  return error.code === "invalid-database" || saysNoJson(error.cause);
}

/** What the Hub's log says of a damaged item. */
export interface UnreadableWork {
  readonly workId: string;
  /** Its newest attempt, or the damaged one where that is another. */
  readonly attempt?: number;
}

export interface PastDamage {
  /** The damaged items met so far, by work ID. */
  readonly found: Map<string, UnreadableWork>;
  /** Those of them that no list can show, because it can't be told what they are
   * or at which revision. */
  readonly unlisted: Set<string>;
}

const PAST_DAMAGE = "past-damage";

/** Set only in a reader that goes past damaged items. */
export const pastDamage = (db: Queries): PastDamage | undefined =>
  db.pinned?.get(PAST_DAMAGE) as PastDamage | undefined;

export const markPastDamage = (
  pinned: NonNullable<Queries["pinned"]>,
): PastDamage => {
  const past: PastDamage = { found: new Map(), unlisted: new Set() };
  pinned.set(PAST_DAMAGE, past);
  return past;
};

/** PostgreSQL refuses every later statement of a transaction in which one
 * failed, so each try can be undone alone. */
const begin = (db: Queries) => db.run(sql`SAVEPOINT past_damage`);
const keep = (db: Queries) => db.run(sql`RELEASE SAVEPOINT past_damage`);

/** Go back to where the try began. Only a damaged record is passed: every other
 * failure ends the read. */
function undo(db: Queries, error: unknown) {
  if (!isUnreadableRecord(storageFailure(error))) throw error;
  db.run(sql`ROLLBACK TO SAVEPOINT past_damage`);
  keep(db);
  dropped(error, "the item stands as one that can't be read");
}

/** Read records of one item, or give `instead` where one is damaged. A reader
 * without the mark reads as it always did. */
export function tried<T>(db: Queries, read: () => T, instead: () => T): T {
  if (!pastDamage(db)) return read();
  begin(db);
  try {
    const found = read();
    keep(db);
    return found;
  } catch (error) {
    undo(db, error);
  }
  return instead();
}

/** Read records of many items at once. Where one is damaged, halves are read
 * until it is alone, and it gives `instead`. */
export function triedEach<T>(
  db: Queries,
  ids: readonly string[],
  read: (ids: readonly string[]) => readonly T[],
  instead: (id: string) => readonly T[] = () => [],
): readonly T[] {
  return tried(
    db,
    () => read(ids),
    () => {
      if (ids.length < 2) return ids.flatMap(instead);
      const half = Math.ceil(ids.length / 2);
      return [ids.slice(0, half), ids.slice(half)].flatMap((some) =>
        triedEach(db, some, read, instead),
      );
    },
  );
}

/** Decode a value that is read already, or give nothing where it is damaged. */
export function readable<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!isUnreadableRecord(error)) throw error;
    dropped(error, "what has it stands without this value");
    return undefined;
  }
}

/** The offers of all work, for a condition on what they hold. A damaged one
 * counts as a dispatch that a person asked for, so past damage its work is
 * rather shown than left out. */
export const offersIn = (db: Queries): SQL =>
  pastDamage(db)
    ? sql`(SELECT p,offer_id,work_id,evaluation,status,expires_ms,
        CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS payload FROM offer)`
    : sql`offer`;

/** Read what is not of one item, inside a read of one. */
export function sharedRead<T>(db: Queries, read: () => T): T {
  if (!pastDamage(db)) return read();
  try {
    return read();
  } catch (error) {
    const failure = storageFailure(error);
    throw isUnreadableRecord(failure)
      ? new DamagedSharedRecord(failure)
      : error;
  }
}

/** Whether a read in steps came to its end without a damaged record. */
export function* triedInSteps(
  db: Queries,
  steps: Generator<void, void>,
): Generator<void, boolean> {
  begin(db);
  try {
    yield* steps;
    keep(db);
    return true;
  } catch (error) {
    undo(db, error);
    return false;
  }
}

const TOLD_AGAIN_MS = 60 * 60 * 1_000;

/** Tell the log of each damaged item, and of the same one once an hour. What is
 * kept for that is one time for each item told of within the hour. */
export function damageReport(
  tell: ((found: UnreadableWork) => void) | undefined,
  now: () => number = () => performance.now(),
) {
  const told = new Map<string, number>();
  return ({ found }: Pick<PastDamage, "found">) => {
    for (const [key, last] of told)
      if (now() - last >= TOLD_AGAIN_MS) told.delete(key);
    for (const one of found.values()) {
      const key = JSON.stringify([one.workId, one.attempt]);
      if (told.has(key)) continue;
      told.set(key, now());
      tell?.(one);
    }
  };
}
