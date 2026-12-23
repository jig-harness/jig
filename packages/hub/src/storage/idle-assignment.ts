// Scope: the factory assignment that authorizes an idle pickup.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";

export interface IdleFillOffer {
  readonly assignee: string;
  readonly readyLabel: string;
  readonly assignmentRevision?: number;
}

export function validIdleFill(value: unknown): value is IdleFillOffer {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 2 + Number("assignmentRevision" in value) &&
    (!("assignmentRevision" in value) ||
      (typeof value.assignmentRevision === "number" &&
        Number.isSafeInteger(value.assignmentRevision) &&
        value.assignmentRevision > 0)) &&
    "assignee" in value &&
    typeof value.assignee === "string" &&
    /^[a-z0-9][a-z0-9_-]{0,38}$/.test(value.assignee) &&
    "readyLabel" in value &&
    typeof value.readyLabel === "string" &&
    value.readyLabel.length > 0 &&
    value.readyLabel.length <= 64
  );
}

const assignmentProof = sql`json_extract(e.evidence,'$.appliedProof.trackerRevision')`;
const confirmedAssignment = sql`e.p='work' AND e.effect_kind='tracker.write' AND e.status='confirmed-applied'
  AND json_extract(e.target_body,'$.sourceInstanceId')='github.com'
  AND json_extract(e.target_body,'$.action')='assign'
  AND json_extract(e.evidence,'$.appliedProof.githubAssignmentAcknowledged')=1`;

export function currentIdleAssignmentRevision(
  tx: Queries,
  workId: string,
  assignee: string,
  attempt: number,
): number | undefined {
  const applied = first<{ revision: bigint }>(
    tx,
    sql`SELECT ${assignmentProof} AS revision FROM effect e
      WHERE ${confirmedAssignment} AND e.work_id=${workId} AND e.attempt_no=${attempt}
        AND json_extract(e.target_body,'$.assignee')=${assignee} LIMIT 1`,
  );
  return (
    applied &&
    storedInteger(applied.revision, "idle pickup assignment revision")
  );
}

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
    sql`SELECT ${assignmentProof} AS revision
      FROM effect e JOIN attempt a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
      WHERE ${confirmedAssignment} AND e.work_id=${workId} AND e.attempt_no<${beforeAttempt}
        AND a.terminal IS NOT NULL AND json_extract(e.target_body,'$.assignee')=${assignee}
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
