// Scope: whose pull request is read next. The repositories of one owner spend
// one allowance, and each has loops of its own. Before a loop reads a pull
// request again, the pull requests of that owner that never had a full read
// get theirs, the longest wait first. No request is added: each was due, and
// is charged to the share its own loop would have used.
import type { SourceTarget } from "../storage/index.ts";
import type { FirstRead } from "../storage/pull-readiness.ts";
import type { OnDefect } from "./defect.ts";
import { PULL_BATCH_SIZE } from "./github-pull-batch.ts";
import type { GithubReader } from "./github-reader-types.ts";
import { ENDS_PASS, RETRY_PAGE } from "./issue-listing.ts";
import {
  PENDING_PAGE,
  type RefreshResult,
  type SourceRefresher,
} from "./refresh.ts";
import type { StoragePort } from "./storage-port.ts";

/** The share a read is charged to: the owner's reserve for deliveries and
 * repairs, or the repository's own background share. */
export type ReadLane = "reserve" | "background";

/** Read what waits for its first full read, before `partition` spends a request
 * on another read. Answers the targets of `partition` that were read. */
export type ReadFirst = (
  partition: string,
  lane: ReadLane,
  signal?: AbortSignal,
) => Promise<readonly string[]>;

export interface FirstReadRepository {
  readonly partition: string;
  readonly repositoryId: string;
  readonly ownerId: string;
}

export interface FirstReadOptions<Repository extends FirstReadRepository> {
  readonly repositories: readonly Repository[];
  /** Whether the Hub reads this repository now. */
  readonly serves: (partition: string) => boolean;
  /** The due pull requests of a repository without a full read. */
  readonly waiting: (repository: Repository) => readonly FirstRead[];
  /** The first page of what deliveries left due. Only that may use the reserve,
   * which publication and repairs need too. */
  readonly storage: StoragePort<"pendingSourceRefreshes">;
  readonly reader: Pick<GithubReader, "read" | "readPulls">;
  readonly refresher: Pick<SourceRefresher, "refreshBatch">;
  readonly nowMs: () => number;
  readonly onDefect: OnDefect;
}

/** How long one look at what waits stands. */
const LOOK_MS = 10_000;
/** The first pause after a read that brought no answer. */
const RETRY_MS = 90_000;
const LONGEST_MS = 3_600_000;

/** The answer after which another read would likely fail in the same way. */
const stopOf = (result: RefreshResult | undefined) =>
  result?.kind === "unread" && RETRY_PAGE.includes(result.reason)
    ? result
    : undefined;

/** Whether the pull request itself could not be read. A spent share says
 * nothing about it. */
const hasFailed = (result: RefreshResult | undefined) =>
  result?.kind === "refused" ||
  (result?.kind === "unread" && !ENDS_PASS.includes(result.reason));

interface Turn {
  running?: Promise<readonly SourceTarget[]> | undefined;
  nextAtMs: number;
}

