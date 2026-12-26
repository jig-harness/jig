// Scope: the retries that a person asked for and no attempt has used yet: which
// of them could start now, since when each waits for a machine, and what
// overtook it. A service may ask for a retry too, and it keeps its turn among
// the automatic work.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  readQuery,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { followupState } from "./followup.ts";
import { lacks } from "./item-facts.ts";
import { linkedPullsInTheWay } from "./linked-pulls.ts";
import { takeoverInTheWay } from "./merged-rest.ts";
import { coveredByTakeover } from "./pull-takeover.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { retryPublicationObstacle, sourceIssue } from "./retry.ts";
import { type RetryPulls, retryPulls } from "./retry-pulls.ts";

/** Since when a retry waits for a machine, one record while it does. */
const MACHINE_WAIT = "retry-machine-wait";

export interface AskedRetry {
  readonly workId: string;
  /** The attempt that it follows. */
  readonly attempt: number;
  readonly askedAtMs: number;
}

/** A retry that no machine could take, since then without a break. */
export interface RetryWait {
  readonly workId: string;
  readonly attempt: number;
  readonly sinceMs: number;
  /** Whether its long wait was reported. */
  readonly reported: boolean;
}

/** The loop that offers what a person can ask to retry. */
export type RetryPass = "pickups" | "followups";
export const passOfRetry = ({
  workId,
}: Pick<AskedRetry, "workId">): RetryPass =>
  workId.startsWith("pull:") ? "followups" : "pickups";

/** What came first, so that a retry has nothing left to start. */
export type Overtaken = "closed" | "pull-open" | "published";

/** What Work shows of an unused retry. */
export interface AskedRetryView extends RetryPulls {
  readonly askedAtMs: number;
  /** Set while no machine can take it. */
  readonly waitingSinceMs?: number;
  readonly overtaken?: Overtaken;
}

interface AskedRow {
  readonly work_id: string;
  readonly target: string;
  readonly attempt_no: bigint;
  readonly asked_ms: bigint;
}

/** Unused means that the slot is still there and no newer attempt began. */
const unused = sql`SELECT w.work_id,w.target,json_extract(r.arguments,'$.attempt') AS attempt_no,
    max(json_extract(r.arguments,'$.recordedAtMs')) AS asked_ms
  FROM control_request AS r JOIN work_order AS w ON w.p=r.p AND w.work_id=r.target
  WHERE r.p='work' AND r.action='retry' AND r.disposition IS NULL AND w.remaining=1
    AND json_extract(r.arguments,'$.byPerson')=1
    AND json_extract(r.arguments,'$.attempt')=(SELECT max(a.attempt_no) FROM attempt AS a
      WHERE a.p=w.p AND a.work_id=w.work_id)`;
const grouped = sql`GROUP BY w.work_id,w.target,json_extract(r.arguments,'$.attempt')`;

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
  nowMs: number,
): Overtaken | undefined {
  if (!workId.startsWith("issue:")) return undefined;
  if (!isOpen) return "closed";
  // One that was not read since its last change may be closed by now.
  if (linkedPullsInTheWay(db, workId).some(({ current }) => current))
    return "pull-open";
  // After a merge, the retry can be for the rest of the issue.
  return takeoverInTheWay(db, workId, nowMs, false) ||
    retryPublicationObstacle(db, workId, nowMs)?.merged
    ? "published"
    : undefined;
}

/** Whether only a person's dispatch starts this work, because a pull request
 * that was handed over covers it. */
const needsDispatch = (db: Queries, workId: string): boolean =>
  workId.startsWith("issue:") && coveredByTakeover(db, workId);

/** Whether the retry could start now if a machine took it. */
function canStart(
  db: Queries,
  { work_id: workId, target }: AskedRow,
  nowMs: number,
): boolean {
  if (workId.startsWith("pull:"))
    return followupState(db, workId, nowMs)?.kind === "due";
  const issue = sourceIssue(db, workId);
  return (
    !issue?.held &&
    !overtakenBy(db, workId, !issue?.closed, nowMs) &&
    !needsDispatch(db, workId) &&
    !blockingControls(db, workId, target, nowMs).length
  );
}

interface WaitRow {
  readonly entity: string;
  readonly revision: bigint;
  readonly occurred_ms: bigint;
  readonly body: string;
}

