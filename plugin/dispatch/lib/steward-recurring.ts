/** A steward recovery repeated in a week proposes replacing judgment with a checked rule. */
import type { Database } from "bun:sqlite";
import type { RecurringClass } from "./dashboard-contract.ts";

/** One pull request a spent weekly cap refused a flake re-drive for, and the head the proposal named; `null` when its run's digest does not say. */
export interface CappedRedrive {
  target: string;
  head: string | null;
}

/** A steward recurrence; the weekly cap's names the refused proposals. */
export type StewardRecurrence = RecurringClass & {
  capped?: CappedRedrive[];
};

/** The most refused proposals a cap finding names one by one. */
const CAPPED_LISTED = 5;

/** The newest proposals the cap refused in the week, each with the head its run's digest names for its pull request. */
function cappedRedrives(
  db: Database,
  repo: string,
  nowMs: number,
): CappedRedrive[] {
  return db
    .query(`SELECT json_extract(r.value, '$.target') AS target, (
        SELECT json_extract(d.value, '$.stewardRedrive.change')
        FROM json_each(s.digest, '$.drives') d
        WHERE 'PR #' || json_extract(d.value, '$.number') = json_extract(r.value, '$.target')
        LIMIT 1
      ) AS head
      FROM steward_records r LEFT JOIN steward_runs s ON s.id = r.run
      WHERE r.repo = ? AND json_extract(r.value, '$.kind') = 'redrive'
        AND r.effect = 'redrive-cap' AND r.effect_at_ms > ? AND r.effect_at_ms <= ?
      ORDER BY r.effect_at_ms DESC, r.id DESC LIMIT ?`)
    .all(repo, nowMs - 7 * 86_400_000, nowMs, CAPPED_LISTED) as CappedRedrive[];
}

export function stewardRecurrences(
  db: Database,
  repo: string,
  nowMs: number,
): StewardRecurrence[] {
  const rows = db
    .query(`SELECT json_extract(r.value, '$.class') AS class, COUNT(*) AS n
    FROM steward_records r JOIN steward_runs s ON s.id = r.run
    WHERE r.repo = ? AND r.effect IS NOT NULL AND r.effect != 'refused' AND json_extract(r.value, '$.kind') = 'rearm'
      AND r.effect_at_ms > ? AND r.effect_at_ms <= ? GROUP BY class HAVING COUNT(*) >= 3`)
    .all(repo, nowMs - 7 * 86_400_000, nowMs) as Array<{
    class: string;
    n: number;
  }>;
  const recoveries = rows.map((r) => ({
    repo,
    stage: "steward",
    class: r.class,
    rows: r.n,
    nights: [],
  }));
  const cap = db
    .query(`SELECT COUNT(*) AS n FROM steward_records
      WHERE repo = ? AND json_extract(value, '$.kind') = 'redrive'
        AND effect = 'redrive-cap' AND effect_at_ms > ? AND effect_at_ms <= ?`)
    .get(repo, nowMs - 7 * 86_400_000, nowMs) as { n: number };
  const retries = db
    .query(`SELECT COUNT(*) AS n FROM steward_records
      WHERE repo = ? AND json_extract(value, '$.kind') = 'retry-followup'
        AND effect = 'retry-followup-cap' AND effect_at_ms > ? AND effect_at_ms <= ?`)
    .get(repo, nowMs - 7 * 86_400_000, nowMs) as { n: number };
  const recurring: StewardRecurrence[] = recoveries;
  if (cap.n > 0)
    recurring.push({
      repo,
      stage: "steward",
      class: "redrive-weekly-cap",
      rows: cap.n,
      nights: [],
      capped: cappedRedrives(db, repo, nowMs),
    });
  if (retries.n > 0)
    recurring.push({
      repo,
      stage: "steward",
      class: "retry-followup-weekly-cap",
      rows: retries.n,
      nights: [],
    });
  return recurring;
}
