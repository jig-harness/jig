import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import {
  addedPartitionKind,
  digestBytes,
  entryDigest,
  failure,
  success,
  synchronousValue,
} from "../recovery-log/integrity.ts";
import type {
  AppendRecoveryEntry,
  RecoveryPurgeMarker,
  RecoveryResult,
} from "../recovery-log/port.ts";
import {
  changed,
  contention,
  type Decision,
  HubStorageError,
  type ListenerStorageConfig,
  type Mutate,
  type Queries,
  orderedPartitions,
  readHead,
  refuse,
  readQuery,
  storageFailure,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { claimOperations } from "./claim.ts";
import { controlOperations, storedViewerRequest } from "./control.ts";
import { directoryOperations } from "./directory.ts";
import { effectOperations } from "./effects.ts";
import { evidenceOperations, purgedThrough } from "./evidence.ts";
import { grantStale } from "./replay.ts";
import { requestReasonOperations } from "./request-reason.ts";
import { propagateGrant, resumeGrants } from "./grant-propagation.ts";
import { hostOperations } from "./host.ts";
import { inventoryOperations } from "./inventory.ts";
import {
  enrolledHostOperations,
  insertNonce,
  type RequestNonce,
} from "./hosts.ts";
import { joinOperations } from "./joins.ts";
import {
  hostGrantMatches,
  type CheckedHost,
  quarantineState,
} from "./records.ts";
import {
  advanceHead,
  applyPurgeMarkers,
  checkpoint,
  diagnose,
  encodeDecision,
  insertPartition,
  type HubRecoveryOptions,
  readPosition,
  recoverDatabase,
} from "./recover.ts";
import { settlementOperations } from "./settlement.ts";
import { sourceItemOperations } from "./source-items.ts";
import { sourceReadOperations } from "./source-reads.ts";
import { sourceOperations } from "./source.ts";
import { viewerOperations } from "./viewers.ts";
import { workOperations } from "./work.ts";

interface MutationConfig {
  readonly retryKey?: string;
  /** Evaluated after a decision that appends, so it can name what that created. */
  readonly evidence?: () => AppendRecoveryEntry["evidence"];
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

function coordinatorWriter(
  connection: Extract<
    Awaited<ReturnType<typeof recoverDatabase>>,
    { ok: true }
  >["value"],
  options: HubRecoveryOptions,
  now: () => number,
) {
  const { db, sqlite, reader, fence, capture, run: file } = connection;
  let turn = Promise.resolve();
  let pending = 0;
  let paused = false;
  let disposed = false;

  function close() {
    reader.close();
    sqlite.close();
  }

  function finish() {
    try {
      if (sqlite.inTransaction) sqlite.run("ROLLBACK");
    } catch (error) {
      paused = true;
      diagnose(options.onFailure, error);
    } finally {
      pending -= 1;
      if (disposed && pending === 0) close();
    }
  }

  /** Decisions and signatures take the one writer in arrival order. A caller
   * that waited sees the outcome of everything ahead of it, including a pause. */
  async function exclusively<T>(run: () => Promise<T>): Promise<T> {
    const previous = turn;
    const next = Promise.withResolvers<void>();
    turn = next.promise;
    pending += 1;
    await previous;
    try {
      return await run();
    } finally {
      finish();
      next.resolve();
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
      pause("database file replaced");
      return undefined;
    }
    return position;
  }

  function pause(reason?: unknown) {
    paused = true;
    if (reason !== undefined) diagnose(options.onFailure, reason);
    return refuse("recovery-paused");
  }

  function write<Result extends Decision>(
    decide: (
      position: NonNullable<ReturnType<typeof readPosition>>,
      beginDurableWrite: () => void,
    ) => Promise<Result>,
  ): Promise<Result | Refused> {
    return exclusively<Result | Refused>(async () => {
      if (paused || disposed) return refuse("recovery-paused");
      let writingDurably = false;
      try {
        sqlite.run("BEGIN IMMEDIATE");
        const position = ownsPosition();
        if (!position) return refuse("recovery-paused");
        return await decide(position, () => {
          writingDurably = true;
        });
      } catch (error) {
        // Once the independent store may have changed, close before releasing
        // the local lock. A new coordinator must verify the outcome.
        if (writingDurably) return pause(error);
        const blocked = contention(error);
        if (blocked && !blocked.ok) return blocked;
        throw storageFailure(error);
      }
    });
  }

  function lockedHead(partition: string, alsoLock: readonly string[]) {
    for (const key of orderedPartitions([partition, ...alsoLock])) {
      if (!readHead(db, key)) return undefined;
    }
    return readHead(db, partition);
  }

  const mutate: RecoveryMutation = (partition, alsoLock, decide, config) =>
    write(async (position, beginDurableWrite) => {
      const local = lockedHead(partition, alsoLock);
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
      const payload = changes();
      const evidence = config?.evidence?.();
      const request: AppendRecoveryEntry = {
        ...fence,
        partition,
        expectedPrevSeq: previous.seq,
        expectedPrevDigest: previous.digest,
        opId,
        version: 1,
        retryKey: config?.retryKey ?? null,
        decidedTransition: encodeDecision({ serial, opId: position.op_id }),
        payload,
        payloadDigest: digestBytes(payload),
        ...(evidence ? { evidence } : {}),
      };
      const expected = entryDigest({ ...request, seq });
      beginDurableWrite();
      const confirmed = await options.log.append(request);
      if (!confirmed.ok) return pause(confirmed.code);
      if (
        confirmed.value.seq !== seq ||
        confirmed.value.digest !== expected ||
        disposed
      )
        return pause("unverified append confirmation");
      advanceHead(db, partition, confirmed.value, opId);
      db.run(
        sql`UPDATE recovery_position SET serial=${serial},op_id=${opId} WHERE singleton=1`,
      );
      file.commit();
      return outcome;
    });

  function sign<T>(
    emit: () => T,
    host?: Omit<CheckedHost, "nowMs">,
  ): Promise<RecoveryResult<T> | typeof grantStale> {
    return exclusively<RecoveryResult<T> | typeof grantStale>(async () => {
      if (paused || disposed) return failure("unavailable");
      try {
        sqlite.run("BEGIN IMMEDIATE");
        if (!ownsPosition()) return failure("stale-fence");
        const frame = await options.log.withCurrentFence(fence, () => {
          if (!file.unchanged()) pause("database file replaced");
          if (paused || disposed) return failure("unavailable");
          if (
            host &&
            !hostGrantMatches(db, "work", {
              ...host,
              nowMs: now(),
            })
          )
            return grantStale;
          return synchronousValue(emit);
        });
        if (!frame.ok && frame.code === "stale-fence") pause(frame.code);
        return frame.ok ? frame.value : frame;
      } catch (error) {
        diagnose(options.onFailure, error);
        return failure("unavailable");
      }
    });
  }

  /** Whether this writer can still decide: it was not paused or disposed, its
   * file was not replaced, and the independent log still holds its fence. A
   * fence another start moved pauses it, so the next decision is refused
   * without a trial. */
  async function ready(): Promise<boolean> {
    if (paused || disposed) return false;
    if (!file.unchanged()) {
      pause("database file replaced");
      return false;
    }
    const held = await options.log.withCurrentFence(fence, () => true);
    if (!held.ok && held.code === "stale-fence") pause(held.code);
    return held.ok && !paused && !disposed;
  }

  const purge: RecoveryPurge = (marker, settled) =>
    write(async (_position, beginDurableWrite) => {
      const answer = settled(db);
      if (answer) return answer;
      if (purgedThrough(db, marker.objectId) >= marker.throughRevision)
        return unchanged;
      beginDurableWrite();
      const erased = await options.log.purgeEvidence(fence, marker);
      if (!erased.ok) return pause(erased.code);
      if (disposed) return pause();
      applyPurgeMarkers(db, [marker]);
      file.commit();
      return changed;
    });

  /** The independent log creates the partition first. If this process stops
   * before its own commit, the next recovery copies the partition. */
  function addPartition(partition: string): Promise<Decision> {
    return write(async (_position, beginDurableWrite) => {
      if (!addedPartitionKind(partition))
        throw new HubStorageError(
          "invalid-input",
          "expected a Hub host, repository or tracker partition",
        );
      if (readHead(db, partition)) return unchanged;
      beginDurableWrite();
      const added = await options.log.addPartition(fence, partition);
      if (!added.ok) return pause(added.code);
      if (disposed) return pause();
      insertPartition(db, partition);
      file.commit();
      return changed;
    });
  }

  /** Commit a request nonce before the request may act. */
  async function recordNonce(
    nonce: RequestNonce,
  ): Promise<"recorded" | "reused" | "unavailable"> {
    const stored = await write<Decision>(async () => {
      if (!insertNonce(db, nonce, now())) return unchanged;
      file.commit();
      return changed;
    });
    if (!stored.ok) return "unavailable";
    return stored.changed ? "recorded" : "reused";
  }

  /** End the run after the decisions ahead of it. One more commit and its
   * number in the independent log then tell this database from every copy that
   * was made while the run served. A failure leaves what a crash leaves. */
  async function stop() {
    if (disposed) return;
    await exclusively(async () => {
      paused = true;
      try {
        sqlite.run("BEGIN IMMEDIATE");
        if (!ownsPosition()) return;
        const recorded = await options.log.recordRun(fence, file.commit());
        if (!recorded.ok) diagnose(options.onFailure, recorded.code);
      } catch (error) {
        diagnose(options.onFailure, error);
      }
    });
    dispose();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (pending === 0) close();
  }

  return {
    mutate,
    sign,
    purge,
    addPartition,
    recordNonce,
    serving: () => !paused && !disposed,
    ready,
    stop,
    [Symbol.dispose]: dispose,
  };
}

/** Open authority only after a successful fence advance and complete replay. */
export async function recoverHubStorage(
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) {
  const recovered = await recoverDatabase(config, options);
  if (!recovered.ok) return recovered;
  const connection = recovered.value;
  const { read, fence } = connection;
  const now = options.now ?? Date.now;
  const writer = coordinatorWriter(connection, options, now);
  const mutate: Mutate<Promise<Decision>> = writer.mutate;
  // A recovered Hub claims by request key, so the unkeyed claim is left out.
  const { claimWork: _unkeyed, ...work } = workOperations(read, mutate, now);
  // Object.assign keeps its types up to three sources, so combine in groups.
  const directory = directoryOperations(read, mutate, now);
  const intake = Object.assign(
    directory,
    sourceOperations(read, mutate),
    hostOperations(mutate, now),
  );
  const sources = Object.assign(
    intake,
    sourceReadOperations(read, mutate),
    sourceItemOperations(read),
    inventoryOperations(read, mutate),
  );
  const decisions = Object.assign(
    work,
    claimOperations(writer.mutate, now),
    controlOperations(writer.mutate, read, writer.serving, now, (failure) =>
      diagnose(options.onFailure, failure),
    ),
  );
  const hosts = Object.assign(
    joinOperations(writer.mutate, read, fence.recoveryEpoch, now),
    Object.assign(
      enrolledHostOperations(writer.mutate, read, fence.recoveryEpoch, now),
      viewerOperations(writer.mutate, read, now),
    ),
    {
      recordNonce: writer.recordNonce,
      propagateGrant: (subject: string) =>
        propagateGrant(directory, subject, now),
      resumeGrants: () => resumeGrants(directory, now),
    },
  );
  const effects = Object.assign(
    effectOperations(writer.mutate, read, fence.instanceId, writer.sign, now),
    settlementOperations(writer.mutate, read, fence.instanceId, now),
    evidenceOperations(
      writer.mutate,
      read,
      options.log,
      fence,
      writer.purge,
      writer.serving,
    ),
    requestReasonOperations(
      read,
      options.log,
      fence,
      writer.purge,
      writer.serving,
      (db, requestId) => storedViewerRequest(db, requestId, now()),
    ),
  );
  return success(
    Object.assign(sources, Object.assign(decisions, effects), hosts, {
      addPartition: writer.addPartition,
      serving: writer.serving,
      partitionHead: (partition: string) => readHead(read, partition),
      /** The committed quarantine state at the storage clock. */
      quarantine: () => readQuery(() => quarantineState(read, now())),
      fence,
      sign: writer.sign,
      ready: writer.ready,
      stop: writer.stop,
      /** The head of each partition in the log, verified by the replay. */
      anchorHeads: connection.anchorHeads,
      [Symbol.dispose]: writer[Symbol.dispose],
    }),
  );
}

export type RecoveredHubStorage = Extract<
  Awaited<ReturnType<typeof recoverHubStorage>>,
  { ok: true }
>["value"];
