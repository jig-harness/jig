import { askedRetryOperations } from "./asked-retries.ts";
import { reviewerHealthOperations } from "./reviewer-health.ts";
import { measureLoopWork, observeLoopPass } from "../adapters/loop-stalls.ts";
import { inNoHurry, writeFirst, writerTurns } from "../adapters/writer-turn.ts";
import { baseMergeabilityOperations } from "./base-mergeability.ts";
import { mergePublisherOperations } from "./merge-publisher.ts";
import { mergeWishOperations } from "./merge-wishes.ts";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import {
  addedPartitionKind,
  entryDigest,
  failure,
  success,
  synchronousValue,
} from "../recovery-log/integrity.ts";
import type {
  AppendRecoveryEntry,
  RecoveryEvidence,
  RecoveryPurgeMarker,
} from "../recovery-log/port.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  type ListenerStorageConfig,
  type Mutate,
  type Queries,
  lockedHead,
  readHead,
  refuse,
  readQuery,
  storageFailure,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { chatOperations } from "./chat.ts";
import { claimOperations } from "./claim.ts";
import { controlOperations } from "./control.ts";
import { directoryOperations } from "./directory.ts";
import { effectOutcomeOperations } from "./effect-outcomes.ts";
import { effectOperations } from "./effects.ts";
import { grantStale, type Signed, signingBusy } from "./replay.ts";
import {
  type GatheredGroup,
  type GatheredPart,
  gathering,
  gatheringWaiting,
  nonceRecorder,
} from "./gathered-decisions.ts";
import { gcCandidateReads } from "./gc-candidates.ts";
import { propagateGrant, resumeGrants } from "./grant-propagation.ts";
import {
  type FeedChange,
  feedChangeOf,
  recordFeedChange,
} from "./feed-changes.ts";
import type { FeedPosition } from "./feed.ts";
import { accountBudgetOperations } from "./account-budgets.ts";
import { recoveredReaders } from "./account-use-reader.ts";
import { hostOperations } from "./host.ts";
import { connectorWriter } from "./connector-write.ts";
import { connectorScanOperations, inventoryOperations } from "./inventory.ts";
import { enrolledHostOperations } from "./hosts.ts";
import { joinOperations } from "./joins.ts";
import { keptOpenings } from "./measurement/cycle-times.ts";
import { cycleUpkeep } from "./measurement/cycle-upkeep.ts";
import { forgetDays } from "./measurement/day-pages.ts";
import { measurementOperations } from "./measurement/index.ts";
import { modelPerformanceOperations } from "./measurement/model-performance.ts";
import { purgedThrough } from "./purged.ts";
import {
  collectPushTransitions,
  pushReadOperations,
  recordPushTransitions,
} from "./push-reads.ts";
import {
  type PushSeedCapture,
  type PushTransitionKeys,
  pushTransitionReads,
  readPushSeedCapture,
  writePushSeedCapture,
  clearPushSeedCapture,
} from "./push-seed.ts";
import { hostCapacityStorage } from "./host-capacity.ts";
import { hostLoadOperations } from "./host-load.ts";
import { payerCheck } from "./stand-in.ts";
import { lapseOperations } from "./lapse.ts";
import { leaseOperations, WORK_LEASE_MS } from "./lease.ts";
import { ownerLeaseOperations } from "./owner-leases.ts";
import {
  hostGrantMatches,
  type CheckedHost,
  quarantineState,
} from "./records.ts";
import {
  advanceHead,
  applyPurgeMarkers,
  appliedEntry,
  buildAppendRequest,
  checkpoint,
  diagnose,
  insertPartition,
  type FailureContext,
  type HubRecoveryOptions,
  type OpenRecoveryStore,
  openSqliteStore,
  recoverDatabase,
} from "./recover.ts";
import { readPosition, recordDecisionTime } from "./recovery-position.ts";
import { endRun, isPaused, unsureCommit } from "./recovery-store.ts";
import { rolloutFileOperations } from "./rollout-files.ts";
import { rolloutHandoverOperations } from "./rollout-handover.ts";
import { rolloutHostOperations } from "./rollout-switch.ts";
import { rolloutOperations } from "./rollout.ts";
import { followupOfferOperations } from "./followup-offers.ts";
import { offerOperations } from "./offers.ts";
import { outboundOperations } from "./outbound.ts";
import { roundOfferOperations } from "./round-offers.ts";
import { takeOverOperations } from "./take-over-pull.ts";
import { ownerPrioritiesOperations } from "./owner-priorities.ts";
import { pickupOperations } from "./pickups.ts";
import { priorityFactOperations } from "./priority-facts.ts";
import { fenceOnly, repoHoldLabelOperations } from "./repo-hold-labels.ts";
import { repoProviderPolicyOperations } from "./repo-provider-policy.ts";
import { operatorOperations } from "./operator-resolution.ts";
import { questionOperations } from "./questions.ts";
import { publicationDecisionOperations } from "./publication-decisions.ts";
import { resultOperations } from "./result.ts";
import { settlementOperations } from "./settlement.ts";
import { sourceBatchOperations } from "./source-batch.ts";
import { sourceItemOperations } from "./source-items.ts";
import { pullReadinessOperations } from "./pull-readiness.ts";
import { sourceGapOperations } from "./source-gaps.ts";
import { deliveryReceiptOperations } from "./delivery-receipts.ts";
import { linearListingOperations } from "./linear-listing-progress.ts";
import { sourceListingOperations } from "./source-listing.ts";
import { sourceReadOperations } from "./source-reads.ts";
import {
  heldSources,
  jiraLaunchStopped,
  sourceBindings,
} from "./source-bindings.ts";
import { giveBackOperations, giveBackReads } from "./source-give-back.ts";
import { sourceOperations } from "./source.ts";
import { repairTrackerAssignees } from "./tracker-assignees.ts";
import { deliveryRepairOperations } from "./delivery-repair.ts";
import { namedViewerOperations } from "./issuer-names.ts";
import { recoveredEvidenceOperations } from "./recovered-evidence.ts";
import { teamOperations } from "./teams.ts";
import { viewerWorkingSetOperations } from "./viewer-working-set.ts";
import { workOperations } from "./work.ts";
import { writerPause } from "./writer-pause.ts";
import { workItemOperations } from "./work-items.ts";
import { snapshotWork } from "./snapshot-work.ts";

