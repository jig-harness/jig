import { canonicalJson } from "./records.ts";
import type { RecoveredHubStorage } from "./recovered.ts";
import { sourceItemOf } from "./work-id.ts";

/** Keep why no host may take work now, until it is offered to one. */
export async function keepWorkProviderRefusal(
  storage: RecoveredHubStorage,
  workId: string,
  reason: string,
) {
  const ref = sourceItemOf(workId);
  if (!ref) return;
  const source = { partition: ref.partition, target: ref.item };
  const { watermark } = storage.captureSourceTarget(source);
  if (watermark < 1) return;
  const target = canonicalJson([ref.partition, ref.item]);
  await storage.keepDispatchBaseRefusal(
    { workId, target },
    source,
    watermark,
    reason,
  );
}
