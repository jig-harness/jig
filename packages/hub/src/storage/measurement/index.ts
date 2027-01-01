// Scope: the measurement operations of a recovered Hub: recording what was
// measured, keeping its totals, and reading both under a current grant.
import { sql } from "drizzle-orm/sql";
import { sweepPlaceWaits } from "../place-waits.ts";
import { approvalReceiptUpkeep } from "../approval-receipt.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  identifier,
  type ListenerStorageConfig,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "../connection.ts";
import { runOutOperations } from "../run-out.ts";
import type { RecoveryMutation, RecoveryPurge } from "../recovered.ts";
import { canonicalJson, repoPartition } from "../records.ts";
import { workIdOf } from "../work-id.ts";
import { completeWorkRead } from "../work-read-rows.ts";
import type { BoundRepository, MeasurementReader } from "./boundary.ts";
import {
  chargeUpkeep,
  checkCharge,
  type ConfirmedCharge,
  foldCharge,
} from "./charges.ts";
import { readDeliveredUsage } from "./delivered.ts";
import { purgedPullObject, purgeObject } from "./erased.ts";
import {
  type EndedOutcome,
  readEndedWork,
  readHostMetrics,
} from "./host-metrics.ts";
import { withdrawUnlinked } from "./lineage.ts";
import { type CycleQuery, readCycleTimes } from "./cycle-times.ts";
import { cycleUpkeep } from "./cycle-upkeep.ts";
import { wrote } from "./model.ts";
import { horizons } from "./periods.ts";
import { forgetOldKept } from "./kept-age.ts";
import { forgetKept } from "./kept-purge.ts";
import { forgetUnnamedPackages } from "./kept-packages.ts";
import { forgetPurgedTotals } from "./purged-totals.ts";
import { publishNextDay, publishNextMonth } from "./publish.ts";
import { erasePurged } from "./purge.ts";
import {
  type EvidenceQuery,
  type PeriodQuery,
  readFirstMerge,
  readRows,
  readTotals,
} from "./reads.ts";
import { readWorkRounds } from "./rounds.ts";
import { recordStoredRuns } from "./run-record.ts";
import { readRowRounds, rowRoundsVisibility } from "./row-rounds.ts";
import { expireTotals, trimEvidence } from "./retention.ts";
import {
  foldReviewPage,
  foldReviewResponse,
  type ReviewPage,
  type ReviewResponse,
} from "./review.ts";

type KeptConfig = Pick<ListenerStorageConfig, "reviewDigest">;

