// Scope: the first page a Hub reads for nobody as soon as its feed is made, so
// that the first viewer after a start finds the statements prepared and the
// code compiled.
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../../storage/index.ts";
import { dashboardState } from "./dashboard-state.ts";
import { snapshotPageRows } from "./feed-page-parts.ts";
import type { FeedQuery } from "./feed-read-slices.ts";
import { type BoundRepository, repositoryScope } from "./work-rows.ts";
import { readWorkSnapshot } from "./work-snapshot.ts";

/** A first page as the dashboard asks for it, with its rounds. */
const QUERY: FeedQuery = {
  activeWork: true,
  views: ["health", "inbox", "merge", "work"],
  repoId: null,
};
const PAGE_ROWS = 200;

export interface FeedWarmUp {
  readonly storage: Pick<
    RecoveredHubStorage,
    "readViewer" | "rowRoundsVisibility"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly pickupLabels: readonly string[];
  readonly recoveryEpoch: number;
  readonly maxRows: number;
  /** What a viewer's page samples in the turn that pins its rows. */
  readonly moment: (access: ViewerAccess, query: FeedQuery) => number;
}

/** Read a first page of every bound repository for nobody and drop it.
 * Nothing is kept or shown, and its dashboard state is its own, so no
 * viewer's is filled. The signal ends it at its next turn. */
export async function warmFeed(
  {
    storage,
    repositories,
    pickupLabels,
    recoveryEpoch,
    maxRows,
    moment,
  }: FeedWarmUp,
  signal: AbortSignal,
): Promise<void> {
  const nobody: ViewerAccess = {
    instanceId: "",
    principalId: "warm-up",
    principalKind: "service",
    audience: "browser",
    grantRevision: 0,
    grantExpiresAtMs: 0,
    scopeDigest: "",
    repositories: repositories.map(({ repoId }) => repoId),
    capabilities: ["work.read", "health.read"],
    fleetScope: "none",
    teamIds: [],
    visibleHostIds: [],
  };
  // Nobody may read every bound repository.
  const scope = repositoryScope(repositories);
  const built = await readWorkSnapshot(
    storage,
    repositories,
    QUERY,
    nobody,
    scope,
    repositories.map(({ repositoryId }) => repositoryId),
    maxRows,
    () => moment(nobody, QUERY),
    signal,
    dashboardState(repositories, pickupLabels, recoveryEpoch),
    true,
    scope,
  );
  signal.throwIfAborted();
  if (built)
    snapshotPageRows(
      storage,
      repositories,
      nobody,
      built.rows.slice(0, PAGE_ROWS),
      true,
    );
}
