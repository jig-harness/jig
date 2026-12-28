// Scope: who is sent Health in the viewer's feed, how a change of it is noticed,
// and the Health that the first page of each kept snapshot was sent with.
import { createHash } from "node:crypto";
import type {
  ViewerHealthSummary,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import {
  type RecoveredHubStorage,
  SNAPSHOT_LIFETIME_MS,
} from "../../storage/index.ts";
import { accountHealth } from "./account-budgets.ts";
import type { FeedQuery as Query } from "./feed-read-slices.ts";
import type { createHostCapacity } from "./host-capacity.ts";
import { withInboxTruncation } from "./inbox-items.ts";
import type { BoundRepository, workRows } from "./work-rows.ts";

type Views = ViewerSnapshotRequest["payload"]["views"];

export const healthStampOf = (health: ViewerHealthSummary) =>
  createHash("sha256").update(JSON.stringify(health)).digest("base64url");
export const watchesHealth = (views: Readonly<Views>) =>
  views.includes("health") || views.includes("work") || views.includes("inbox");
export const watchesInbox = (views: Readonly<Views>) => views.includes("inbox");
const canSeeHealth = (access: ViewerAccess, views: Readonly<Views>) =>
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

const HEALTH = ["health.read", "fleet.read"] as const;
const idsOf = (repositories: readonly BoundRepository[]) =>
  repositories.map(({ repositoryId }) => repositoryId);

export interface HealthSources {
  readonly budgetHealth?:
    | ((
        repositoryIds: readonly string[],
      ) => ViewerHealthSummary["sourceBudgetWaits"])
    | undefined;
  /** What is held back from the sources of these repositories, and which of
   * them are short of facts. A Hub that reads no sources may report refusals
   * alone. */
  readonly sourceHealth?:
    | ((repositoryIds: readonly string[]) => Partial<ViewerHealthSummary>)
    | undefined;
}

/** At most 64, as the contract says. What only the summary knows comes first. */
const degradedIn = (
  { degradedSources }: ViewerHealthSummary,
  source: Partial<ViewerHealthSummary> | undefined,
) => [...degradedSources, ...(source?.degradedSources ?? [])].slice(0, 64);

/** Health as one viewer may know it. */
export function healthReader({
  storage,
  given,
  scope,
  now,
  fleet,
  budgetHealth,
  sourceHealth,
}: HealthSources &
  Pick<ReturnType<typeof workRows>, "given" | "scope"> & {
    readonly storage: Parameters<typeof accountHealth>[0] &
      Pick<RecoveredHubStorage, "quarantine" | "escalatedWork" | "isWorkIn">;
    readonly now: () => number;
    readonly fleet: Pick<ReturnType<typeof createHostCapacity>, "summary">;
  }) {
  return function health(
    access: ViewerAccess,
    query: Query,
    inboxTruncated = false,
  ) {
    const { views } = query;
    const summary: ViewerHealthSummary = {
      quarantineActive: false,
      activeHosts: 0,
      degradedSources: [],
      escalatedEffects: 0,
    };
    if (watchesHealth(views))
      Object.assign(
        summary,
        accountHealth(
          storage,
          access,
          given(access, undefined, "work.read", ...HEALTH),
          views.includes("health"),
          now(),
        ),
      );
    const truncated = watchesInbox(views) && inboxTruncated;
    if (!canSeeHealth(access, views)) {
      const source =
        watchesInbox(views) && access.capabilities.includes("health.read")
          ? sourceHealth?.(
              idsOf(
                given(
                  access,
                  query.repoId === null ? undefined : [query.repoId],
                  "health.read",
                ),
              ),
            )
          : undefined;
      return {
        ...summary,
        degradedSources: withInboxTruncation(
          degradedIn(summary, source),
          truncated,
        ),
      };
    }
    const sourceBudgetWaits = budgetHealth?.(
      idsOf(given(access, undefined, ...HEALTH)),
    );
    const source = access.capabilities.includes("health.read")
      ? sourceHealth?.(idsOf(given(access, undefined, "health.read")))
      : undefined;
    return {
      ...summary,
      ...(sourceBudgetWaits?.length ? { sourceBudgetWaits } : {}),
      ...(source ?? {}),
      degradedSources: withInboxTruncation(
        degradedIn(summary, source),
        truncated,
      ),
      quarantineActive: storage.quarantine().active,
      ...fleet.summary(access),
      escalatedEffects: storage
        .escalatedWork()
        .filter((workId) => storage.isWorkIn(workId, scope(access))).length,
    };
  };
}
