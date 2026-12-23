// Scope: capture transition keys at a fixed Hub decision boundary, then
// rebuild the ready-count index in bounded turns before delivery resumes.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { SharedPullOpenings } from "../storage/publication.ts";
import type { SourceItemRef } from "../storage/source-model.ts";
import { inspectChangedWork, type PullReadyUpdate } from "./events.ts";
import type { SeedPull } from "./seed-store.ts";
import type { PushStore } from "./store.ts";

const PULLS_PER_TURN = 4;
const SEED_WRITES_PER_TURN = 8;

type PushWorkReads = Pick<
  RecoveredHubStorage,
  "openPullIds" | "workItem" | "escalatedEffectsOf" | "mergeWishOf"
>;

export interface PushWorkScope {
  readonly repoNames: ReadonlyMap<string, string>;
  readonly allRepositoryIds: readonly string[];
}

interface SeedEnvironment extends PushWorkScope {
  readonly storage: PushWorkReads &
    Pick<RecoveredHubStorage, "ready" | "withPushSeedBoundary">;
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
  reads: PushWorkReads,
  scope: PushWorkScope,
  signal?: AbortSignal,
) {
  let after: SourceItemRef | undefined;
  do {
    await nextTurn();
    if (signal?.aborted) return;
    const page = reads.openPullIds(
      scope.allRepositoryIds,
      after,
      PULLS_PER_TURN,
    );
    yield page.workIds;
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
  for await (const workIds of openPullPages(env.storage, env, signal)) {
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

export async function seedPushBoundary(
  env: SeedEnvironment,
  signal: AbortSignal,
): Promise<number | undefined> {
  const seed = env.store.seed;
  if (!seed.boundary()) {
    await env.storage.withPushSeedBoundary(async (reads, at) => {
      if (signal.aborted || seed.boundary()) return;
      while (
        measureLoopWork(() => seed.discardUnsealedBatch(SEED_WRITES_PER_TURN))
      ) {
        await nextTurn();
        if (signal.aborted) return;
      }
      // Finish sealing once capture starts, even on a graceful stop. A
      // process exit before sealing also stops the writer at this boundary.
      for await (const workIds of openPullPages(reads, env)) {
        measureLoopWork(() => {
          const entries: SeedPull[] = [];
          for (const workId of workIds) {
            const found = inspectPushWork(
              reads,
              env,
              workId,
              at.serial,
              at.atMs,
            );
            const ready = found?.readyPull;
            if (
              found &&
              ready &&
              (ready.expiresAtMs !== null || found.events.length)
            ) {
              entries.push({
                ...ready,
                keys: found.events.map((event) => event.dedupKey),
              });
            }
          }
          seed.stage(entries);
        });
      }
      measureLoopWork(() => seed.seal(at));
    });
  }

  const captured = seed.boundary();
  if (!captured || !(await env.storage.ready())) return undefined;
  while (!signal.aborted) {
    await nextTurn();
    if (signal.aborted) return undefined;
    if (measureLoopWork(() => seed.applyBatch(captured, SEED_WRITES_PER_TURN)))
      return captured.atMs;
  }
  return undefined;
}
