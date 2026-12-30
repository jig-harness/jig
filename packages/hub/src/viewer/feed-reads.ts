// Scope: the viewer feed on the `feed` and `auth` listeners (OP-VIEW-02 and
// OP-VIEW-03), for whoever the listener has already verified. A poll is held
// until something changes for its viewer, and the grant is read again before
// every reply.
import type {
  HostCapacityRequest,
  ViewerChangesRequest,
  ViewerHealthSummary,
  ViewerRowUpdate,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import {
  createRecoveredFeed,
  MAX_ROWS,
} from "../adapters/viewer/recovered-feed.ts";
import { warmFeed } from "../adapters/viewer/feed-warm-up.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { readsFleet } from "../core/viewer/access.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import type { RepoIconStore } from "../intake/repo-icons.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { viewerLimiter } from "./limit.ts";
import { checkAuthority } from "./recovery-authority.ts";
import type { ViewPositions } from "./view-positions.ts";
import { withReviewRounds } from "./work-rounds.ts";

export interface FeedReadOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<
    ViewerSessions,
    "verifyAccess" | "accessNow" | "feedKey"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
  /** Shared with the other reads of Work. */
  readonly positions: ViewPositions;
  readonly budgetHealth?:
    | Parameters<typeof createRecoveredFeed>[0]["budgetHealth"]
    | undefined;
  readonly sourceHealth?:
    | Parameters<typeof createRecoveredFeed>[0]["sourceHealth"]
    | undefined;
  readonly pickupLabels?: readonly string[];
  readonly repoIcons?: Pick<RepoIconStore, "iconsFor" | "onChange"> | undefined;
}

/** Collect a burst of review pages into one change batch per open poll. */
const ROUND_BATCH_MS = 500;
/** A held poll reads again at most this often for one viewer, so the Hub's
 * decisions of one second are answered together rather than one read each. */
export const HELD_READ_GAP_MS = 1_000;
const clock = createSystemClock();

type Route = "viewer.changes" | "viewer.snapshot" | "host.capacity";

export interface FeedReads extends Disposable {
  readonly handlers: Readonly<Record<Route, HubHandler>>;
  /** Read one first page for nobody, once, so the first viewer after a start
   * finds the statements prepared and the code compiled. Whether it read a
   * page: any other reader and the feed's end stop it, and a failure is the
   * viewer's own read's to meet. */
  readonly warmUp: () => Promise<boolean>;
  /** Health as the viewer's page shows it. */
  readonly healthOf: (access: ViewerAccess) => ViewerHealthSummary;
}

