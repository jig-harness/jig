// Scope: the acknowledged factory assignment an interrupted idle pickup can reuse.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";

/** An assignment is reusable only after its attempt ends without a launch
 * that may have started. The caller must independently verify it at GitHub. */
export function idleFillAssignmentRevision(
  tx: Queries,
  workId: string,
  assignee: string,
  beforeAttempt = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const prior = first<{ revision: bigint }>(
    tx,
    sql`SELECT json_extract(e.evidence,'$.appliedProof.trackerRevision') AS revision
      FROM effect e JOIN attempt a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
      WHERE e.p='work' AND e.work_id=${workId} AND e.attempt_no<${beforeAttempt}
        AND a.terminal IS NOT NULL AND e.effect_kind='tracker.write' AND e.status='confirmed-applied'
        AND json_extract(e.target_body,'$.sourceInstanceId')='github.com'
        AND json_extract(e.target_body,'$.action')='assign'
        AND json_extract(e.target_body,'$.assignee')=${assignee}
        AND json_extract(e.evidence,'$.appliedProof.githubAssignmentAcknowledged')=1
        AND NOT EXISTS (
          SELECT 1 FROM effect launched
          WHERE launched.p=e.p AND launched.work_id=e.work_id AND launched.attempt_no>=e.attempt_no
            AND launched.effect_kind='launch' AND launched.consumed_ms IS NOT NULL
            AND (launched.status<>'definite-refusal' OR
              COALESCE(json_extract(launched.evidence,'$.refusalProof.kind'),'')<>'launch-spawn-failed')
        )
      ORDER BY e.attempt_no DESC,e.consumed_ms DESC LIMIT 1`,
  );
  return (
    prior && storedInteger(prior.revision, "idle pickup assignment revision")
  );
}
