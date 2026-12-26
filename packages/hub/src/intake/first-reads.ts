// Scope: whose pull request is read next. The repositories of one owner spend
// one allowance, and each has loops of its own. Before a loop reads a pull
// request again, the pull requests of that owner that never had a full read
// get theirs, the longest wait first. No request is added: each was due, and
// is charged to the share its own loop would have used.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type { SourceTarget } from "../storage/index.ts";
import type { FirstRead } from "../storage/pull-readiness.ts";
import type { OnDefect } from "./defect.ts";
import { PULL_BATCH_SIZE } from "./github-pull-batch.ts";
import type { GithubReader } from "./github-reader-types.ts";
import { ENDS_PASS, RETRY_PAGE } from "./issue-listing.ts";
import type { ReadFirst } from "./read-first.ts";
import type { RefreshResult, SourceRefresher } from "./refresh.ts";
import type { StoragePort } from "./storage-port.ts";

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
  readonly storage: StoragePort<"partitionHead">;
  readonly reader: Pick<GithubReader, "read" | "readPulls">;
  readonly refresher: Pick<SourceRefresher, "refreshBatch">;
  readonly nowMs: () => number;
  readonly onDefect: OnDefect;
}

/** A turn that read so many pull requests begins no other batch. */
const TURN_READS = 20;
/** How long an unchanged repository's list stands. Only the end of a hold can
 * add to it without a decision. */
const LIST_MS = 1_000;
/** The first pause after a read that brought no whole answer. */
const RETRY_MS = 90_000;
const LONGEST_MS = 3_600_000;
/** After so many faults in a row it is not the pull request's own. */
const FAULTS = 3;

const keyOf = ({ partition, target }: SourceTarget) => `${partition} ${target}`;

/** Why this read got no answer, if another one may fail in the same way. */
const stopOf = (result: RefreshResult | undefined) =>
  result?.kind === "unread" && RETRY_PAGE.includes(result.reason)
    ? result
    : undefined;

type Stop = NonNullable<ReturnType<typeof stopOf>>;

/** The share a read is charged to: the owner's reserve for deliveries and
 * repairs, or the repository's own background share. */
type Lane = "reserve" | "background";
type Waiting = FirstRead & { readonly lane: Lane };