const waitRows = sql`SELECT entity,revision,occurred_ms,body FROM event_record
  WHERE p='work' AND family=${MACHINE_WAIT}`;

function decodedWait(row: WaitRow): RetryWait {
  const body = parseStoredJson(row.body);
  return {
    workId: storedIdentifier(row.entity),
    attempt: storedInteger(row.revision, "retried attempt", 1),
    sinceMs: storedInteger(row.occurred_ms, "start of the wait"),
    reported:
      typeof body === "object" &&
      body !== null &&
      "reported" in body &&
      body.reported === true,
  };
}

const waitBody = (reported: boolean) => canonicalJson({ reported, version: 1 });

/** The unused retry of one item of work, for its row. Few items have a slot
 * after an attempt, so a list pays for those alone. */
export function askedRetryField(
  db: Queries,
  workId: string,
  isOpen: boolean,
  nowMs: number,
  ordered: { readonly order: { readonly remaining: number } } | undefined,
  newest: { readonly attempt: { readonly terminal: unknown } } | undefined,
): { readonly askedRetry?: AskedRetryView } {
  if (ordered?.order.remaining !== 1 || !newest) return {};
  if (newest.attempt.terminal === null) return {};
  if (lacks(db, workId, "retry")) return {};
  const row = first<AskedRow>(
    db,
    sql`${unused} AND r.target=${workId} ${grouped}`,
  );
  if (!row) return {};
  const { askedAtMs, attempt } = decoded(row);
  const wait = first<WaitRow>(
    db,
    sql`${waitRows} AND entity=${workId} AND revision=${attempt}`,
  );
  const overtaken = overtakenBy(db, workId, isOpen, nowMs);
  if (!overtaken && needsDispatch(db, workId)) return {};
  return {
    askedRetry: {
      askedAtMs,
      ...(wait ? { waitingSinceMs: decodedWait(wait).sinceMs } : {}),
      ...(overtaken ? { overtaken } : {}),
      ...retryPulls(db, workId, nowMs),
    },
  };
}

export function askedRetryOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    /** The unused retries that a person asked for, the oldest first. One that
     * is held, overtaken or over is left out until it can start again. */
    askedRetries: (): readonly AskedRetry[] =>
      readQuery(() => {
        const nowMs = now();
        return read
          .all<AskedRow>(sql`${unused} ${grouped} ORDER BY asked_ms,w.work_id`)
          .filter((row) => canStart(read, row, nowMs))
          .map(decoded);
      }),

    /** Keep which retries of this loop no machine can take now. Each keeps the
     * time that its wait began, also over a restart, until the wait ends. */
    keepRetryWaits(
      pass: RetryPass,
      waiting: readonly Pick<AskedRetry, "workId" | "attempt">[],
    ) {
      return mutate("work", [], (tx) => {
        const nowMs = safeInteger(now(), "Hub clock");
        const kept: RetryWait[] = [];
        let isChanged = false;
        for (const known of tx.all<WaitRow>(waitRows).map(decodedWait)) {
          if (passOfRetry(known) !== pass) continue;
          const { workId, attempt } = known;
          if (
            waiting.some(
              (retry) => retry.workId === workId && retry.attempt === attempt,
            )
          )
            kept.push(known);
          else {
            isChanged = true;
            tx.run(sql`DELETE FROM event_record WHERE p='work'
              AND family=${MACHINE_WAIT} AND entity=${workId} AND revision=${attempt}`);
          }
        }
        for (const { workId, attempt } of waiting) {
          if (kept.some((known) => known.workId === workId)) continue;
          isChanged = true;
          tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
            VALUES ('work',${MACHINE_WAIT},${workId},${attempt},${workId},${nowMs},${waitBody(false)})`);
          kept.push({ workId, attempt, sinceMs: nowMs, reported: false });
        }
        return { ...(isChanged ? changed : unchanged), value: kept };
      });
    },

    /** Keep that the long wait of this retry was reported. */
    retryWaitReported: ({ workId, attempt }: RetryWait) =>
      mutate("work", [], (tx) => {
        tx.run(sql`UPDATE event_record SET body=${waitBody(true)} WHERE p='work'
          AND family=${MACHINE_WAIT} AND entity=${workId} AND revision=${attempt}`);
        return changed;
      }),
  };
}