interface PurgedPull {
  readonly sourceInstanceId: string;
  readonly repositoryId: string;
  readonly prNumber: number;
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

const settled = (tx: Queries, decide: () => void): Decision =>
  wrote(tx, decide) ? changed : unchanged;

function recording(mutate: RecoveryMutation, clock: () => number) {
  return {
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
  cycles: ReturnType<typeof cycleUpkeep>,
  { reviewDigest }: KeptConfig,
) {
  const compactApprovals = approvalReceiptUpkeep();
  const endKept = forgetKept(reviewDigest);
  const steps = [
    // First, so that nothing which cannot be read keeps what a purge ended. One
    // decision does the first of these that has work, and an idle pass asks once.
    (tx: Queries, partition: string, nowMs: number) =>
      endKept(tx, partition, nowMs) ||
      forgetOldKept(tx, partition, nowMs) ||
      forgetPurgedTotals(tx, partition, nowMs),
    publishNextDay,
    publishNextMonth,
    erasePurged,
    // Before the reports that no row holds are trimmed.
    recordStoredRuns,
    chargeUpkeep(),
    // Before the evidence of a merge is trimmed.
    cycles.keepChanges,
    withdrawUnlinked,
    trimEvidence,
    (tx: Queries, partition: string, nowMs: number) =>
      compactApprovals(tx, partition, horizons(nowMs).evidenceMs),
    expireTotals,
    cycles.advance,
    sweepPlaceWaits,
  ] as const;
  return {
    /** The partitions that hold measurements, and last the directory, which
     * holds what the claims of the others name. */
    measuredPartitions: (): string[] =>
      readQuery(() =>
        read
          .all<{ p: string }>(
            sql`SELECT p FROM partition_head WHERE kind IN ('directory','work','repo','tracker')
              ORDER BY kind='directory',p`,
          )
          .map(({ p }) => storedIdentifier(p)),
      ),

    /** Advance upkeep. A full scan batch may leave more to check even if it
     * had nothing to write. */
    maintainMeasurements: (partition: string) =>
      mutate(partition, [], (tx) => {
        const nowMs = clock();
        for (const step of partition === "directory"
          ? [forgetUnnamedPackages]
          : steps) {
          let more = false;
          if (
            wrote(tx, () => {
              more = step(tx, partition, nowMs) === true;
            })
          )
            return changed;
          if (more) return { ...unchanged, more: true } as const;
        }
        return unchanged;
      }),

    /** End every measurement of a repository up to now. From this answer on
     * none is shown, and upkeep then removes them. */
    async purgeMeasurements({
      repositoryId,
      repoId,
    }: BoundRepository): Promise<Decision> {
      const throughRevision = Math.max(1, clock());
      // A single durable marker keeps aliases from being visible between writes.
      return purge(
        {
          objectId: purgeObject([
            identifier(repositoryId),
            repoId.toLowerCase(),
          ]),
          throughRevision,
        },
        () => undefined,
      );
    },

    /** End what the Hub keeps of the runs, claims, waits and answers of one pull
     * request, up to now. The totals name no pull request and stay, and so does
     * the evidence below them, for its 28 days. */
    async purgePullMeasurements({
      sourceInstanceId,
      repositoryId,
      prNumber,
    }: PurgedPull): Promise<Decision> {
      const pullId = workIdOf({
        partition: repoPartition(sourceInstanceId, repositoryId),
        item: canonicalJson(["pull", safeInteger(prNumber, "pull request", 1)]),
      });
      if (!pullId)
        throw new HubStorageError("invalid-input", "no such pull request");
      return purge(
        {
          objectId: purgedPullObject(pullId),
          throughRevision: Math.max(1, clock()),
        },
        () => undefined,
      );
    },
  };
}

function reading(read: Queries, clock: () => number) {
  return {
    measurementRows: (reader: MeasurementReader, query: EvidenceQuery) =>
      readQuery(() => readRows(read, reader, query, clock())),
    measurementTotals: (reader: MeasurementReader, query: PeriodQuery) =>
      readQuery(() => readTotals(read, reader, query, clock())),
    /** How long the merges of the last days took, by day and in the middle. */
    cycleTimes: (reader: MeasurementReader, query: CycleQuery) =>
      readQuery(() => readCycleTimes(read, reader, query, clock())),
    firstMergeSeen: (reader: MeasurementReader) =>
      readQuery(() => readFirstMerge(read, reader, clock())),
    hostMetrics24h: (reader: MeasurementReader, hostId: string) =>
      readQuery(() => readHostMetrics(read, reader, hostId, clock())),
    /** The items whose attempts of one outcome ended on a host lately. */
    endedWork24h: (
      reader: MeasurementReader,
      hostId: string,
      outcome: EndedOutcome,
    ) => readQuery(() => readEndedWork(read, reader, hostId, outcome, clock())),
    workRounds: (reader: MeasurementReader, workId: string) =>
      readQuery(() => readWorkRounds(read, reader, workId, clock())),
    rowRounds: (reader: MeasurementReader, workIds: readonly string[]) =>
      readQuery(() => readRowRounds(read, reader, workIds, clock())),
    rowRoundsVisibility: (
      reader: MeasurementReader,
      workIds: readonly string[],
    ) => readQuery(() => rowRoundsVisibility(read, reader, workIds, clock())),
    deliveredUsage: (reader: MeasurementReader, days: 7 | 14) =>
      readQuery(() =>
        completeWorkRead(readDeliveredUsage(read, reader, days, clock())),
      ),
  };
}

export function measurementOperations(
  {
    mutate,
    purge,
  }: { readonly mutate: RecoveryMutation; readonly purge: RecoveryPurge },
  read: Queries,
  now: () => number,
  config: KeptConfig = {},
  cycles = cycleUpkeep(),
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return Object.assign(
    recording(mutate, clock),
    upkeep(mutate, read, purge, clock, cycles, config),
    Object.assign(reading(read, clock), runOutOperations(mutate, read, clock)),
  );
}
