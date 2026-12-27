// Scope: capture transition keys at a fixed Hub decision boundary, then
// rebuild the ready-count index in bounded turns before delivery resumes.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import {
  type BoundRepository,
  repositoryNameOf,
  repositoryScope,
} from "../adapters/viewer/work-rows.ts";
import { FEED_DECISIONS } from "../storage/feed-changes.ts";
import type { FeedPosition, RecoveredHubStorage } from "../storage/index.ts";
import type { PushSeedCapture } from "../storage/push-seed.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { WorkRepository } from "../storage/work-repositories.ts";
import { inspectChangedWork, type PullReadyUpdate } from "./events.ts";
import type { SeedPull } from "./seed-store.ts";
import type { PushStore } from "./store.ts";

const PULLS_PER_TURN = 4;
const SEED_WRITES_PER_TURN = 8;

type PushWorkReads = Pick<
  RecoveredHubStorage,
  "workItem" | "escalatedEffectsOf" | "mergeWishOf"
>;
type PushSeedReads = PushWorkReads & Pick<RecoveredHubStorage, "openPullIds">;

export interface PushWorkScope {
  readonly repoNameOf: ReturnType<typeof repositoryNameOf>;
  readonly allRepositories: readonly WorkRepository[];
}

export function pushWorkScope(
  repositories: readonly BoundRepository[],
): PushWorkScope {
  return {
    repoNameOf: repositoryNameOf(repositories),
    allRepositories: repositoryScope(repositories),
  };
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
  const work = reads.workItem(workId, scope.allRepositories, sharedOpenings);
  const repoId = work && scope.repoNameOf(work.item);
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
  signal?: AbortSignal,
) {
  let after: Parameters<PushSeedReads["openPullIds"]>[1];
  do {
    await nextTurn();
    if (signal?.aborted) return;
    const page = reads.openPullIds(
      scope.allRepositories,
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
  if (signal.aborted) return;
  while (
    measureLoopWork(() => env.store.clearReadyPullBatch(SEED_WRITES_PER_TURN))
  ) {
    await nextTurn();
    if (signal.aborted) return;
  }
  for await (const { workIds } of openPullPages(env.storage, env, signal)) {
    if (signal.aborted) return;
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

/** Capture the baseline while the Hub writer holds the boundary. */
function captureEntries(
  reads: PushSeedReads,
  scope: PushWorkScope,
  workIds: readonly string[],
  { serial, atMs }: FeedPosition,
): SeedPull[] {
  return workIds.flatMap((workId) => {
    const work = inspectPushWork(reads, scope, workId, serial, atMs);
    if (!work?.readyPull) return [];
    const keys = work.events.map((event) => event.dedupKey);
    return work.readyPull.expiresAtMs !== null || keys.length > 0
      ? [{ ...work.readyPull, keys }]
      : [];
  });
}

function capturePushSeed(
  storage: SeedEnvironment["storage"],
  scope: PushWorkScope,
  signal?: AbortSignal,
): Promise<PushSeedCapture | undefined> {
  return storage.withPushSeedBoundary(async (reads, at) => {
    if (signal?.aborted) return undefined;
    const entries: SeedPull[] = [];
    for await (const { workIds } of openPullPages(reads, scope, signal)) {
      measureLoopWork(() => {
        entries.push(...captureEntries(reads, scope, workIds, at));
      });
    }
    if (signal?.aborted) return undefined;
    return { at, entries };
  }, signal);
}

/** Capture a missing or expired baseline before startup can decide new work.
 * The delivery worker stages and applies the committed capture afterwards. */
export async function preparePushSeed(
  storage: SeedEnvironment["storage"] &
    Pick<RecoveredHubStorage, "feedPosition">,
  store: PushStore | undefined,
  repositories: readonly BoundRepository[],
  nowMs: number,
): Promise<boolean> {
  if (!store || store.seed.boundary()) return true;
  const last = store.lastSerial();
  if (
    last !== undefined &&
    storage.feedPosition(nowMs).serial - last <= FEED_DECISIONS
  )
    return true;
  return Boolean(
    storage.pushSeedBoundary() ??
      (await capturePushSeed(storage, pushWorkScope(repositories))),
  );
}

/** Seeds the companion store from one boundary. Each call goes on from where
 * the last one stopped or failed, and answers with the time of the boundary
 * once the store holds all of it. */
export function createPushSeed(env: SeedEnvironment) {
  const seed = env.store.seed;
  async function save(
    { at, entries }: PushSeedCapture,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    while (
      measureLoopWork(() => seed.discardUnsealedBatch(SEED_WRITES_PER_TURN))
    ) {
      await nextTurn();
      if (signal.aborted) return false;
    }
    for (let from = 0; from < entries.length; from += SEED_WRITES_PER_TURN) {
      await nextTurn();
      if (signal.aborted) return false;
      measureLoopWork(() =>
        seed.stage(entries.slice(from, from + SEED_WRITES_PER_TURN)),
      );
    }
    if (signal.aborted) return false;
    measureLoopWork(() => seed.seal(at));
    return true;
  }

  async function resumeOrCapture(signal: AbortSignal): Promise<void> {
    if (signal.aborted || seed.boundary()) return;
    const durable =
      env.storage.pushSeedBoundary() ??
      (await capturePushSeed(env.storage, env, signal));
    if (durable) await save(durable, signal);
  }

  return async (signal: AbortSignal): Promise<number | undefined> => {
    await resumeOrCapture(signal);
    if (signal.aborted) return undefined;

    const captured = seed.boundary();
    if (!captured || signal.aborted || !(await env.storage.ready()))
      return undefined;
    while (!signal.aborted) {
      await nextTurn();
      if (signal.aborted) return undefined;
      if (
        measureLoopWork(() => seed.applyBatch(captured, SEED_WRITES_PER_TURN))
      ) {
        if (signal.aborted) return undefined;
        await env.storage.clearPushSeedBoundary(signal);
        return captured.atMs;
      }
    }
    return undefined;
  };
}
