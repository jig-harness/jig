// Scope: whether an attempt ended before its agent started. The round limits,
// the host a round prefers and the Work row read it alike.
import { sql } from "drizzle-orm/sql";

const RELEASED =
  "a.terminal LIKE 'released:%' AND a.terminal<>'released:completed'";

/** The end of an attempt whose account the Hub or its provider refused before
 * the launch. */
export const UNFUNDED = "released:runner-budget-exhausted";

/** A repair round that its host refused because its comparison moved. When no
 * launch or publication effect of the attempt may have started, it did no work
 * either. */
const REFUSED_MOVED =
  "a.terminal='failed' AND (json_extract(a.proposal,'$.roundComparisonMoved') IS 1 OR json_extract(a.proposal,'$.roundConflictGone') IS 1)";

const UNSTARTED_END = `(${RELEASED}) OR (${REFUSED_MOVED})`;

/** Whether the attempt `a` is, or may still become, one that ended before its
 * agent started: it is open, or its launch may yet prove unused. */
export const MAY_PROVE_UNSTARTED = sql.raw(
  `(a.terminal IS NULL OR ${UNSTARTED_END})`,
);

/** Whether the attempt `a` ended before its agent started: released for any
 * reason but finished work, or failed because its round comparison moved, with
 * no launch or publication effect that may have started. Pre-launch tracker
 * claims on issue pickups (`tracker.write`) are excluded. An effect is known
 * never to have started while it is a reservation that its ended attempt can
 * no longer use, one that the runner refused outright, an admission proven
 * unused, or one a person resolved as absent; any other may have started until
 * reconciliation says otherwise. An open attempt is none, so the value is
 * never null. */
export const RELEASED_BEFORE_START = sql.raw(
  `(coalesce(${UNSTARTED_END}, 0)
    AND NOT EXISTS (
      SELECT 1 FROM effect AS e WHERE e.p=a.p AND e.work_id=a.work_id
        AND e.attempt_no=a.attempt_no AND e.effect_kind<>'tracker.write'
        AND e.status NOT IN ('reserved','abandoned','definite-refusal')
        AND (e.status<>'confirmed-absent' OR json_extract(e.evidence,'$.unusedAdmission') IS NOT 1)
        AND (e.status<>'operator-resolved'
          OR json_extract(e.evidence,'$.operatorDecision.decision') IS NOT 'absent')
    ))`,
);
