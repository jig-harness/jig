// Scope: made-up rows of the kinds that the Hub keeps of runs, claims, waits and
// answers, as the tests of their removal write and read them. Only their place,
// binding, time and body decide.
import type { Fixture } from "./hub-storage-recovery-fixture.ts";

type Database = Pick<Fixture, "db">;

export interface KeptRow {
  readonly family: string;
  readonly entity: string;
  readonly atMs: number;
  readonly p?: string;
  readonly revision?: number;
  readonly binding?: string;
  readonly body?: object | string;
}

/** A run's row with one report for each of these times. */
export const runBody = (...times: readonly number[]) => ({
  version: 1,
  reports: times.map((atMs, n) => ({
    kind: n === 0 ? "terminal" : "proposal",
    run: n + 1,
    atMs,
  })),
});

export function put({ db }: Database, given: readonly KeptRow[]) {
  for (const row of given) {
    const { body = { version: 1 } } = row;
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        VALUES (?,?,?,?,?,?,?)`,
      [
        row.p ?? "work",
        row.family,
        row.entity,
        row.revision ?? 1,
        row.binding ?? '["repository"]',
        row.atMs,
        typeof body === "string" ? body : JSON.stringify(body),
      ],
    );
  }
}

/** What is kept of these kinds, as `family entity revision`. */
export const names = (
  { db }: Database,
  families: readonly string[] = [
    "claim-facts",
    "ended-wait",
    "review-answers",
    "run-record",
  ],
): readonly string[] =>
  db
    .query<{ family: string; entity: string; revision: number }, []>(
      "SELECT family,entity,revision FROM event_record",
    )
    .all()
    .filter(({ family }) => families.includes(family))
    .map(({ family, entity, revision }) => `${family} ${entity} ${revision}`)
    .sort();

/** Say that an attempt opened a pull request of the forge. */
export const opened = (
  { db }: Database,
  workId: string,
  attempt: number,
  number: number,
) =>
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',?,?,?,?,'forge.write',?,'digest',200,'confirmed-applied',?,150)`,
    [
      `opened-${workId}-${attempt}-${number}`,
      workId,
      attempt,
      `${attempt}${number}`.padStart(32, workId.at(-1) === "1" ? "1" : "2"),
      JSON.stringify({ action: "pr-open", repo: "owner/repository" }),
      JSON.stringify({ appliedProof: { forgeRecordId: String(number) } }),
    ],
  );
