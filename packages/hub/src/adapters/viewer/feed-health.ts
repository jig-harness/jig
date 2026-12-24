// Scope: who is sent Health in the viewer's feed, how a change of it is noticed,
// and the Health that the first page of each kept snapshot was sent with.
import { createHash } from "node:crypto";
import type {
  ViewerHealthSummary,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import { SNAPSHOT_LIFETIME_MS } from "../../storage/index.ts";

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

/** The later pages are of the same moment as the first, and building Health anew
 * for each of them costs more than their rows. It is kept by watermark for as
 * long as the storage keeps the snapshot. A page is sent only after the storage
 * has found that its snapshot belongs to the viewer who asks. */
export function createFirstHealth(now: () => number) {
  const kept = new Map<
    number,
    { readonly health: ViewerHealthSummary; readonly until: number }
  >();
  return {
    of: (watermark: number) => kept.get(watermark)?.health,
    /** A snapshot without Health also ends what its number stood for before. */
    remember(watermark: number, health: ViewerHealthSummary | undefined) {
      const atMs = now();
      for (const [other, { until }] of kept)
        if (until <= atMs) kept.delete(other);
      kept.delete(watermark);
      if (health)
        kept.set(watermark, { health, until: atMs + SNAPSHOT_LIFETIME_MS });
    },
  };
}