export function createFirstReads<Repository extends FirstReadRepository>(
  options: FirstReadOptions<Repository>,
): ReadFirst {
  const { reader, refresher, nowMs } = options;
  const byPartition = new Map(
    options.repositories.map((repository) => [
      repository.partition,
      repository,
    ]),
  );
  const byOwner = Map.groupBy(options.repositories, ({ ownerId }) => ownerId);
  const turns = new Map<string, Turn>();
  /** Until when a repository has no background share left. */
  const spent = new Map<string, number>();
  /** The pull requests whose first read failed. They wait behind the others,
   * so one that cannot be read holds up nobody for long. */
  const failed = new Map<string, { failures: number; againAtMs: number }>();
  const keyOf = ({ partition, target }: SourceTarget) =>
    `${partition} ${target}`;

  function noteFailure(target: SourceTarget) {
    const failures = failed.get(keyOf(target))?.failures ?? 0;
    // Longer than the turn's own pause, so the next turn begins with another.
    const pause = Math.min(LONGEST_MS, RETRY_MS * 2 ** (failures + 1));
    failed.set(keyOf(target), {
      failures: failures + 1,
      againAtMs: nowMs() + pause,
    });
  }

  /** What of a repository waits for a first read in this lane. */
  async function waitingIn(repository: Repository, lane: ReadLane) {
    const { partition } = repository;
    if (!options.serves(partition)) return [];
    const waiting = options.waiting(repository);
    if (lane === "background" || waiting.length === 0) return waiting;
    const pending = await options.storage.pendingSourceRefreshes(
      partition,
      PENDING_PAGE,
      nowMs(),
    );
    const named = new Set(pending.map(({ target }) => target));
    return waiting.filter(({ target }) => named.has(target));
  }

  /** What waits for the owner's first reads, the longest wait first. */
  async function look(ownerId: string, lane: ReadLane): Promise<FirstRead[]> {
    const waiting: FirstRead[] = [];
    for (const repository of byOwner.get(ownerId) ?? [])
      waiting.push(...(await waitingIn(repository, lane)));
    const now = nowMs();
    const known = new Set(waiting.map(keyOf));
    for (const [key, { againAtMs }] of failed)
      if (againAtMs <= now - LONGEST_MS && !known.has(key)) failed.delete(key);
    return waiting
      .filter(
        (first) =>
          (failed.get(keyOf(first))?.againAtMs ?? 0) <= now &&
          (lane === "reserve" || (spent.get(first.partition) ?? 0) <= now),
      )
      .sort((a, b) => a.sinceMs - b.sinceMs);
  }

  /** Read some pull requests of one repository. A spent share leaves no gap, so
   * the other lane can still read them. */
  function readSome(
    { repositoryId }: Repository,
    batch: readonly SourceTarget[],
    lane: ReadLane,
    signal?: AbortSignal,
  ): Promise<readonly RefreshResult[]> {
    return refresher.refreshBatch(
      batch,
      (idle) =>
        lane === "background"
          ? reader.readPulls(repositoryId, idle, signal)
          : Promise.all(
              idle.map((target) => reader.read(target, signal, "repair")),
            ),
      signal,
    );
  }

  /** Take the answers of one batch. Answers why no other read can follow, if
   * none can. */
  function take(
    batch: readonly SourceTarget[],
    results: readonly RefreshResult[],
    done: SourceTarget[],
  ) {
    for (const result of results)
      if (result.kind === "refused")
        options.onDefect({
          stage: "refresh",
          partition: batch[0]?.partition ?? "work",
          cause: result.code,
        });
    // A pull request that another loop reads just now is left out of them, so
    // nothing says which answer is whose.
    if (results.length === batch.length) {
      done.push(...batch.filter((_, at) => !stopOf(results[at])));
      for (const target of batch.filter((_, at) => hasFailed(results[at])))
        noteFailure(target);
    }
    return results.map(stopOf).find((stop) => stop !== undefined);
  }

  /** Read all that waits. Answers when to look again. */
  async function readWaiting(
    ownerId: string,
    lane: ReadLane,
    done: SourceTarget[],
    signal?: AbortSignal,
  ): Promise<number> {
    let queue = await look(ownerId, lane);
    for (;;) {
      const partition = queue[0]?.partition;
      const repository = partition && byPartition.get(partition);
      if (!repository || signal?.aborted) return nowMs() + LOOK_MS;
      const batch = queue
        .filter((first) => first.partition === partition)
        .slice(0, lane === "background" ? PULL_BATCH_SIZE : 1)
        .map(({ target }) => ({ partition, target }));
      const stopped = take(
        batch,
        await readSome(repository, batch, lane, signal),
        done,
      );
      const taken = new Set(batch.map(({ target }) => target));
      queue = queue.filter(
        (first) => first.partition !== partition || !taken.has(first.target),
      );
      if (!stopped) continue;
      const now = nowMs();
      const untilMs = Math.min(
        stopped.holdUntilAtMs ?? now + RETRY_MS,
        now + LONGEST_MS,
      );
      // Only the repository's own share says nothing about the others.
      if (lane === "reserve" || stopped.reason !== "budget-exhausted")
        return untilMs;
      spent.set(partition, untilMs);
      queue = queue.filter((first) => first.partition !== partition);
    }
  }

  return async (partition, lane, signal) => {
    const ownerId = byPartition.get(partition)?.ownerId;
    if (ownerId === undefined) return [];
    const key = `${lane} ${ownerId}`;
    const turn: Turn = turns.get(key) ?? { nextAtMs: 0 };
    turns.set(key, turn);
    // Loops that come together share one turn, so none reads ahead of it.
    if (!turn.running) {
      const now = nowMs();
      // A clock that went back must not keep the turn away for longer.
      if (turn.nextAtMs > now && turn.nextAtMs <= now + LONGEST_MS) return [];
      const done: SourceTarget[] = [];
      turn.running = readWaiting(ownerId, lane, done, signal)
        .then((nextAtMs) => {
          turn.nextAtMs = nextAtMs;
          return done;
        })
        .finally(() => {
          turn.running = undefined;
        });
    }
    const read = await turn.running;
    return read
      .filter((target) => target.partition === partition)
      .map(({ target }) => target);
  };
}
