// Scope: the measurement operations of a recovered Hub: recording what was
// measured, keeping its totals, and reading both under a current grant.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  first,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "../connection.ts";
import type { RecoveryMutation, RecoveryPurge } from "../recovered.ts";
import { repoPartition } from "../records.ts";
import type { BoundRepository, MeasurementReader } from "./boundary.ts";
import {
  checkCharge,
  type ConfirmedCharge,
  foldCharge,
  transferMerged,
} from "./charges.ts";
import { PURGED_OBJECT } from "./erased.ts";
import { readHostMetrics } from "./host-metrics.ts";
import { wrote } from "./model.ts";
import { publishNextDay, publishNextMonth } from "./publish.ts";
import { erasePurged } from "./purge.ts";
import {
  type EvidenceQuery,
  type PeriodQuery,
  readRows,
  readTotals,
} from "./reads.ts";
import { foldWorkResult, type WorkResult } from "./report.ts";
import { expireTotals, trimEvidence } from "./retention.ts";
import {
  foldReviewPage,
  foldReviewResponse,
  type ReviewPage,
  type ReviewResponse,
} from "./review.ts";

interface ReportedResult {
  readonly hostId: string;
  readonly result: WorkResult;
}

/** The attempt a host speaks for, if it held that attempt's lease. */
function heldAttempt(
  tx: Queries,
  hostId: string,
  named: { workId: string; attempt: number; leaseId: string },
) {
  const row = first<{
    host_id: string;
    lease_id: string;
    generation: bigint;
    target: string;
  }>(
    tx,
    sql`SELECT a.host_id,a.lease_id,a.generation,w.target FROM attempt AS a
      JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
      WHERE a.p='work' AND a.work_id=${named.workId} AND a.attempt_no=${named.attempt}`,
  );
  if (!row) return refuse("not-found");
  if (row.host_id !== hostId) return refuse("outside-scope");
  if (row.lease_id !== named.leaseId) return refuse("lease-lost");
  return {
    ok: true,
    target: row.target,
    generation: storedInteger(row.generation, "attempt.generation", 1),
  } as const;
}

/** One kind of upkeep at a time, so that no decision grows without bound.
 * Finished days are stored first, so a purge only has the current one left. */
const UPKEEP = [
  publishNextDay,
  publishNextMonth,
  erasePurged,
  (tx: Queries, partition: string, nowMs: number) => {
    if (partition === "work") transferMerged(tx, nowMs);
  },
  trimEvidence,
  expireTotals,
];

const settled = (tx: Queries, decide: () => void): Decision =>
  wrote(tx, decide) ? changed : unchanged;

function recording(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Keep what a host measured on an attempt it held. The payload has passed
     * the contract's validator. */
    recordWorkMeasurements({ hostId, result }: ReportedResult) {
      identifier(hostId);
      return mutate("work", [], (tx): Decision => {
        const held = heldAttempt(tx, hostId, result);
        if (!held.ok) return held;
        const { target, generation } = held;
        return settled(tx, () =>
          foldWorkResult(tx, {
            hostId,
            target,
            generation,
            result,
            receivedAtMs: clock(),
          }),
        );
      });
    },

    /** Count a charge whose account and work the caller has verified. */
    confirmCharge(charge: ConfirmedCharge) {
      checkCharge(charge);
      return mutate("work", [], (tx): Decision => {
        let refused: ReturnType<typeof foldCharge>;
        const decision = settled(tx, () => {
          refused = foldCharge(tx, charge, clock());
        });
        return refused ?? decision;
      });
    },

    /** Keep the findings and threads on one page of a pull's review. */
    recordReviewPage(page: ReviewPage) {
      const { sourceInstanceId, repositoryId } = page;
      return mutate(
        repoPartition(sourceInstanceId, repositoryId),
        [],
        (tx): Decision => settled(tx, () => foldReviewPage(tx, page)),
      );
    },

    /** Keep what a worker proposed for each thread and finding. */
    recordReviewResponse(response: ReviewResponse) {
      return mutate("work", [], (tx): Decision => {
        const held = heldAttempt(tx, response.hostId, response);
        return held.ok
          ? settled(tx, () => foldReviewResponse(tx, response, held))
          : held;
      });
    },
  };
}

function upkeep(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  clock: () => number,
) {
  return {
    /** The partitions that hold measurements. */
    measuredPartitions: (): string[] =>
      readQuery(() =>
        read
          .all<{ p: string }>(
            sql`SELECT p FROM partition_head WHERE kind IN ('work','repo','tracker') ORDER BY p`,
          )
          .map(({ p }) => storedIdentifier(p)),
      ),

    /** Take the next step of upkeep. `changed` says that there may be more. */
    maintainMeasurements: (partition: string) =>
      mutate(partition, [], (tx): Decision => {
        const nowMs = clock();
        return UPKEEP.some((step) =>
          wrote(tx, () => step(tx, partition, nowMs)),
        )
          ? changed
          : unchanged;
      }),

    /** End every measurement of a repository up to now. From this answer on
     * none is shown, and upkeep then removes them. */
    async purgeMeasurements({
      repositoryId,
      repoId,
    }: BoundRepository): Promise<Decision> {
      const throughRevision = Math.max(1, clock());
      let outcome: Decision = unchanged;
      // Scope events name the repository of a pull the way people do.
      for (const name of [identifier(repositoryId), repoId.toLowerCase()]) {
        outcome = await purge(
          { objectId: `${PURGED_OBJECT}${name}`, throughRevision },
          () => undefined,
        );
        if (!outcome.ok) return outcome;
      }
      return outcome;
    },
  };
}

function reading(read: Queries, clock: () => number) {
  return {
    measurementRows: (reader: MeasurementReader, query: EvidenceQuery) =>
      readQuery(() => readRows(read, reader, query, clock())),
    measurementTotals: (reader: MeasurementReader, query: PeriodQuery) =>
      readQuery(() => readTotals(read, reader, query, clock())),
    hostMetrics24h: (reader: MeasurementReader, hostId: string) =>
      readQuery(() => readHostMetrics(read, reader, hostId, clock())),
  };
}

export function measurementOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return Object.assign(
    recording(mutate, clock),
    upkeep(mutate, read, purge, clock),
    reading(read, clock),
  );
}
