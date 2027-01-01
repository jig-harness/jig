// Scope: the one more repair round that a person asked for after the rounds of
// a pull request stopped. The request is a stored retry that names the commit
// and the newest attempt the person was shown, so another commit, the start of
// the round or a later stop ends it. A round released before its agent started
// leaves it standing. The round waits for a read that began after
// the request. Where the rounds stopped because a wait expired, the request
// starts that wait again.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { once } from "./item-facts.ts";
import { horizons } from "./measurement/periods.ts";
import { jsonOrNone } from "./records.ts";
import type { SourceItemRef } from "./source-model.ts";
import { MAY_PROVE_UNSTARTED } from "./unstarted.ts";
import { inboxSubjectId } from "./work-id.ts";

const PREFIX = "one-more-round";

/** What a request for one more round names. */
export const oneMoreRoundId = (
  workId: string,
  headSha: string,
  newestAttempt: number,
): string => inboxSubjectId(PREFIX, `${workId}:${headSha}:${newestAttempt}`);

export const asksOneMoreRound = (named: unknown): named is string =>
  typeof named === "string" && named.startsWith(`${PREFIX}:`);

const namedIn = (body: SQL) =>
  sql`json_extract(${body},'$.args.expectedInboxId')`;
const asksRoundIn = (body: SQL) => sql`r.p='work' AND r.action='retry'
  AND r.target LIKE 'pull:%' AND ${namedIn(body)} LIKE ${`${PREFIX}:%`}`;
const named = namedIn(sql`r.arguments`);
const asksRound = asksRoundIn(sql`r.arguments`);
/** A request for one more round that no stop has ended. */
const standing = sql`${asksRound} AND r.disposition IS NULL`;

/** When a person last asked for one of these rounds. Another head that the Hub
 * saw since then ends the request for good, and so does the end of the pull
 * request, also when the same commit or the pull request comes back. The reads
 * that say so are kept for a time, and a request ends before the first goes. */
export function askedOneMoreRoundAt(
  db: Queries,
  { partition, item }: SourceItemRef,
  workId: string,
  headSha: string,
  roundIds: readonly string[],
  nowMs: number,
): number | undefined {
  const placed = first<{ placed: bigint | null }>(
    db,
    sql`SELECT max(CAST(json_extract(r.arguments,'$.recordedAtMs') AS INTEGER)) AS placed
      FROM control_request AS r
      WHERE ${standing} AND r.target=${workId} AND ${named} IN
        (SELECT value FROM json_each(${JSON.stringify(roundIds)}))`,
  )?.placed;
  if (placed === null || placed === undefined) return undefined;
  const askedAtMs = storedInteger(placed, "one more round request time");
  if (askedAtMs < horizons(nowMs).evidenceMs) return undefined;
  const ended = first(
    db,
    sql`SELECT 1 FROM head_change AS c
      WHERE c.p=${partition} AND c.binding=${item} AND c.observed_ms>=${askedAtMs}
        AND (c.head<>${headSha} OR c.state IN ('closed','merged')) LIMIT 1`,
  );
  return ended ? undefined : askedAtMs;
}

/** The newest request for one more round of a pull request. */
interface AskedRound {
  /** What it names: the commit and the newest attempt shown then. */
  readonly named: string;
  readonly attempt: number;
  readonly atMs: number;
  /** A stop ended it. */
  readonly isStopped: boolean;
}

/** The newest of them after `sinceMs`. A pinned reader reads those of every
 * pull request at once, so it leaves out what is too old to be shown. */
export const newestAskedRound = (
  db: Queries,
  workId: string,
  sinceMs: number,
): AskedRound | undefined =>
  once(
    db,
    ["asked-rounds"],
    () =>
      new Map(
        db
          .all<{
            work: string;
            named: string;
            attempt: bigint | null;
            at: bigint;
            stopped: bigint;
          }>(
            sql`SELECT r.target AS work,${named} AS named,
                CAST(json_extract(r.arguments,'$.attempt') AS INTEGER) AS attempt,
                CAST(json_extract(r.arguments,'$.recordedAtMs') AS INTEGER) AS at,
                r.disposition IS NOT NULL AS stopped
              FROM control_request AS r WHERE ${asksRound}
                AND CAST(json_extract(r.arguments,'$.recordedAtMs') AS INTEGER)>${sinceMs}
              ${db.pinned ? sql`` : sql`AND r.target=${workId}`} ORDER BY at,r.request_id`,
          )
          .map(({ work, named, attempt, at, stopped }) => [
            work,
            {
              named,
              attempt: Number(attempt ?? 0),
              atMs: storedInteger(at, "one more round request time"),
              isStopped: Number(stopped) === 1,
            },
          ]),
      ),
  ).get(workId);

/** Where the one more round stands that a person asked for: it runs or ended,
 * what it waits for first, or what came before it. With `waits` the decision
 * says what it waits for. With `unstarted` it ended, and only another request
 * starts one. */
export interface AskedRoundView {
  readonly atMs: number;
  readonly state:
    | "started"
    | "ended"
    | "read"
    | "machine"
    | "other-attempt"
    | "held"
    | "waits"
    | "not-needed"
    | "new-commit"
    | "unstarted"
    | "stopped";
}

/** End each request that a stop now in force reaches, whoever placed it and
 * whatever it is aimed at. The release of that stop brings none back, also when
 * an attempt that runs now turns out never to have started its agent. */
export function endStoppedRounds(tx: Queries): void {
  const asked = tx.all<{ id: string; work: string; aim: string }>(
    sql`SELECT r.request_id AS id,r.target AS work,o.target AS aim
      FROM control_request AS r JOIN work_order AS o ON o.p=r.p AND o.work_id=r.target
      WHERE ${standing} AND NOT EXISTS (SELECT 1 FROM attempt AS a
        WHERE a.p='work' AND a.work_id=r.target
          AND a.attempt_no>json_extract(r.arguments,'$.attempt')
          AND NOT ${MAY_PROVE_UNSTARTED})`,
  );
  for (const { id, work, aim } of asked)
    if (blockingControls(tx, work, aim).includes("stop"))
      tx.run(sql`UPDATE control_request SET disposition='superseded',revision=revision+1
        WHERE p='work' AND request_id=${id}`);
}

/** When the waits that a person started again end, so Work and Inbox wake for
 * them. The target of a pull request's order names its partition and item. */
export function askedRoundDeadlinesAfter(fromMs: number, waitMs: number) {
  const body = jsonOrNone(sql`r.arguments`);
  const askedAt = sql`CAST(json_extract(${body},'$.recordedAtMs') AS INTEGER)`;
  return sql`
    SELECT CAST(json_extract(o.target,'$[0]') AS TEXT) AS partition,
      CAST(json_extract(o.target,'$[1]') AS TEXT) AS item,
      ${askedAt}+${waitMs} AS at
    FROM control_request AS r JOIN work_order AS o ON o.p=r.p AND o.work_id=r.target
    WHERE ${asksRoundIn(body)} AND r.disposition IS NULL
      AND ${askedAt}>${fromMs - waitMs}`;
}