interface MutationConfig {
  readonly retryKey?: string;
  /** Evaluated after a decision that appends, so it can name what that created. */
  readonly evidence?: () => AppendRecoveryEntry["evidence"];
  /** Up to five independently erasable texts committed with the decision. */
  readonly evidenceList?: () => AppendRecoveryEntry["evidenceList"];
}

type Refused = Extract<Decision, { ok: false }>;

export type RecoveryMutation = <Result extends Decision>(
  partition: string,
  alsoLock: readonly string[],
  decide: (db: Queries, opId: string) => Result,
  config?: MutationConfig,
) => Promise<Result | Refused>;

/** Purge one object's evidence unless `settled` already answers the caller. */
export type RecoveryPurge = (
  marker: RecoveryPurgeMarker,
  settled: (db: Queries) => Decision | undefined,
) => Promise<Decision>;

/** Store erasable evidence outside `recovery_entry` under the writer fence. */
export type RecoveryEvidenceStore = (
  evidence: RecoveryEvidence,
  settled: (db: Queries) => Decision | undefined,
) => Promise<Decision>;

function coordinatorWriter(
  connection: Extract<
    Awaited<ReturnType<typeof recoverDatabase>>,
    { ok: true }
  >["value"],
  options: HubRecoveryOptions,
  now: () => number,
  cycles: ReturnType<typeof cycleUpkeep>,
) {
  const openings = keptOpenings();
  const { db, store, fence, capture } = connection;
  const { run: file, writes } = store;
  const listeners = new Set<() => void>();
  let quietCount = 0;
  let keysOf = options.pushTransitionKeys;
  const turns = writerTurns();
  let pending = 0;
  let disposed = false;
  // Kept here, because another Hub on the same database writes its own there.
  let recorded = appliedEntry(db);
  const { pause, pauseForGood, hasPaused, whenPaused } = writerPause({
    now,
    // A cause that concerns no single entry names the last decision recorded.
    onBegan: (reason, context) =>
      diagnose(options.onFailure, reason, context ?? recorded),
    logStopped: () => options.log.isStopped(),
  });
  const { close } = store;

  function finish() {
    try {
      if (store.isOpen) store.rollback();
    } catch (error) {
      pause(error);
    } finally {
      pending -= 1;
      if (disposed && pending === 0) close();
    }
  }

  /** Decisions and signatures take the one writer by turns. A caller that
   * waited sees the outcome of everything ahead of it, including a pause. Only
   * deliveries, renewals, nonces, page snapshots and signatures are harmless. */
  async function exclusively<T>(run: () => Promise<T>, harmless?: boolean) {
    pending += 1;
    const end = await turns.take(harmless);
    try {
      return await measureLoopWork(run);
    } finally {
      finish();
      end();
    }
  }

  function ownsPosition() {
    const position = readPosition(db);
    if (
      !position ||
      Number(position.fence) !== fence.coordinatorFenceToken ||
      Number(position.epoch) !== fence.recoveryEpoch
    ) {
      pause("stale-fence");
      return undefined;
    }
    if (!file.unchanged()) {
      pause("database-replaced");
      return undefined;
    }
    return position;
  }

  function write<Result extends Decision>(
    decide: (
      position: NonNullable<ReturnType<typeof readPosition>>,
      /** Names the entry to report if the write fails from here on. */
      beginDurableWrite: (entry: FailureContext | undefined) => void,
    ) => Promise<Result>,
    harmless?: boolean,
  ): Promise<Result | Refused> {
    return exclusively<Result | Refused>(async () => {
      if (hasPaused() || disposed) return refuse("recovery-paused");
      let durable: { entry: FailureContext | undefined } | undefined;
      try {
        store.begin();
        const position = ownsPosition();
        if (!position) return refuse("recovery-paused");
        return await decide(position, (entry) => {
          durable = { entry };
        });
      } catch (error) {
        // Once the independent store may have changed, close before releasing
        // the local lock. A new coordinator must verify the outcome.
        const unsure = unsureCommit(error, durable);
        if (unsure) return pause(error, unsure.entry);
        // "Try again" is only true of a decision that left nothing.
        try {
          if (store.isOpen) store.rollback();
        } catch (undoing) {
          return pause(undoing);
        }
        const blocked = store.refusal(error);
        if (blocked && isPaused(blocked)) return pause(error);
        if (blocked) return blocked;
        throw storageFailure(error);
      }
    }, harmless);
  }

  /** The transition keys to keep with a decision. They are read before the
   * decision enters the log, so a failure refuses it without recording a
   * position that a later edit would hide. */
  async function transitionsAt(
    inspect: PushTransitionKeys | undefined,
    change: FeedChange | undefined,
    atMs: number,
    context: FailureContext,
  ): Promise<readonly string[]> {
    if (!inspect || !change) return [];
    try {
      const reads = pushTransitionReads(db, () => atMs);
      return await collectPushTransitions(db, change, (workId) =>
        inspect(reads, workId, atMs),
      );
    } catch (error) {
      diagnose(options.onFailure, error, context);
      throw error;
    }
  }

  /** `discarded` counts the row changes that `decide` made and undid. */
  const decision = <Result extends Decision>(
    partition: string,
    alsoLock: readonly string[],
    decide: (db: Queries, opId: string) => Result,
    config: MutationConfig | undefined,
    discarded: () => bigint,
    harmless?: boolean,
  ) =>
    write(async (position, beginDurableWrite) => {
      const local = lockedHead(db, partition, alsoLock);
      if (!local) return refuse("missing-partition");
      const previous = checkpoint(local);
      const opId = randomUUID();
      const serial = storedInteger(
        Number(position.serial) + 1,
        "next recovery serial",
        1,
      );
      const seq = storedInteger(previous.seq + 1, "next partition sequence", 1);
      const changes = capture(partition);
      const outcome = decide(db, opId);
      if (!outcome.ok || !outcome.changed) return outcome;
      const atMs = now();
      const inspect = keysOf;
      if (inspect) recordDecisionTime(db, partition, serial, atMs);
      const payload = changes(discarded());
      const written = writes(partition, payload);
      const feedChange = feedChangeOf(written, db);
      const entry = { partition, seq };
      // Read the Push transition keys while the decision's rows are still
      // uncommitted and before the log holds it. A failure rolls the decision
      // back, so no later edit can move a transition's first position.
      const keys =
        inspect && feedChange
          ? await transitionsAt(inspect, feedChange, atMs, entry)
          : [];
      if (hasPaused() || disposed) return refuse("recovery-paused");
      const request = buildAppendRequest({
        fence,
        partition,
        previous,
        opId,
        serial,
        priorOpId: position.op_id,
        retryKey: config?.retryKey ?? null,
        payload,
        evidence: config?.evidence?.(),
        evidenceList: config?.evidenceList?.(),
      });
      const expected = entryDigest({ ...request, seq });
      beginDurableWrite(entry);
      const confirmed = await observeLoopPass("storage.recovery-append", () =>
        options.log.append(request),
      );
      if (!confirmed.ok) return pause(confirmed.code, entry);
      if (
        confirmed.value.seq !== seq ||
        confirmed.value.digest !== expected ||
        disposed
      )
        return pause("unverified-append", entry);
      await measureLoopWork(() => {
        advanceHead(db, partition, confirmed.value, opId);
        db.run(
          sql`UPDATE recovery_position SET serial=${serial},op_id=${opId} WHERE singleton=1`,
        );
        recordFeedChange(db, serial, feedChange);
        recordPushTransitions(db, serial, keys);
        return file.commitServing(() => {
          quietCount += Number(outcome === fenceOnly);
          cycles.committed(written);
          openings.committed(written, BigInt(serial));
          recorded = entry;
        });
      });
      if (outcome !== fenceOnly) listeners.forEach(inNoHurry);
      return outcome;
    }, harmless);

  const mutate: RecoveryMutation = (partition, alsoLock, decide, config) =>
    decision(partition, alsoLock, decide, config, () => 0n);

  /** Make the decisions of one partition that `together` gathers one
   * decision: one log entry and one commit. It takes its place in the writer's
   * queue when the first of them is asked for, and runs once `build` returned,
   * so it decides them all. Each part runs in a savepoint of its own and keeps
   * its own outcome, so a part that refuses, changes nothing or throws leaves
   * the rest as they would stand alone. The decision is refused, or fails, for
   * all of them at once. */
  async function decideGathered(group: GatheredGroup, harmless?: boolean) {
    const outcomes = new Map<GatheredPart, Decision | { error: unknown }>();
    let discarded = 0n;
    const count = () =>
      first<{ count: bigint }>(db, sql`SELECT total_changes() AS count`)
        ?.count ?? 0n;
    try {
      const decided = await decision(
        group.partition,
        group.locks,
        (db) => {
          group.close();
          outcomes.clear();
          discarded = 0n;
          let kept = false;
          for (const part of group.parts) {
            const before = count();
            db.run(sql`SAVEPOINT gathered`);
            let outcome: Decision | { error: unknown };
            try {
              outcome = part.decide(db);
            } catch (error) {
              outcome = { error };
            }
            if ("ok" in outcome && outcome.ok && outcome.changed) {
              db.run(sql`RELEASE gathered`);
              kept = true;
            } else {
              db.run(sql`ROLLBACK TO gathered`);
              db.run(sql`RELEASE gathered`);
              discarded += count() - before;
            }
            outcomes.set(part, outcome);
          }
          return kept ? changed : unchanged;
        },
        undefined,
        () => discarded,
        harmless,
      );
      group.close();
      for (const part of group.parts) {
        const outcome = outcomes.get(part);
        if (!decided.ok || outcome === undefined) part.answer.resolve(decided);
        else if ("error" in outcome)
          part.answer.reject(storageFailure(outcome.error));
        else part.answer.resolve(outcome);
      }
    } catch (error) {
      group.close();
      for (const part of group.parts) part.answer.reject(error);
    }
  }

  const together = gathering(mutate, (group) => void decideGathered(group));
  const gathered = gatheringWaiting(turns, (group) => {
    void decideGathered(group, true);
  });

  function sign<T>(
    emit: () => T,
    host?: Omit<CheckedHost, "nowMs">,
  ): Promise<Signed<T>> {
    // An answer has a reader who waits, and signing it costs no flush.
    const signed = async () => {
      if (hasPaused() || disposed) return failure("unavailable");
      try {
        store.begin();
        if (!ownsPosition()) return failure("stale-fence");
        const frame = await options.log.withCurrentFence(fence, () => {
          if (!file.unchanged()) pause("database-replaced");
          if (hasPaused() || disposed) return failure("unavailable");
          if (host && !hostGrantMatches(db, "work", { ...host, nowMs: now() }))
            return grantStale;
          return measureLoopWork(() => synchronousValue(emit));
        });
        if (!frame.ok) pauseForGood(frame.code);
        return frame.ok ? frame.value : frame;
      } catch (error) {
        diagnose(options.onFailure, error, recorded);
        // Keep this distinct from an unavailable result returned by the log.
        return signingBusy;
      }
    };
    return writeFirst(() => exclusively<Signed<T>>(signed, true));
  }

  /** Whether this writer can still decide: it was not paused or disposed, its
   * file was not replaced, and the independent log still holds its fence. A
   * fence another start moved or a replaced log pauses it, so the next
   * decision is refused without a trial. */
  async function ready(): Promise<boolean> {
    if (hasPaused() || disposed) return false;
    try {
      if (!file.unchanged()) {
        pause("database-replaced");
        return false;
      }
    } catch (error) {
      // A database server can come back, unless the store says otherwise.
      const blocked = store.refusal(error);
      if (blocked && isPaused(blocked)) pause(error);
      return false;
    }
    const held = await options.log.withCurrentFence(fence, () => true, "check");
    if (!held.ok) pauseForGood(held.code);
    return held.ok && !hasPaused() && !disposed;
  }

  const purge: RecoveryPurge = (marker, settled) =>
    write(async (_position, beginDurableWrite) => {
      const answer = settled(db);
      if (answer) return answer;
      if (purgedThrough(db, marker.objectId) >= marker.throughRevision)
        return unchanged;
      // A marker is no log entry, so a failure names where its effect stands.
      const entry = appliedEntry(db, "work");
      beginDurableWrite(entry);
      const erased = await options.log.purgeEvidence(fence, marker);
      if (!erased.ok) return pause(erased.code, entry);
      if (disposed) return pause();
      applyPurgeMarkers(db, [marker]);
      forgetDays(db);
      await file.commitServing(cycles.reset);
      for (const decided of listeners) inNoHurry(decided);
      return changed;
    });

  const storeEvidence: RecoveryEvidenceStore = (evidence, settled) =>
    write(async (_position, beginDurableWrite) => {
      const answer = settled(db);
      if (answer) return answer;
      const entry = appliedEntry(db, "directory");
      beginDurableWrite(entry);
      const stored = await options.log.storeEvidence(fence, evidence);
      if (!stored.ok) return pause(stored.code, entry);
      if (disposed) return pause();
      return changed;
    });

  /** The independent log creates the partition first. If this process stops
   * before its own commit, the next recovery copies the partition. */
  function addPartition(partition: string, isLate = () => false) {
    return write<Decision>(async (_position, beginDurableWrite) => {
      if (isLate()) return refuse("deadline-passed");
      if (!addedPartitionKind(partition))
        throw new HubStorageError(
          "invalid-input",
          "expected a Hub host, repository or tracker partition",
        );
      if (readHead(db, partition)) return unchanged;
      const entry = { partition, seq: 0 }; // The head before any entry.
      beginDurableWrite(entry);
      const added = await options.log.addPartition(fence, partition);
      if (!added.ok) return pause(added.code, entry);
      if (disposed) return pause();
      insertPartition(db, partition);
      await file.commitServing();
      return changed;
    });
  }

  const recordNonce = nonceRecorder(db, now, write, file, turns);

  /** Commit the rows of a page snapshot, after every decision ahead of them.
   * The log does not hold them, and a restore does not need them. */
  async function keepDerived<T>(
    run: (db: Queries) => T,
  ): Promise<{ ok: true; changed: true; value: T } | Refused> {
    return await write(async () => {
      const value = run(db);
      await file.commitServing();
      return { ok: true, changed: true, value };
    }, true);
  }

  /** Let the Push reader yield while it captures a boundary, then store the
   * boundary and its baseline entries in this database before releasing the
   * writer. A later decision waits here, so the capture and its serial agree.
   * The log proves the fence before the writer is taken, so a log that does
   * not answer delays no decision. The capture itself needs no such proof: it
   * reads this database only, and nothing is sent without a new one. */
  async function withPushSeedBoundary(
    capture: (at: FeedPosition) => Promise<PushSeedCapture | undefined>,
    signal?: AbortSignal,
  ): Promise<PushSeedCapture | undefined> {
    if (!(await ready())) return undefined;
    return exclusively(async () => {
      if (hasPaused() || disposed || signal?.aborted) return;
      try {
        store.begin();
        const position = ownsPosition();
        if (!position) return;
        const at = {
          serial: storedInteger(position.serial, "Push seed serial"),
          atMs: now(),
        };
        const captured = await capture(at);
        if (!captured || hasPaused() || disposed) return;
        measureLoopWork(() => writePushSeedCapture(db, captured));
        await file.commitServing();
        return captured;
      } catch (error) {
        // A restart can take the same boundary only if no later decision
        // enters the log after a failed capture. Contention on the begin
        // counts too: a retry would find a later boundary.
        pause(error);
        throw error;
      }
    });
  }

  /** Drop the durable capture after the companion store applied it. A start
   * after an aborted clear drops it then. */
  async function clearPushSeedBoundary(signal?: AbortSignal): Promise<void> {
    if (hasPaused() || disposed) return;
    await write(async () => {
      if (signal?.aborted || !clearPushSeedCapture(db)) return unchanged;
      await file.commitServing();
      return changed;
    });
  }

  /** End the run after the decisions ahead of it. One more commit and its
   * number in the independent log then tell this database from every copy that
   * was made while the run served. A failure leaves what a crash leaves. */
  async function stop() {
    if (disposed) return;
    await exclusively(async () => {
      // A paused run may owe the database an entry of its log, so it has no clean end.
      if (hasPaused()) return;
      try {
        store.begin();
        if (!ownsPosition()) return;
        const ended = await endRun(file, (commits) =>
          options.log.recordRun(fence, commits),
        );
        if (!ended.ok) pause(ended.code);
      } catch (error) {
        pause(error);
      } finally {
        pause();
      }
    });
    dispose();
  }

  /** Fold a full log while no reader of a dashboard is open. */
  async function foldLog(): Promise<void> {
    if (hasPaused() || disposed || !file.isLogFull()) return;
    await exclusively(async () => {
      if (!hasPaused() && !disposed) file.foldFullLog();
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (pending === 0) close();
  }

  return {
    mutate,
    together,
    gathered,
    sign,
    purge,
    storeEvidence,
    addPartition,
    recordNonce,
    keepDerived,
    foldLog,
    openings,
    withPushSeedBoundary,
    clearPushSeedBoundary,
    quietCount: () => quietCount,
    onDecision(decided: () => void): () => void {
      listeners.add(decided);
      return () => listeners.delete(decided);
    },
    /** Until the storage closes, keep what this finds after each decision. */
    keepPushTransitions(inspect: PushTransitionKeys) {
      keysOf = inspect;
    },
    serving: () => !hasPaused() && !disposed,
    whenPaused,
    isWriting: () => pending > 0,
    ready,
    stop,
    [Symbol.dispose]: dispose,
  };
}

/** Open authority over a SQLite file, only after a successful fence advance and complete replay. */
export const recoverHubStorage = (
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) => recoverStorage(config, options, openSqliteStore(config));

/** The same over the store that `open` gives, on either engine. */
export async function recoverStorage(
  config: Omit<ListenerStorageConfig, "databasePath">,
  options: HubRecoveryOptions,
  open: OpenRecoveryStore,
) {
  const recovered = await recoverDatabase(config, options, open);
  if (!recovered.ok) return recovered;
  const connection = recovered.value;
  let activeWriter: ReturnType<typeof coordinatorWriter> | undefined;
  let activeReaders: ReturnType<typeof recoveredReaders> | undefined;
  try {
    const { store, read, fence, anchorHeads } = connection;
    const now = options.now ?? Date.now;
    const cycles = cycleUpkeep();
    const writer = coordinatorWriter(connection, options, now, cycles);
    activeWriter = writer;
    const load = hostLoadOperations(read, now);
    const readers = recoveredReaders(
      store.openReader,
      read,
      writer,
      load,
      options.onUnreadableWork,
    );
    activeReaders = readers;
    const { feed, readViewer, serves: served } = readers;
    const held = heldSources(fence.recoveryEpoch, config.registrySources);
    const mutate: Mutate<Promise<Decision>> = writer.mutate;
    // A recovered Hub claims by request key, so the unkeyed claim is left out.
    const { claimWork: _unkeyed, ...work } = workOperations(
      read,
      mutate,
      now,
      config,
    );
    // Object.assign keeps its types up to three sources, so combine in groups.
    const directory = directoryOperations(read, mutate, now);
    const intake = Object.assign(
      directory,
      Object.assign(
        {
          ...sourceOperations(read, mutate),
          recordWebhookDelivery: sourceOperations(read, writer.gathered)
            .recordWebhookDelivery,
        },
        baseMergeabilityOperations(read, mutate),
        deliveryRepairOperations(read, mutate, now),
        Object.assign(
          sourceBindings(read, writer, fence, now, config),
          giveBackReads(read),
          giveBackOperations(writer.mutate),
        ),
      ),
      Object.assign(
        hostOperations(mutate, now, fence.recoveryEpoch),
        accountBudgetOperations(read),
        readers.accountUse,
      ),
    );
    const sources = Object.assign(
      intake,
      sourceReadOperations(read, mutate, now, config, served),
      Object.assign(
        sourceItemOperations(read),
        Object.assign(
          sourceListingOperations(read),
          linearListingOperations(read, mutate),
        ),
        Object.assign(
          sourceGapOperations(read),
          deliveryReceiptOperations(read),
          pullReadinessOperations(read),
          reviewerHealthOperations(read, writer.mutate, now),
        ),
      ),
      Object.assign(
        inventoryOperations(read, mutate),
        outboundOperations(read, mutate),
      ),
    );
    const connector = connectorWriter(writer.mutate, now);
    const connectors = Object.assign(
      sources,
      sourceBatchOperations(connector),
      connectorScanOperations(connector),
    );
    const decisions = Object.assign(
      work,
      Object.assign(
        claimOperations(writer.mutate, read, now, held, config, options.start),
        offerOperations(writer.mutate, read, now, held, config),
        resultOperations(writer.mutate, now, config),
        Object.assign(
          Object.assign(
            pickupOperations(writer.mutate, read, now),
            askedRetryOperations(writer.mutate, read, now),
          ),
          roundOfferOperations(writer.mutate, read, now, held),
          Object.assign(
            followupOfferOperations(writer.mutate, read, now, held, config),
            takeOverOperations(writer.mutate, read, now, held, served),
            ownerPrioritiesOperations(writer.mutate, read, now),
            priorityFactOperations(read, now),
          ),
          Object.assign(
            leaseOperations(writer.mutate, now, writer.gathered),
            ownerLeaseOperations(
              writer.mutate,
              now,
              WORK_LEASE_MS,
              writer.gathered,
            ),
            lapseOperations(writer.mutate, now),
          ),
        ),
      ),
      controlOperations(writer.mutate, read, writer.serving, now, (failure) =>
        diagnose(options.onFailure, failure, appliedEntry(read, "work")),
      ),
    );
    const { feedAskedAt } = load;
    const rollouts = Object.assign(
      rolloutFileOperations(writer.mutate, now),
      rolloutOperations(writer.mutate, read, feedAskedAt, now),
      Object.assign(
        rolloutHostOperations(writer.mutate, read, feedAskedAt, now),
        rolloutHandoverOperations(writer.mutate, feedAskedAt, now),
      ),
    );
    const hosts = Object.assign(
      joinOperations(writer.mutate, read, fence.recoveryEpoch, now),
      Object.assign(
        enrolledHostOperations(writer.mutate, read, fence.recoveryEpoch, now),
        namedViewerOperations(writer.mutate, read, now),
        teamOperations(writer.mutate, read, now),
        viewerWorkingSetOperations(writer.mutate, read, now),
      ),
      Object.assign(
        workItemOperations(read, now, undefined, served),
        Object.assign(feed, pushReadOperations(read)),
        Object.assign(
          load,
          rollouts,
          hostCapacityStorage(read, writer.mutate, fence.recoveryEpoch, now),
        ),
      ),
      {
        ...gcCandidateReads(
          read,
          config.repositories ?? [],
          held,
          writer.serving,
        ),
        onDecision: writer.onDecision,
        decisions: () => decisions.decisions() - writer.quietCount(),
        withPushSeedBoundary: (
          capture: (
            reads: ReturnType<typeof pushTransitionReads>,
            at: FeedPosition,
          ) => Promise<PushSeedCapture | undefined>,
          signal?: AbortSignal,
        ) =>
          writer.withPushSeedBoundary(
            (at) =>
              capture(
                pushTransitionReads(read, () => at.atMs),
                at,
              ),
            signal,
          ),
        pushSeedBoundary: () => readQuery(() => readPushSeedCapture(read)),
        clearPushSeedBoundary: writer.clearPushSeedBoundary,
        /** Keep, with every later decision, the transition keys that `keysOf`
         * finds on the work it changed. This goes on after the Push worker stops,
         * because its next start replays the decisions made in between. */
        keepPushTransitions: writer.keepPushTransitions,
        snapshotWork: snapshotWork(readViewer),
        readViewer,
        noticeReads: readers.noticeReads,
        recordNonce: writer.recordNonce,
        propagateGrant: (subject: string) =>
          propagateGrant(directory, subject, now),
        resumeGrants: () => resumeGrants(directory, now),
        repairTrackerAssignees: () => repairTrackerAssignees(read, mutate),
      },
    );
    const effects = Object.assign(
      effectOperations(
        writer.mutate,
        read,
        fence.instanceId,
        writer.sign,
        now,
        config.pickupLabels,
        config.spendCaps,
        jiraLaunchStopped(fence.recoveryEpoch),
        payerCheck(config.payingAccounts, load.hasGone),
      ),
      Object.assign(
        settlementOperations(writer.mutate, read, fence.instanceId, now),
        effectOutcomeOperations(writer.mutate, now),
        operatorOperations(writer.mutate, read, now),
      ),
      recoveredEvidenceOperations(
        writer,
        read,
        options.log,
        fence,
        now,
        options.random,
      ),
    );
    const measured = measurementOperations(writer, read, now, config, cycles);
    return success(
      Object.assign(
        connectors,
        Object.assign(
          decisions,
          effects,
          measured,
          modelPerformanceOperations(read, now),
        ),
        Object.assign(
          hosts,
          Object.assign(
            repoHoldLabelOperations(writer.mutate, read),
            repoProviderPolicyOperations(writer.mutate),
          ),
          Object.assign(
            Object.assign(
              publicationDecisionOperations(writer.mutate, read, now),
              questionOperations(writer.mutate, read, now),
              chatOperations(
                writer.mutate,
                read,
                writer.purge,
                writer.serving,
                options.log,
                fence,
              ),
            ),
            mergeWishOperations(writer.mutate, read, fence.recoveryEpoch, now),
            mergePublisherOperations(writer.mutate, fence.recoveryEpoch, now),
          ),
          {
            /** Record the source reads that `build` asks for as one decision
             * for each partition, each read with its own outcome. */
            recordReadsTogether<T>(
              build: (
                reads: ReturnType<
                  typeof sourceReadOperations<Promise<Decision>>
                >,
              ) => T,
            ): T {
              return writer.together((gathered) =>
                build(
                  sourceReadOperations(read, gathered, now, config, served),
                ),
              );
            },
            addPartition: writer.addPartition,
            serving: writer.serving,
            whenPaused: writer.whenPaused,
            isWriting: writer.isWriting,
            partitionHead: (partition: string) => readHead(read, partition),
            /** The committed quarantine state at the storage clock. */
            quarantine: () => readQuery(() => quarantineState(read, now())),
            fence,
            sign: writer.sign,
            ready: writer.ready,
            stop: readers.stop,
            anchorHeads,
            [Symbol.dispose]: readers[Symbol.dispose],
          },
        ),
      ),
    );
  } catch (error) {
    activeReaders?.abort();
    if (activeWriter) activeWriter[Symbol.dispose]();
    else {
      connection.store.close();
    }
    throw error;
  }
}

export { coordinatorWriter };
export type RecoveredHubStorage = Extract<
  Awaited<ReturnType<typeof recoverHubStorage>>,
  { ok: true }
>["value"];
