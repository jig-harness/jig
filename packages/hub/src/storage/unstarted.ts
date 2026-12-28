// Scope: whether an attempt was released before its agent started. The round
// limits, the host a round prefers and the Work row read it alike.
import { sql } from "drizzle-orm/sql";
import { FINISHED_ATTEMPT_SQL } from "./finished-attempt.ts";

const RELEASED = `a.terminal LIKE 'released:%' AND a.terminal NOT IN (${FINISHED_ATTEMPT_SQL})`;

/** Whether the attempt `a` is, or may still become, one that was released before
 * its agent started: it is open, or its launch may yet prove unused. */
export const MAY_PROVE_UNSTARTED = sql.raw(
  `(a.terminal IS NULL OR (${RELEASED}))`,
);

/** Whether the attempt `a` was released before its agent started: released
 * for any reason but finished work, with no launch that may have started. A
 * launch is known never to have started while it is a reservation that its
 * released attempt can no longer use, one that the runner refused outright,
 * an admission proven unused, or one a person resolved as absent; any other
 * may have started until reconciliation says otherwise. An open attempt is
 * none, so the value is never null. */
export const RELEASED_BEFORE_START = sql.raw(
  `(coalesce(${RELEASED}, 0)
    AND NOT EXISTS (
      SELECT 1 FROM effect AS e WHERE e.p=a.p AND e.work_id=a.work_id
        AND e.attempt_no=a.attempt_no AND e.effect_kind='launch'
        AND e.status NOT IN ('reserved','abandoned','definite-refusal')
        AND (e.status<>'confirmed-absent' OR json_extract(e.evidence,'$.unusedAdmission') IS NOT 1)
        AND (e.status<>'operator-resolved'
          OR json_extract(e.evidence,'$.operatorDecision.decision') IS NOT 'absent')
    ))`,
);
