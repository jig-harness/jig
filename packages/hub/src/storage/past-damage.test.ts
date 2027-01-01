// Scope: the line between a damaged record and every other failure, by what the
// databases really say, and what the log hears of a damaged item.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createBoundedLogger } from "../core/logger.ts";
import {
  logUnreadableWork,
  UNREADABLE_WORK_EVENTS,
} from "../program/unreadable-work-log.ts";
import {
  DamagedDatabase,
  ForeignInstance,
  HubStorageError,
  storageFailure,
} from "./connection.ts";
import {
  DamagedSharedRecord,
  damageReport,
  isUnreadableRecord,
} from "./past-damage.ts";
import { PostgresFailure } from "./postgres/failure.ts";

/** What SQLite itself says of the last of these statements. */
function refusal(...statements: readonly string[]): unknown {
  using db = new Database(":memory:");
  try {
    for (const statement of statements) db.query(statement).all();
  } catch (error) {
    return error;
  }
  throw new Error("SQLite ran it");
}

const NO_JSON = "invalid input syntax for type json";
const full = () =>
  refusal(
    "CREATE TABLE filled(x)",
    "PRAGMA max_page_count=2",
    "INSERT INTO filled VALUES (zeroblob(100000))",
  );

test("a record is damaged when its text is no JSON or says what none can", () => {
  for (const cause of [
    refusal("SELECT json_extract('{x','$.a')"),
    new PostgresFailure("22P02", NO_JSON),
    // The same in German, as a server may be set to answer.
    new PostgresFailure("22P02", "ungültige Eingabesyntax für Typ json"),
    new PostgresFailure("22P05", "unsupported Unicode escape sequence"),
    new HubStorageError("invalid-database", "invalid stored Hub item presence"),
  ])
    expect(isUnreadableRecord(storageFailure(cause))).toBe(true);
});

test("a failure of the store or of the program is no damaged record", () => {
  expect(full()).toMatchObject({ errno: 13 });
  const malformed = storageFailure(refusal("SELECT json_extract('{x','$.a')"));
  for (const cause of [
    full(),
    refusal("SELECT * FROM effect"),
    refusal("SELECT json_extract('{}','a')"),
    ...["lost", "deadline", "53100", "57014", "58030", "XX001", "25P02"].map(
      (code) => new PostgresFailure(code, NO_JSON),
    ),
    // A type other than JSON refused a text: a query is wrong, not a record.
    new PostgresFailure("22P02", 'invalid input syntax for type bigint: "x"'),
    new PostgresFailure("22P02", 'invalid input value for enum kind: "x"'),
    new DamagedDatabase("database disk image is malformed"),
    new ForeignInstance(),
    new DamagedSharedRecord(malformed),
    new HubStorageError("storage-error", "malformed JSON"),
    new TypeError("a mistake in the program"),
    new DOMException("The time is over", "TimeoutError"),
  ])
    expect(isUnreadableRecord(storageFailure(cause))).toBe(false);
  // A bare error is not judged before the storage has named it.
  expect(isUnreadableRecord(new TypeError("a mistake"))).toBe(false);
});

test("the log names a damaged item and its attempt once an hour, and nothing it holds", async () => {
  const lines: unknown[] = [];
  const logger = createBoundedLogger({
    clock: createSystemClock(),
    writer: {
      write: async (batch) =>
        void lines.push(
          ...batch.map(({ level, event, fields }) => [level, event, fields]),
        ),
    },
    events: UNREADABLE_WORK_EVENTS,
  });
  let nowMs = 0;
  const report = damageReport(logUnreadableWork(logger), () => nowMs);
  const told = async (...found: { workId: string; attempt?: number }[]) => {
    report({ found: new Map(found.map((one) => [one.workId, one])) });
    await logger.idle();
    return lines.splice(0);
  };
  const line = (fields: object) => ["error", "hub.work-unreadable", fields];
  const first = { workId: "issue:github.com:1001:1", attempt: 2 };
  const second = { workId: "issue:github.com:1001:2" };
  expect(await told(first, second)).toEqual([line(first), line(second)]);
  nowMs = 3_599_999;
  expect(await told(first, second)).toEqual([]);
  // Another attempt is news.
  expect(await told({ ...first, attempt: 3 })).toEqual([
    line({ ...first, attempt: 3 }),
  ]);
  nowMs = 3_600_000;
  expect(await told(first)).toEqual([line(first)]);
});

test("more than a thousand damaged items are each named once an hour", () => {
  let nowMs = 0;
  let lines = 0;
  const report = damageReport(
    () => lines++,
    () => nowMs,
  );
  const read = (from: number, to: number) => {
    lines = 0;
    const ids = Array.from({ length: to - from }, (_, n) => `w${from + n}`);
    report({ found: new Map(ids.map((workId) => [workId, { workId }])) });
    return lines;
  };
  expect([read(0, 1_500), read(0, 1_500), read(0, 1_500)]).toEqual([
    1_500, 0, 0,
  ]);
  nowMs = 1_800_000;
  // Another one is news, and makes none of the others so.
  expect([read(0, 1_501), read(0, 1_501)]).toEqual([1, 0]);
  nowMs = 3_600_000;
  expect([read(0, 1_501), read(0, 1_501)]).toEqual([1_500, 0]);
});
