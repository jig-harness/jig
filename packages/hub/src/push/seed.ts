// Scope: capture transition keys at a fixed Hub decision boundary, then
// rebuild the ready-count index in bounded turns before delivery resumes.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type { FeedPosition, RecoveredHubStorage } from "../storage/index.ts";
import type { PushSeedCapture } from "../storage/push-seed.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { SourceItemRef } from "../storage/source-model.ts";
import { inspectChangedWork, type PullReadyUpdate } from "./events.ts";
import type { SeedPull } from "./seed-store.ts";
import type { PushStore } from "./store.ts";

const PULLS_PER_TURN = 4;
const SEED_WRITES_PER_TURN = 8;

type PushWorkReads = Pick<
  RecoveredHubStorage,
  "workItem" | "escalatedEffectsOf" | "mergeWishOf"
>;
type PushSeedReads = PushWorkReads &
  Pick<RecoveredHubStorage, "openPullIds" | "pushTransitionsSince">;

export interface PushWorkScope {
  readonly repoNames: ReadonlyMap<string, string>;
  readonly allRepositoryIds: readonly string[];
}

/** What one boundary showed. It is kept in memory until the store has sealed
 * it, so that a retry does not take a later boundary in its place. */
interface SeedCapture {
  readonly at: FeedPosition;
  readonly entries: SeedPull[];
  /** The last item that was read. */
  after?: SourceItemRef | undefined;
  complete: boolean;
}

interface SeedEnvironment extends PushWorkScope {
  readonly storage: PushSeedReads &
    Pick<
      RecoveredHubStorage,
      | "ready"
      | "withPushSeedBoundary"
      | "pushSeedBoundary"
      | "clearPushSeedBoundary"
    >;
  readonly store: PushStore;
}

export function inspectPushWork(
  reads: PushWorkReads,
  scope: PushWorkScope,
  workId: string,
  serial: number,
  nowMs: number,
  sharedOpenings?: SharedPullOpenings,
) {
  const work = reads.workItem(workId, scope.allRepositoryIds, sharedOpenings);
  const repoId = scope.repoNames.get(work?.item.repositoryId ?? "");
  if (!work || !repoId) return undefined;
  const mergeWish = workId.startsWith("pull:")
    ? reads.mergeWishOf(workId)
    : undefined;
  return inspectChangedWork({
    work,
    repoId,
    serial,
    nowMs,
    escalatedReservations: reads.escalatedEffectsOf(workId),
    ...(mergeWish ? { mergeWish } : {}),
  });
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function* openPullPages(
  reads: PushSeedReads,
  scope: PushWorkScope,
  start?: SourceItemRef,
  signal?: AbortSignal,
) {
  let after = start;
  do {
    await nextTurn();
    if (signal?.aborted) return;
    const page = reads.openPullIds(
      scope.allRepositoryIds,
      after,
      PULLS_PER_TURN,
    );
    yield page;
    after = page.after;
  } while (after);
}

function installReadyPull(store: PushStore, ready: PullReadyUpdate): void {
  if (ready.expiresAtMs !== null)
    store.setReadyPull(ready.workId, ready.repoId, ready.expiresAtMs);
}

export async function refreshReadyPulls(
  env: SeedEnvironment,
  nowMs: number,
  signal: AbortSignal,
): Promise<void> {
  while (
    measureLoopWork(() => env.store.clearReadyPullBatch(SEED_WRITES_PER_TURN))
  ) {
    await nextTurn();
    if (signal.aborted) return;
  }
  for await (const { workIds } of openPullPages(
    env.storage,
    env,
    undefined,
    signal,
  )) {
    measureLoopWork(() => {
      for (const workId of workIds) {
        const ready = inspectPushWork(
          env.storage,
          env,
          workId,
          0,
          nowMs,
        )?.readyPull;
        if (ready) installReadyPull(env.store, ready);
      }
    });
  }
}

/** The baseline entries of one page. A resumed capture can meet a pull that
 * was decided on after its boundary. Those keys stay out of the baseline, and
 * the replay from the boundary finds them again. */
function captureEntries(
  reads: PushSeedReads,
  scope: PushWorkScope,
  workIds: readonly string[],
  boundary: number,
  nowMs: number,
): SeedPull[] {
  const found = workIds.flatMap((workId) => {
    const work = inspectPushWork(reads, scope, workId, boundary, nowMs);
    return work?.readyPull
      ? [
          {
            ...work.readyPull,
            keys: work.events.map((event) => event.dedupKey),
          },
        ]
      : [];
  });
  const later = reads.pushTransitionsSince(
    boundary,
    found.flatMap(({ keys }) => keys),
  );
  return found
    .map((entry) => ({
      ...entry,
      keys: entry.keys.filter((key) => !later.has(key)),
    }))
    .filter(({ expiresAtMs, keys }) => expiresAtMs !== null || keys.length > 0);
}

/** Seeds the companion store from one boundary. Each call goes on from where
 * the last one stopped or failed, and answers with the time of the boundary
 * once the store holds all of it. */
export function createPushSeed(env: SeedEnvironment) {
  const seed = env.store.seed;
  let capture: SeedCapture | undefined;

  function storedCapture(): SeedCapture | undefined {
    const durable = env.storage.pushSeedBoundary();
    return durable
      ? { at: durable.at, entries: [...durable.entries], complete: true }
      : undefined;
  }

  async function save({ at, entries }: SeedCapture): Promise<void> {
    while (
      measureLoopWork(() => seed.discardUnsealedBatch(SEED_WRITES_PER_TURN))
    )
      await nextTurn();
    for (let from = 0; from < entries.length; from += SEED_WRITES_PER_TURN) {
      await nextTurn();
      measureLoopWork(() =>
        seed.stage(entries.slice(from, from + SEED_WRITES_PER_TURN)),
      );
    }
    measureLoopWork(() => seed.seal(at));
    capture = undefined;
  }

  async function read(
    reads: PushSeedReads,
    current: SeedCapture,
    nowMs: number,
  ) {
    for await (const { workIds, after } of openPullPages(
      reads,
      env,
      current.after,
    )) {
      measureLoopWork(() => {
        const { serial } = current.at;
        current.entries.push(
          ...captureEntries(reads, env, workIds, serial, nowMs),
        );
        current.after = after;
      });
    }
    current.complete = true;
  }

  async function resumeOrCapture(signal: AbortSignal): Promise<void> {
    if (seed.boundary()) return;
    if (capture?.complete) {
      await save(capture);
      return;
    }
    const durable = storedCapture();
    if (durable) {
      await save(durable);
      return;
    }
    await env.storage.withPushSeedBoundary(async (reads, at) => {
      if (signal.aborted) return undefined;
      // Finish storing once capture starts, even on a graceful stop. A process
      // exit before the boundary is stored also stops the writer at this
      // boundary.
      capture ??= { at, entries: [], complete: false };
      await read(reads, capture, at.atMs);
      return {
        at: capture.at,
        entries: capture.entries,
      } satisfies PushSeedCapture;
    });
    if (capture?.complete) await save(capture);
  }

  return async (signal: AbortSignal): Promise<number | undefined> => {
    await resumeOrCapture(signal);

    const captured = seed.boundary();
    if (!captured || !(await env.storage.ready())) return undefined;
    while (!signal.aborted) {
      await nextTurn();
      if (signal.aborted) return undefined;
      if (
        measureLoopWork(() => seed.applyBatch(captured, SEED_WRITES_PER_TURN))
      ) {
        await env.storage.clearPushSeedBoundary();
        return captured.atMs;
      }
    }
    return undefined;
  };
}