/** What the first reads of one owner's repositories know of each other. */
function createOwnerTurns<Repository extends FirstReadRepository>(
  repositories: readonly Repository[],
  options: FirstReadOptions<Repository>,
) {
  const { reader, refresher, storage, nowMs } = options;
  const byPartition = new Map(
    repositories.map((repository) => [repository.partition, repository]),
  );
  /** Until when a lane, or one repository's part of it, has no share left. */
  const closed = new Map<string, number>();
  /** The pull requests read ahead that still have no full read. They wait
   * behind the others, so one that cannot be read holds up nobody for long. */
  const paused = new Map<string, { reads: number; againAtMs: number }>();
  const lists = new Map<
    string,
    { heads: string; atMs: number; rows: readonly FirstRead[] }
  >();
  let faults = 0;

  /** A clock that went back must not keep anything away for longer. */
  const isAhead = (untilMs = 0) =>
    untilMs > nowMs() && untilMs <= nowMs() + LONGEST_MS;

  async function listOf(repository: Repository) {
    const { partition } = repository;
    if (!options.serves(partition)) return [];
    // Openings are decided in `work`, all else in the repository's partition.
    const partitionHead = await storage.partitionHead(partition);
    const workHead = await storage.partitionHead("work");
    return measureLoopWork(() => {
      const heads = JSON.stringify([partitionHead, workHead]);
      const known = lists.get(partition);
      const age = nowMs() - (known?.atMs ?? 0);
      if (known?.heads === heads && age >= 0 && age < LIST_MS)
        return known.rows;
      const rows = options.waiting(repository);
      lists.set(partition, { heads, atMs: nowMs(), rows });
      return rows;
    });
  }

  function laneOf({ partition, delivered }: FirstRead): Lane | undefined {
    if (delivered && !isAhead(closed.get("reserve"))) return "reserve";
    return isAhead(closed.get("background")) || isAhead(closed.get(partition))
      ? undefined
      : "background";
  }

  /** What can be read now, the longest wait first. */
  async function look(begun: ReadonlySet<string>): Promise<Waiting[]> {
    const rows: FirstRead[] = [];
    for (const repository of repositories)
      rows.push(...(await listOf(repository)));
    return measureLoopWork(() => {
      const known = new Set(rows.map(keyOf));
      // A failed read's own hold hides it too, so its count is kept for longer.
      for (const [key, { againAtMs }] of paused)
        if (againAtMs <= nowMs() - LONGEST_MS && !known.has(key))
          paused.delete(key);
      return rows
        .flatMap((row) => {
          const lane = laneOf(row);
          return lane &&
            !begun.has(`${lane} ${keyOf(row)}`) &&
            !isAhead(paused.get(keyOf(row))?.againAtMs)
            ? [{ ...row, lane }]
            : [];
        })
        .sort((a, b) => a.sinceMs - b.sinceMs);
    });
  }

  /** The first in the queue, with those right behind it that one request can
   * read too. None goes ahead of another repository's longer wait. */
  function batchOf(queue: readonly Waiting[]): readonly Waiting[] {
    const [head] = queue;
    const other = queue.findIndex(
      ({ partition, lane }) =>
        partition !== head?.partition || lane !== head.lane,
    );
    return queue.slice(
      0,
      Math.min(
        other < 0 ? queue.length : other,
        head?.lane === "background" ? PULL_BATCH_SIZE : 1,
      ),
    );
  }

  /** Read one batch. A pull request that another loop reads just now is left
   * out. A spent share leaves no gap, so the other lane can still read it. */
  async function readBatch(
    batch: readonly Waiting[],
    { lane, partition }: Waiting,
    signal?: AbortSignal,
  ) {
    let asked: readonly SourceTarget[] = [];
    const repositoryId = byPartition.get(partition)?.repositoryId ?? "";
    const results = await refresher.refreshBatch(
      batch.map(({ target }) => ({ partition, target })),
      (idle) => {
        asked = idle;
        return lane === "background"
          ? reader.readPulls(repositoryId, idle, signal)
          : Promise.all(
              idle.map((target) => reader.read(target, signal, "repair")),
            );
      },
      signal,
    );
    return asked.flatMap((target, at) => {
      const result = results[at];
      return result ? [{ target, result }] : [];
    });
  }

  function pause(target: SourceTarget) {
    const reads = (paused.get(keyOf(target))?.reads ?? 0) + 1;
    paused.set(keyOf(target), {
      reads,
      againAtMs: nowMs() + Math.min(LONGEST_MS, RETRY_MS * 2 ** reads),
    });
  }

  /** Close what this answer says is spent. */
  function close(
    { reason, holdUntilAtMs }: Stop,
    { lane, partition }: Waiting,
  ) {
    const untilMs = Math.min(
      holdUntilAtMs ?? nowMs() + RETRY_MS,
      nowMs() + LONGEST_MS,
    );
    // Only the repository's own share says nothing about the others, and the
    // forge's balance keeps more back from background reads than from these.
    if (reason === "budget-exhausted" && lane === "background")
      closed.set(partition, untilMs);
    else if (reason === "budget-exhausted") closed.set("reserve", untilMs);
    else {
      closed.set("background", untilMs);
      if (lane === "reserve" || reason !== "quota-wait")
        closed.set("reserve", untilMs);
    }
  }

  function take(
    { target, result }: { target: SourceTarget; result: RefreshResult },
    head: Waiting,
  ): boolean {
    if (result.kind === "refused")
      options.onDefect({
        stage: "refresh",
        partition: target.partition,
        cause: result.code,
      });
    const stop = stopOf(result);
    if (stop && ENDS_PASS.includes(stop.reason)) {
      close(stop, head);
      return false;
    }
    // One that has its full read now is in no later list.
    pause(target);
    faults = stop ? faults + 1 : 0;
    if (stop && faults >= FAULTS) {
      faults = 0;
      // Its hold is its own, and can be far longer than an outage.
      close({ ...stop, holdUntilAtMs: null }, head);
    }
    return true;
  }

  return async function turn(signal?: AbortSignal) {
    const read: SourceTarget[] = [];
    const begun = new Set<string>();
    let answers = 0;
    while (!signal?.aborted) {
      // Every batch follows a new look, and so does the end of the turn.
      const batch = batchOf(await look(begun));
      const [head] = batch;
      if (!head) break;
      if (answers >= TURN_READS) return { read, more: true };
      for (const row of batch) begun.add(`${row.lane} ${keyOf(row)}`);
      const batchAnswers = await readBatch(batch, head, signal);
      measureLoopWork(() => {
        for (const answer of batchAnswers)
          if (take(answer, head)) answers = read.push(answer.target);
      });
    }
    return { read, more: false };
  };
}

export function createFirstReads<Repository extends FirstReadRepository>(
  options: FirstReadOptions<Repository>,
): ReadFirst {
  type Turn = ReturnType<typeof createOwnerTurns>;
  const turns = new Map<string, Turn>();
  for (const [, repositories] of Map.groupBy(
    options.repositories,
    ({ ownerId }) => ownerId,
  )) {
    const turn = createOwnerTurns(repositories, options);
    let running: ReturnType<Turn> | undefined;
    // Loops that come together share one turn, so none reads ahead of it.
    const shared: Turn = (signal) =>
      (running ??= turn(signal).finally(() => {
        running = undefined;
      }));
    for (const { partition } of repositories) turns.set(partition, shared);
  }
  return async (partition, signal) => {
    const answer = await turns.get(partition)?.(signal);
    return {
      read: (answer?.read ?? [])
        .filter((target) => target.partition === partition)
        .map(({ target }) => target),
      more: answer?.more ?? false,
    };
  };
}
