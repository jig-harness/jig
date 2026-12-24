// Scope: the one more repair round that a person asked for after the rounds of
// a pull request stopped. The request is a stored retry that names the commit
// and the newest attempt the person was shown, so another commit, the round
// itself or a later stop ends it. Where the rounds stopped because a wait
// expired, it starts that wait again.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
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

/** When a person last asked for exactly this round, unless somebody stopped the
 * work since. The release of such a stop alone starts nothing. */
export function askedOneMoreRoundAt(
  db: Queries,
  workId: string,
  roundId: string,
): number | undefined {
  const requests = db.all<{
    action: string;
    named: string | null;
    placed: number | null;
  }>(
    sql`SELECT action,json_extract(arguments,'$.args.expectedInboxId') AS named,
        CAST(json_extract(arguments,'$.recordedAtMs') AS REAL) AS placed
      FROM control_request WHERE p='work' AND target=${workId}
        AND action IN ('retry','stop')`,
  );
  const latest = (matches: (request: (typeof requests)[number]) => boolean) =>
    Math.max(
      -1,
      ...requests.filter(matches).map(({ placed }) => Number(placed ?? 0)),
    );
  const askedAtMs = latest(
    ({ action, named }) => action === "retry" && named === roundId,
  );
  return askedAtMs > latest(({ action }) => action === "stop")
    ? askedAtMs
    : undefined;
}

/** When the waits that a person started again end, so Work and Inbox wake for
 * them. The target of a pull request's order names its partition and item. */
export function askedRoundDeadlinesAfter(fromMs: number, waitMs: number) {
  const askedAt = sql`CAST(json_extract(r.arguments,'$.recordedAtMs') AS INTEGER)`;
  return sql`
    SELECT json_extract(o.target,'$[0]') AS partition,json_extract(o.target,'$[1]') AS item,
      ${askedAt}+${waitMs} AS at
    FROM control_request AS r JOIN work_order AS o ON o.p=r.p AND o.work_id=r.target
    WHERE r.p='work' AND r.action='retry' AND r.target LIKE 'pull:%'
      AND json_extract(r.arguments,'$.args.expectedInboxId') LIKE ${`${PREFIX}:%`}
      AND ${askedAt}>${fromMs - waitMs}`;
}
