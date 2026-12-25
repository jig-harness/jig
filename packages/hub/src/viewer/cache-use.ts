// Scope: the viewer read for how much input came from the prompt cache
// (`health.caching`). Only for a viewer who sees the whole fleet, and withheld
// from one who misses a repository the Hub serves or the figures rest on, since
// they cover all work. They are read at most once a minute, whoever asks, and
// again once a purge ended measurements of those repositories or work left one
// of the Hub's bindings, moved away or deleted.
import type { HealthCachingRequest } from "@jig/protocol/cache-use";
import {
  type BoundRepository,
  repositoryScope,
} from "../adapters/viewer/work-rows.ts";
import { wholeFleetAccess } from "../core/viewer/access.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { FeedPosition } from "../storage/feed.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { readCacheUse } from "../storage/measurement/caching.ts";
import { sliceWorkRead } from "../storage/work-read-rows.ts";
import { checkAuthority } from "./recovery-authority.ts";
import { coversAllRepositories, seesBoundary } from "./repository-scope.ts";

const FRESH_MS = 60_000;

type Iterated<T> = T extends Generator<unknown, infer Value> ? Value : never;

export interface CacheUseOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "readViewer" | "workLeftSince" | "feedPurgeChanged"
  >;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  /** The bindings that work of a repository is read under. */
  readonly boundRepositories: readonly BoundRepository[];
  readonly now: () => number;
}

export function cacheUseHandler({
  hub,
  viewers,
  repositories,
  boundRepositories,
  now,
}: CacheUseOptions): Readonly<Record<"health.caching", HubHandler>> {
  type Kept = {
    readonly atMs: number;
    readonly use: Iterated<ReturnType<typeof readCacheUse>>;
    /** Before the read, for what went while it gave way. */
    readonly began: FeedPosition;
    /** After it, for the repositories the figures turned out to rest on. */
    readonly ended: FeedPosition;
  };
  let kept: Kept | undefined;
  const boundIds = boundRepositories.flatMap(
    ({ repositoryId, repoId, workPartition }) => [
      repositoryId,
      repoId,
      ...(workPartition ? [workPartition] : []),
    ],
  );
  const scope = repositoryScope(boundRepositories);
  /** Whether something the figures may count has gone since they were read. */
  const isOutdated = ({ began, ended, use }: Kept) =>
    hub.workLeftSince(began.serial, scope) ||
    hub.feedPurgeChanged(began, boundIds) ||
    hub.feedPurgeChanged(ended, use.repositories);
  const isFresh = (one: Kept | undefined, nowMs: number): one is Kept =>
    one !== undefined &&
    nowMs >= one.atMs &&
    nowMs - one.atMs < FRESH_MS &&
    !isOutdated(one);
  const read = async (signal: AbortSignal | undefined): Promise<Kept> => {
    if (isFresh(kept, now())) return kept;
    return hub.readViewer(
      now,
      async (storage, turn) => {
        // Readers take turns, so the one before may have read it meanwhile.
        const atMs = now();
        if (isFresh(kept, atMs)) return kept;
        const began = storage.feedPosition(atMs, boundIds);
        const use = await sliceWorkRead(storage.cacheUse(), turn);
        const ended = storage.feedPosition(atMs, use.repositories);
        kept = { atMs, use, began, ended };
        return kept;
      },
      signal,
    );
  };
  return {
    async "health.caching"(request) {
      const { access: viewer } = sessionOf(request);
      const message = request.message as HealthCachingRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(viewer));
      const access = wholeFleetAccess(viewer);
      if (!access) throw new RequestRefusal("outside-scope");
      const withheld = !coversAllRepositories(
        repositories,
        access.repositories,
      );
      const nowMs = now();
      const figures = withheld ? undefined : await read(request.signal);
      // Another Hub can take over, access can end and a record can go while the
      // read gives way.
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(viewer));
      if (figures && isOutdated(figures)) throw new RequestRefusal("hub-busy");
      const shown =
        figures &&
        seesBoundary(
          boundRepositories,
          access.repositories,
          figures.use.repositories,
        )
          ? figures
          : undefined;
      const atMs = shown?.atMs ?? nowMs;
      const use = shown?.use ?? {
        sinceMs: nowMs,
        models: [],
        modelsLeftOut: 0,
      };
      return {
        status: 200,
        message: {
          kind: "health.caching",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: atMs,
            withheld: !shown,
            sinceMs: use.sinceMs,
            models: use.models,
            modelsLeftOut: use.modelsLeftOut,
          },
        },
      };
    },
  };
}
