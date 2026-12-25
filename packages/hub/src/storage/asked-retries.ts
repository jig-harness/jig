// Scope: the retries that a person asked for and no attempt has used yet: when
// each was asked for, whether something else overtook it, and which long waits
// were reported. A service may ask for a retry too, and it keeps its turn among
// the automatic work.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { linkedPullsInTheWay } from "./linked-pulls.ts";
import { coveredByTakeover } from "./pull-takeover.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { retryPublicationObstacle } from "./retry.ts";

/** One record for each retry whose long wait was reported. */
const REPORTED_WAIT = "retry-wait-reported";

export interface AskedRetry {
  readonly workId: string;
  /** The attempt that it follows. */
  readonly attempt: number;
  readonly askedAtMs: number;
}

/** What came first, so that a retry has nothing left to start. */
export type Overtaken = "closed" | "pull-open" | "published";

/** What Work shows of an unused retry. */
export interface AskedRetryView {
  readonly askedAtMs: number;
  readonly overtaken?: Overtaken;
}

interface AskedRow {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly asked_ms: bigint;
}

/** Unused means that the slot is still there and no newer attempt began. */
const unused = sql`SELECT w.work_id,json_extract(r.arguments,'$.attempt') AS attempt_no,
    max(json_extract(r.arguments,'$.recordedAtMs')) AS asked_ms
  FROM control_request AS r JOIN work_order AS w ON w.p=r.p AND w.work_id=r.target
  WHERE r.p='work' AND r.action='retry' AND r.disposition IS NULL AND w.remaining=1
    AND json_extract(r.arguments,'$.byPerson')=1
    AND json_extract(r.arguments,'$.attempt')=(SELECT max(a.attempt_no) FROM attempt AS a
      WHERE a.p=w.p AND a.work_id=w.work_id)`;
const grouped = sql`GROUP BY w.work_id,json_extract(r.arguments,'$.attempt')`;

const decoded = (row: AskedRow): AskedRetry => ({
  workId: storedIdentifier(row.work_id),
  attempt: storedInteger(row.attempt_no, "retried attempt", 1),
  askedAtMs: storedInteger(row.asked_ms, "retry time"),
});

/** What overtook the retry of an issue. An issue or a pull request can change
 * back, and the retry then goes on, so this is read and never stored. */
function overtakenBy(
  db: Queries,
  workId: string,
  isOpen: boolean,
): Overtaken | undefined {
  if (!workId.startsWith("issue:")) return undefined;
  if (!isOpen) return "closed";
  // One that was not read since its last change may be closed by now.
  if (linkedPullsInTheWay(db, workId).some(({ current }) => current))
    return "pull-open";
  return coveredByTakeover(db, workId) ||
    retryPublicationObstacle(db, workId)?.merged
    ? "published"
    : undefined;
}

/** The unused retry of one item of work, for its row. Few items have a slot
 * after an attempt, so a list pays for those alone. */
export function askedRetryField(
  db: Queries,
  workId: string,
  isOpen: boolean,
  remaining: number | undefined,
  newest: { readonly terminal: unknown } | undefined,
): { readonly askedRetry?: AskedRetryView } {
  if (remaining !== 1 || !newest || newest.terminal === null) return {};
  const row = first<AskedRow>(
    db,
    sql`${unused} AND r.target=${workId} ${grouped}`,
  );
  if (!row) return {};
  const overtaken = overtakenBy(db, workId, isOpen);
  return {
    askedRetry: {
      askedAtMs: decoded(row).askedAtMs,
      ...(overtaken ? { overtaken } : {}),
    },
  };
}

export function askedRetryOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    /** The unused retries that a person asked for, the oldest first. */
    askedRetries: (): readonly AskedRetry[] =>
      readQuery(() =>
        read
          .all<AskedRow>(sql`${unused} ${grouped} ORDER BY asked_ms,w.work_id`)
          .map(decoded),
      ),

    /** Record that the long waits of these retries are reported. Answers with
     * those that were not before, also not before a restart. */
    reportRetryWaits(retries: readonly AskedRetry[]) {
      for (const { workId } of retries) identifier(workId);
      return mutate("work", [], (tx) => {
        const nowMs = safeInteger(now(), "Hub clock");
        const value = retries.filter(({ workId, attempt }) =>
          first(
            tx,
            sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
              VALUES ('work',${REPORTED_WAIT},${workId},${attempt},${workId},${nowMs},'{"version":1}')
              ON CONFLICT DO NOTHING RETURNING revision`,
          ),
        );
        return { ...(value.length ? changed : unchanged), value };
      });
    },
  };
}
