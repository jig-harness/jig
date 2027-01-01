// Scope: the repair rounds of one pull request that the database already knows,
// with what ended the ones that never started.
import { sql } from "drizzle-orm/sql";
import type { DriveRound } from "../drives/round.ts";
import { type Queries, storedInteger } from "./connection.ts";
import { lacks } from "./item-facts.ts";
import { offerPayloadOf, parseStoredJson } from "./records.ts";
import { RELEASED_BEFORE_START } from "./unstarted.ts";

export interface EarlierRound {
  readonly attempt: number;
  readonly grantedAtMs: number;
  readonly round: DriveRound;
  readonly unrelatedChecks: readonly string[];
  readonly comparisonRefused: boolean;
  /** Pre-launch merge-tree confirmed the reported conflict is gone. */
  readonly conflictGone: boolean;
  /** A release before its agent started, so it was no round at all. */
  readonly releasedBeforeStart: boolean;
  /** Such a release because GitHub showed the pull held or closed. */
  readonly ineligible: boolean;
  /** Such a release because the agent's account had no budget left. The hosts
   * pass over the account until it has, which bounds these. */
  readonly unfunded: boolean;
}

function storedUnrelatedChecks(value: unknown): readonly string[] {
  const parsed = typeof value === "string" ? parseStoredJson(value) : value;
  return Array.isArray(parsed)
    ? parsed
        .filter(
          (name): name is string =>
            typeof name === "string" && name.length > 0 && name.length <= 128,
        )
        .slice(0, 64)
    : [];
}

export function earlierRounds(
  db: Queries,
  workId: string,
): readonly EarlierRound[] {
  if (lacks(db, workId, "attempt")) return [];
  return db
    .all<{
      attempt_no: bigint;
      granted_ms: bigint;
      round: string;
      moved: bigint | null;
      gone: bigint | null;
      unrelated: string | null;
      unstarted: bigint;
      ineligible: bigint;
      unfunded: bigint;
    }>(
      sql`SELECT r.attempt_no,a.granted_ms,json_extract(o.payload,'$.round') AS round,
        json_extract(a.proposal,'$.roundComparisonMoved') AS moved,
        json_extract(a.proposal,'$.roundConflictGone') AS gone,
        json_extract(a.proposal,'$.unrelatedChecks') AS unrelated,
        ${RELEASED_BEFORE_START} AS unstarted,
        (a.terminal='released:source-ineligible') AS ineligible,
        (a.terminal='released:runner-budget-exhausted') AS unfunded
        FROM attempt_recovery AS r
        JOIN attempt AS a ON a.p=r.p AND a.work_id=r.work_id AND a.attempt_no=r.attempt_no
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
        WHERE r.p='work' AND r.work_id=${workId} AND json_extract(${offerPayloadOf(workId)},'$.round') IS NOT NULL
        ORDER BY r.attempt_no`,
    )
    .map((row) => ({
      attempt: Number(row.attempt_no),
      grantedAtMs: storedInteger(row.granted_ms, "attempt.granted_ms"),
      round: parseStoredJson(row.round) as DriveRound,
      unrelatedChecks: storedUnrelatedChecks(row.unrelated),
      comparisonRefused: Number(row.moved) === 1,
      conflictGone: row.unstarted === 1n && Number(row.gone) === 1,
      releasedBeforeStart: row.unstarted === 1n,
      ineligible: row.unstarted === 1n && row.ineligible === 1n,
      unfunded: row.unstarted === 1n && row.unfunded === 1n,
    }));
}
