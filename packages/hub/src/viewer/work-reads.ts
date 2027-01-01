// Scope: the Work reads on the `feed` and `auth` listeners (OP-VIEW-04 and
// OP-VIEW-05), for whoever the listener has already verified. Beside them goes
// the choice of repositories that a page narrows them by.
import type {
  ViewerRowUpdate,
  WorkListRequest,
  WorkShowRequest,
} from "@jig/protocol/contract";
import { createRecoveredWorkList } from "../adapters/viewer/recovered-work-list.ts";
import { createRecoveredWorkProjection } from "../adapters/viewer/recovered-work-projection.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { refuse, type ViewerAccess } from "../core/viewer/ports.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { FeedPosition, RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";
import type { ViewPositions } from "./view-positions.ts";
import { withReadableRounds, withReviewRounds } from "./work-rounds.ts";
import { workingSetHandlers } from "./working-set.ts";

export interface WorkReadOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess" | "feedKey">;
  readonly repositories: readonly BoundRepository[];
  readonly roundRepositories?: readonly BoundRepository[];
  readonly pickupLabels?: readonly string[];
  readonly now: () => number;
  /** Shared with the other reads of Work. */
  readonly positions: ViewPositions;
}

type Route = "work.list" | "work.show";

export function workReadHandlers({
  hub,
  viewers,
  repositories,
  now,
  positions,
  pickupLabels = [],
  roundRepositories = repositories,
}: WorkReadOptions): Readonly<Record<Route | "working-set", HubHandler>> {
  const projection = createRecoveredWorkProjection({
    storage: hub,
    repositories,
    now,
  });
  const list = createRecoveredWorkList({
    storage: hub,
    repositories,
    measuredRepositories: roundRepositories,
    cursorKey: viewers.feedKey,
    recoveryEpoch: hub.fence.recoveryEpoch,
    pickupLabels,
    now,
  });

  /** The grant may have changed since the listener read it. Nothing else runs
   * between this check and the read. The catalog gives each read its own code
   * for that. */
  function context(
    { signal }: HubRequest,
    access: ViewerAccess,
    changed: "grant-changed" | "grant-stale",
  ) {
    const current = viewers.verifyAccess(access);
    viewerValue(
      !current.ok && current.code === "grant-changed"
        ? { ...current, code: changed }
        : current,
    );
    return { access, signal };
  }

  const answer = (
    kind: Route,
    { id }: { readonly id: string },
    value: object,
    access: ViewerAccess,
    position: FeedPosition,
  ): HubReply => ({
    status: 200,
    viewPosition: `${positions.of(access, position)}:${position.atMs}`,
    message: {
      kind,
      v: 1,
      id: crypto.randomUUID(),
      replyTo: id,
      payload: {
        ...value,
        scopeDigest: access.scopeDigest,
        grantRevision: access.grantRevision,
        grantExpiresAtMs: access.grantExpiresAtMs,
        serverTimeMs: now(),
      },
    },
  });

  const rounds = (
    { workRounds }: HubRequest,
    access: ViewerAccess,
    rows: readonly ViewerRowUpdate[],
  ) =>
    workRounds
      ? withReviewRounds(hub, roundRepositories, access, rows)
      : [...rows];

  return {
    ...workingSetHandlers({ hub, viewers, repositories, now }),
    async "work.list"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkListRequest;
      await checkAuthority(hub, request.signal);
      context(request, access, "grant-changed");
      const read = viewerValue(
        await list.inSlices(
          message.payload,
          access,
          hub.readViewer,
          request.signal,
          request.workOutside,
        ),
      );
      await checkAuthority(hub, request.signal);
      context(request, access, "grant-changed");
      if (
        hub.workLeftSince(read.position.serial, read.scopedRepositories) ||
        hub.feedPurgeChanged(read.position, read.repositoryIds)
      )
        viewerValue(
          refuse("hub-busy", "The work changed while the Hub read it."),
        );
      const page = viewerValue(read.page);
      const items = request.workRounds
        ? withReadableRounds(hub, roundRepositories, access, page.items)
        : [...page.items];
      return answer(
        "work.list",
        message,
        { ...page, items },
        access,
        read.position,
      );
    },
    async "work.show"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkShowRequest;
      await checkAuthority(hub, request.signal);
      const position = hub.feedPosition(now());
      const detail = viewerValue(
        projection["work.show"](
          message.payload,
          context(request, access, "grant-stale"),
          position.atMs,
        ),
      );
      const [row = detail.row] = rounds(request, access, [detail.row]);
      return answer("work.show", message, { ...detail, row }, access, position);
    },
  };
}
