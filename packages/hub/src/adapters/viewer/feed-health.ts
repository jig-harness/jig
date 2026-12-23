// Scope: who is sent Health in the viewer's feed, how a change of it is noticed,
// and the Health that the first page of each kept snapshot was sent with.
import { createHash } from "node:crypto";
import type {
  ViewerHealthSummary,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";

type Views = ViewerSnapshotRequest["payload"]["views"];

export const healthStampOf = (health: ViewerHealthSummary) =>
  createHash("sha256").update(JSON.stringify(health)).digest("base64url");
export const watchesHealth = (views: Readonly<Views>) =>
  views.includes("health") || views.includes("work") || views.includes("inbox");
export const watchesInbox = (views: Readonly<Views>) => views.includes("inbox");
export const canSeeHealth = (access: ViewerAccess, views: Readonly<Views>) =>
  views.includes("health") &&
  (access.capabilities.includes("health.read") ||
    access.capabilities.includes("fleet.read"));

/** Snapshots remembered. Another one's later pages read Health themselves. */
const MAX_SNAPSHOTS = 64;

/** The later pages are of the same moment as the first, and building Health anew
 * for each of them costs more than their rows. It is kept by watermark, which no
 * two snapshots share. A page is sent only after the storage has found that its
 * snapshot belongs to the viewer who asks. */
export function createFirstHealth() {
  const kept = new Map<number, ViewerHealthSummary>();
  return {
    of: (watermark: number) => kept.get(watermark),
    remember(watermark: number, health: ViewerHealthSummary) {
      kept.set(watermark, health);
      const [oldest] = kept.keys();
      if (kept.size > MAX_SNAPSHOTS && oldest !== undefined)
        kept.delete(oldest);
    },
  };
}
