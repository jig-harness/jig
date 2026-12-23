// Scope: seed push badges and first-seen serials from one hub snapshot.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { ReadyBaseline } from "./baseline-writes.ts";
import { inspectChangedWork } from "./events.ts";
import type { PushStore } from "./store.ts";

const BASELINE_CHUNK = 8;

interface BaselineEnv {
  readonly storage: Pick<RecoveredHubStorage, "readPushSnapshot">;
  readonly store: PushStore;
  readonly repoNames: ReadonlyMap<string, string>;
  readonly allRepositoryIds: readonly string[];
}

/** One-time startup / delta-gap seeding of ready-PR index and existing
 * transition baselines so pre-existing ready PRs appear in badge counts
 * without firing false notices on later unrelated edits. */
export async function seedOpenPullBaselines(
  env: BaselineEnv,
  nowMs: number,
  signal: AbortSignal,
): Promise<number> {
  const { storage, store, repoNames, allRepositoryIds } = env;
  using staged = measureLoopWork(() => store.stageBaselines());
  const readyEntries: ReadyBaseline[] = [];
  const baselineKeys: string[] = [];
  const stage = () => {
    measureLoopWork(() => staged.add(readyEntries, baselineKeys));
    readyEntries.length = 0;
    baselineKeys.length = 0;
  };
  const serial = await storage.readPushSnapshot(
    nowMs,
    async (read, turn) => {
      const { serial } = read.feedPosition(nowMs);
      const pullIds = read.openPullIds(allRepositoryIds);
      const inspect = (workId: string) => {
        const work = read.workItem(workId, allRepositoryIds);
        if (!work) return;
        const repoId = repoNames.get(work.item.repositoryId ?? "");
        if (!repoId) return;
        const mergeWish = read.mergeWishOf(workId);
        const inspected = inspectChangedWork({
          work,
          repoId,
          serial,
          nowMs,
          escalatedReservations: read.escalatedEffectsOf(workId),
          ...(mergeWish ? { mergeWish } : {}),
        });
        if (inspected.readyPull?.expiresAtMs) {
          readyEntries.push({
            workId,
            repoId,
            expiresAtMs: inspected.readyPull.expiresAtMs,
          });
        }
        for (const event of inspected.events) {
          baselineKeys.push(event.dedupKey);
        }
      };
      for (const [index, workId] of pullIds.entries()) {
        if (index > 0) {
          const full = index % BASELINE_CHUNK === 0;
          if (full) stage();
          await turn(full);
        }
        inspect(workId);
      }
      stage();
      return serial;
    },
    signal,
  );
  signal.throwIfAborted();
  measureLoopWork(() => staged.publish(serial, nowMs));
  return serial;
}
