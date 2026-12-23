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
  onSerial?: (serial: number) => void,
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
      onSerial?.(serial);
      const pullIds = read.openPullIds(allRepositoryIds);
      for (const [index, workId] of pullIds.entries()) {
        if (index > 0) {
          const full = index % BASELINE_CHUNK === 0;
          if (full) stage();
          await turn(full);
        }
        const work = read.workItem(workId, allRepositoryIds);
        if (!work) continue;
        const repoId = repoNames.get(work.item.repositoryId ?? "");
        if (!repoId) continue;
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
