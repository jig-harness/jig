// Scope: reports on runs, and the row that the Hub keeps for each attempt, as a
// test of the kept runs says and reads them.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { isRecord } from "../../lib/record.ts";
import { databaseAt } from "./hub-storage-fixture.ts";
import { rows } from "./hub-claim-facts-fixture.ts";
import {
  ALPHA,
  type Delivery,
  helpersOf,
  lineOf,
  type MeasuredHub,
  NOON,
  runOf,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { type Fixture, open } from "./hub-storage-recovery-fixture.ts";

export type Report = NonNullable<Parameters<MeasuredHub["report"]>[1]>;
type Database = Pick<Fixture, "db">;

/** Two models by their providers' names. */
export const OPUS = "claude-opus-5-6";
export const GPT = "gpt-6.2-sol";

export const counts = (...lines: Parameters<typeof lineOf>[0][]) =>
  usageOf(...lines.map((line) => lineOf({ model: OPUS, ...line })));

/** The run that a host names by the lease of the attempt. */
export const ownRun = (
  { leaseId }: Delivery = ALPHA,
  rest: Parameters<typeof runOf>[1] = {},
) => runOf(`run:${leaseId}`, { stage: "review.respond", ...rest });

/** What a host says at the end of its run, and what the row keeps of it. */
export const terminal = (
  work: Delivery = ALPHA,
  rest: Partial<Report> = {},
): Report => ({
  usage: { ...counts({}), modelCalls: 7 },
  runEvidence: ownRun(work),
  ...rest,
});
export const proposal = (
  work: Delivery = ALPHA,
  rest: Partial<Report> = {},
): Report => ({
  resultKind: "proposal",
  runEvidence: ownRun(work),
  ...rest,
});
export const SAID = {
  kind: "terminal",
  run: 1,
  atMs: NOON,
  outcome: "completed",
  stage: "review.respond",
  billing: "metered",
  calls: 7,
  tokens: { [OPUS]: [100, 10, null, null, null] },
};
export const PROPOSED = {
  kind: "proposal",
  run: 1,
  atMs: NOON,
  outcome: "proposed",
  stage: "review.respond",
  billing: "metered",
};

/** One started attempt for each case, all on work of ALPHA's repository, so that
 * cases which do not touch each other need one Hub. */
export async function startedCases<Case>(
  m: Pick<MeasuredHub, "startAttempt">,
  cases: readonly Case[],
): Promise<(readonly [Delivery, Case])[]> {
  const started: [Delivery, Case][] = [];
  for (const [n, one] of cases.entries()) {
    const work = {
      ...ALPHA,
      workId: `case-${n}`,
      leaseId: (n + 1).toString(16).padStart(32, "0"),
    };
    await m.startAttempt(work, 1, [ALPHA.issue]);
    started.push([work, one]);
  }
  return started;
}

/** Say what a run did, and that the Hub took it in. */
export const say = async (
  m: Pick<MeasuredHub, "report">,
  report: Report,
  work: Delivery = ALPHA,
) => expect(await m.report(work, report)).toMatchObject({ ok: true });

/** The kept rows, with the names in their binding. */
export const kept = (f: Database) => rows(f as Fixture, "run-record");
/** The row of one work order, without where it lies. */
export const rowOf = (f: Database, { workId } = ALPHA) =>
  kept(f).find(({ entity }) => entity === workId);
export const bodyOf = (f: Database, work?: Delivery) => rowOf(f, work)?.body;
/** What an attempt's row says of its runs. */
export const reportsOf = (f: Database, work?: Delivery) =>
  bodyOf(f, work)?.reports;

/** An older Hub keeps no such row, of any work or of one. */
export const forgetRows = ({ db }: Database, { workId } = { workId: "%" }) =>
  db.run(
    "DELETE FROM event_record WHERE family='run-record' AND entity LIKE ?",
    [workId],
  );

export const replaceBody = ({ db }: Database, body: string) =>
  db.run("UPDATE event_record SET body=? WHERE family='run-record'", [body]);

/** The same Hub again, or a copy of its database at another path. */
export async function reopened(
  f: Fixture,
  m: MeasuredHub,
  databasePath?: string,
) {
  const { fence } = m.hub;
  await m.hub.stop();
  const at = databasePath ? { ...f, config: { ...f.config, databasePath } } : f;
  return helpersOf(
    await open(at, {
      expectedFence: fence,
      now: () => m.clock.ms,
      ...(databasePath ? { reason: "restore" as const } : {}),
    }),
    m.clock,
  );
}

export const copyAt = (path: string) => databaseAt(path, { readonly: true });

/** A later moment, at which a repository is purged and upkeep has ended. */
export async function purge(
  m: MeasuredHub,
  repositoryId = "other",
  laterMs = 1,
) {
  m.clock.ms += laterMs;
  expect(
    await m.hub.purgeMeasurements({
      repositoryId,
      repoId: `owner/${repositoryId}`,
    }),
  ).toMatchObject({ ok: true });
  await m.settle();
}

/** Say that this work was offered on these items too. */
export function offeredAlso(
  { db }: Database,
  inputs: readonly object[],
  { workId }: Pick<Delivery, "workId">,
) {
  const offer = db
    .query<{ payload: string }, [string]>(
      "SELECT payload FROM offer WHERE work_id=?",
    )
    .get(workId);
  const payload: unknown = JSON.parse(offer?.payload ?? "");
  assert(isRecord(payload) && Array.isArray(payload.inputs), "no inputs");
  payload.inputs.push(...inputs);
  db.run("UPDATE offer SET payload=? WHERE work_id=?", [
    JSON.stringify(payload),
    workId,
  ]);
}
/** An item whose repository nobody knows. */
export const NOBODYS = { partition: "tracker:tracker", target: "nobody" };