export function feedReads({
  hub,
  viewers,
  repositories,
  now,
  positions,
  budgetHealth,
  sourceHealth,
  repoIcons,
  pickupLabels,
}: FeedReadOptions): FeedReads {
  const feed = createRecoveredFeed({
    storage: hub,
    repositories,
    cursorKey: viewers.feedKey,
    recoveryEpoch: hub.fence.recoveryEpoch,
    now,
    ...(pickupLabels ? { pickupLabels } : {}),
    ...(budgetHealth ? { budgetHealth } : {}),
    ...(sourceHealth ? { sourceHealth } : {}),
    ...(repoIcons ? { repoIcons: (shown) => repoIcons.iconsFor(shown) } : {}),
  });
  const admit = viewerLimiter(now);
  const ended = new AbortController();
  let warming: Promise<boolean> | undefined;
  const warmUp = () => {
    warming ??= warmFeed(
      {
        storage: hub,
        repositories,
        pickupLabels: pickupLabels ?? [],
        recoveryEpoch: hub.fence.recoveryEpoch,
        maxRows: MAX_ROWS,
        moment: (access, query) => {
          feed.health(access, query);
          return now();
        },
      },
      ended.signal,
    ).then(
      () => true,
      () => false,
    );
    return warming;
  };
  /** When each viewer's held poll last began to read, on the monotonic clock. */
  const heldReads = new Map<string, number>();

  /** Wait until this viewer's last held read is a gap ago, then note this one. */
  async function paced(principalId: string, over: AbortSignal) {
    const waitMs =
      (heldReads.get(principalId) ?? Number.NEGATIVE_INFINITY) +
      HELD_READ_GAP_MS -
      clock.monotonicMs();
    if (waitMs > 0) await clock.sleep(waitMs, over);
    if (over.aborted) return;
    const at = clock.monotonicMs();
    heldReads.delete(principalId);
    heldReads.set(principalId, at);
    for (const [eldest, readAt] of heldReads) {
      if (readAt > at - HELD_READ_GAP_MS) break;
      heldReads.delete(eldest);
    }
  }

  /** Whether a held poll reads again: it is not over, the viewer still has
   * access, and its last read is a gap behind. */
  async function mayRead(access: ViewerAccess, over: AbortSignal) {
    if (over.aborted || !viewers.verifyAccess(access).ok) return false;
    await paced(access.principalId, over);
    return !over.aborted;
  }

  function enter({ principalId }: ViewerAccess, isPoll: boolean): () => void {
    const admitted = admit(principalId, isPoll);
    if (typeof admitted === "function") return admitted;
    throw new RequestRefusal(
      admitted.code === "rate-limited" ? "rate-limited" : "hub-busy",
      admitted.retryMs,
    );
  }

  const answer = (
    kind: string,
    { id }: { readonly id: string },
    value: object,
    access: ViewerAccess,
  ): HubReply => ({
    status: 200,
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

  function positionOf(
    { cursor }: { cursor: string | null },
    reader: ViewerAccess,
  ) {
    const position = feed.positionOf(cursor);
    return position
      ? { viewPosition: `${positions.of(reader, position)}:${position.atMs}` }
      : {};
  }

  const rounds = (
    { workRounds }: HubRequest,
    reader: ViewerAccess,
    rows: readonly ViewerRowUpdate[],
  ) =>
    workRounds ? withReviewRounds(hub, repositories, reader, rows) : [...rows];

  /** The viewer as the grant is now, once the Hub has proven that it still
   * decides. The caller reads and answers without waiting again, so nothing
   * comes between this and the reply. A changed grant or other visible hosts
   * give another scope, which ends the cursors made under the old one. */
  async function current(
    access: ViewerAccess,
    signal: AbortSignal,
    admits = (reader: ViewerAccess) =>
      reader.capabilities.includes("work.read"),
  ): Promise<ViewerAccess> {
    checkServing();
    await checkAuthority(hub, signal);
    const renewed = viewerValue(await viewers.accessNow(access, signal));
    checkServing();
    if (renewed.grantExpiresAtMs <= now())
      throw new RequestRefusal("grant-stale");
    if (!admits(renewed)) throw new RequestRefusal("outside-scope");
    return renewed;
  }

  function checkServing(): void {
    if (ended.signal.aborted) throw new RequestRefusal("recovery-paused");
  }

  /** Wait until there is something to tell, the wait is over, or the Hub stops
   * holding polls. */
  async function settled(
    payload: ViewerChangesRequest["payload"],
    access: ViewerAccess,
    allowIcons: boolean,
    { signal, workRounds, activeWork }: HubRequest,
  ) {
    const { waitMs = 0 } = payload;
    if (waitMs === 0) return;
    let woken = Promise.withResolvers<void>();
    const wake = () => woken.resolve();
    const over = AbortSignal.any([
      signal,
      ended.signal,
      AbortSignal.timeout(waitMs),
    ]);
    // Listen before the first read, so no decision falls between the two.
    const unsubscribe = hub.onDecision(wake);
    const unsubscribeHosts = hub.onRepairHostChange(wake);
    const unsubscribeIcons = allowIcons ? repoIcons?.onChange(wake) : undefined;
    over.addEventListener("abort", wake, { once: true });
    try {
      let since: Exclude<ReturnType<typeof feed.quietSince>, "can-wait">;
      for (;;) {
        // Before the first read of the round, the grant's: a decision that
        // falls behind it starts another round.
        woken = Promise.withResolvers<void>();
        if (!(await mayRead(access, over))) break;
        const reading = { ...access, workRounds, activeWork };
        const prepared = await feed.prepareChanges(payload, reading, over, {
          quiet: true,
          ...(since ? { since } : {}),
        });
        const next = measureLoopWork(() =>
          feed.quietSince(
            payload,
            reading,
            since,
            allowIcons,
            undefined,
            prepared,
          ),
        );
        if (next === "can-wait") {
          await clock.sleep(ROUND_BATCH_MS, over);
          return;
        }
        if (!next) return prepared;
        since = next;
        await woken.promise;
      }
    } catch (error) {
      if (!over.aborted || error !== over.reason || signal.aborted) throw error;
    } finally {
      unsubscribe();
      unsubscribeHosts();
      unsubscribeIcons?.();
      over.removeEventListener("abort", wake);
    }
    return undefined;
  }

  return {
    handlers: {
      async "host.capacity"(request) {
        const { access } = sessionOf(request);
        const leave = enter(access, false);
        try {
          const message = request.message as HostCapacityRequest;
          const reader = await current(access, request.signal, readsFleet);
          return answer(
            "host.capacity",
            message,
            viewerValue(feed.hostCapacity(message.payload, reader)),
            reader,
          );
        } finally {
          leave();
        }
      },
      async "viewer.snapshot"(request) {
        const { access } = sessionOf(request);
        const allowIcons = request.repoIcons === true;
        const leave = enter(access, false);
        try {
          const message = request.message as ViewerSnapshotRequest;
          const { payload } = message;
          let reader = await current(access, request.signal);
          const found =
            payload.pageCursor === undefined ||
            feed.startsPart(payload.pageCursor)
              ? await feed.snapshotInSlices(
                  payload,
                  reader,
                  allowIcons,
                  request.signal,
                  async () => {
                    reader = await current(access, request.signal);
                    return reader;
                  },
                  request.activeWork,
                  request.workRounds,
                )
              : measureLoopWork(() =>
                  feed.snapshot(
                    payload,
                    reader,
                    undefined,
                    allowIcons,
                    request.activeWork,
                    request.workRounds,
                  ),
                );
          if (!found) throw new RequestRefusal("cursor-invalid");
          const { currentActiveWork, ...page } = viewerValue(found);
          return {
            ...answer("viewer.snapshot", message, page, reader),
            ...positionOf(page, reader),
            ...(request.activeWork && payload.views.includes("work")
              ? {
                  activeWork: currentActiveWork
                    ? ("current" as const)
                    : ("1" as const),
                }
              : {}),
          };
        } finally {
          leave();
        }
      },

      async "viewer.changes"(request) {
        const { access } = sessionOf(request);
        const allowIcons = request.repoIcons === true;
        const leave = enter(access, true);
        try {
          const message = request.message as ViewerChangesRequest;
          const { payload } = message;
          const wake = await settled(payload, access, allowIcons, request);
          const reader = await current(access, request.signal);
          const reading = {
            ...reader,
            workRounds: request.workRounds,
            activeWork: request.activeWork,
            inboxReplaced: request.inboxReplaced,
          };
          const prepared = await feed.prepareChanges(
            payload,
            reading,
            request.signal,
            wake ? { reuse: wake } : {},
          );
          const verified = prepared
            ? await current(reader, request.signal)
            : reader;
          return measureLoopWork(() => {
            const batch = viewerValue(
              feed.changes(
                payload,
                { ...reading, ...verified },
                allowIcons,
                undefined,
                prepared,
              ),
            );
            const updates = rounds(request, verified, batch.updates);
            return {
              ...answer(
                "viewer.batch",
                message,
                { ...batch, updates },
                verified,
              ),
              ...positionOf(batch, verified),
            };
          });
        } finally {
          leave();
        }
      },
    },
    warmUp,
    healthOf: (access) =>
      feed.health(access, { views: ["health"], repoId: null }),
    /** Refuse held polls so they cannot confirm rows as the Hub stops. */
    [Symbol.dispose]: () => ended.abort(),
  };
}
