// Scope: the viewer feed on the `feed` and `auth` listeners (OP-VIEW-02 and
// OP-VIEW-03), for whoever the listener has already verified. A poll is held
// until something changes for its viewer, and the grant is read again before
// every reply.
import type {
  ViewerChangesRequest,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import {
  type Batch,
  createRecoveredFeed,
} from "../adapters/viewer/recovered-feed.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { viewerRefusal, viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { viewerLimiter } from "./limit.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface FeedReadOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<
    ViewerSessions,
    "verifyAccess" | "accessNow" | "feedKey"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

type Route = "viewer.changes" | "viewer.snapshot";

export interface FeedReads extends Disposable {
  readonly handlers: Readonly<Record<Route, HubHandler>>;
}

const isEmpty = ({ reset, updates, removals }: Batch) =>
  !reset && !updates.length && !removals.length;

export function feedReads({
  hub,
  viewers,
  repositories,
  now,
}: FeedReadOptions): FeedReads {
  const feed = createRecoveredFeed({
    storage: hub,
    repositories,
    cursorKey: viewers.feedKey,
    recoveryEpoch: hub.fence.recoveryEpoch,
    now,
  });
  const admit = viewerLimiter(now);
  const ended = new AbortController();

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

  /** The viewer as the grant is now. A changed grant gives another revision or
   * scope, which ends the cursor, so nothing read under the old one follows. */
  async function current(
    access: ViewerAccess,
    signal: AbortSignal,
  ): Promise<ViewerAccess> {
    const verified = viewers.verifyAccess(access);
    if (!verified.ok && verified.code !== "grant-changed")
      throw viewerRefusal(verified);
    const renewed = verified.ok
      ? access
      : viewerValue(await viewers.accessNow(access, signal));
    if (renewed.grantExpiresAtMs <= now())
      throw new RequestRefusal("grant-stale");
    if (!renewed.capabilities.includes("work.read"))
      throw new RequestRefusal("outside-scope");
    return renewed;
  }

  /** Read until there is something to tell, the wait is over, or the Hub stops
   * holding polls. */
  async function poll(
    { payload }: ViewerChangesRequest,
    first: ViewerAccess,
    signal: AbortSignal,
  ) {
    let woken = Promise.withResolvers<void>();
    const wake = () => woken.resolve();
    const { waitMs = 0 } = payload;
    const over = AbortSignal.any([
      signal,
      ended.signal,
      AbortSignal.timeout(waitMs),
    ]);
    // Listen before the first read, so no decision falls between the two.
    const unsubscribe = hub.onDecision(wake);
    over.addEventListener("abort", wake, { once: true });
    try {
      let { cursor } = payload;
      let access = first;
      for (;;) {
        woken = Promise.withResolvers<void>();
        const last = over.aborted || waitMs === 0;
        access = await current(access, signal);
        const batch = viewerValue(feed.changes({ ...payload, cursor }, access));
        if (last || !isEmpty(batch)) {
          await checkAuthority(hub, signal);
          if (viewers.verifyAccess(access).ok) return { batch, access };
          continue;
        }
        cursor = batch.cursor ?? cursor;
        await woken.promise;
      }
    } finally {
      unsubscribe();
      over.removeEventListener("abort", wake);
    }
  }

  return {
    handlers: {
      async "viewer.snapshot"(request) {
        const { access } = sessionOf(request);
        const leave = enter(access, false);
        try {
          const message = request.message as ViewerSnapshotRequest;
          // The grant may have changed since the listener read it, and again
          // while the snapshot waited for the writer to keep its pages.
          viewerValue(viewers.verifyAccess(access));
          const found = viewerValue(
            await feed.snapshot(message.payload, access),
          );
          await checkAuthority(hub, request.signal);
          viewerValue(viewers.verifyAccess(access));
          return answer("viewer.snapshot", message, found, access);
        } finally {
          leave();
        }
      },

      async "viewer.changes"(request) {
        const { access } = sessionOf(request);
        const leave = enter(access, true);
        try {
          const message = request.message as ViewerChangesRequest;
          const found = await poll(message, access, request.signal);
          return answer("viewer.batch", message, found.batch, found.access);
        } finally {
          leave();
        }
      },
    },
    /** Answer every held poll now, and hold none from here on. */
    [Symbol.dispose]: () => ended.abort(),
  };
}
