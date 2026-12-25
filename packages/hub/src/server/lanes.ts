import { RequestRefusal } from "./refusal.ts";
import { isSignInRoute } from "./routes.ts";
import { HubStartupError, isNonNegativeInteger } from "./startup.ts";
import type { HubLanes, HubListener } from "./types.ts";

export type Lane = Exclude<keyof HubLanes, "retryMs">;

const DEFAULT_CAPACITY: Record<Lane, number> = {
  normal: 32,
  // A host's feed poll is held for up to 30 seconds. In a lane of its own, the
  // polls of a whole Team leave claims and reads their places.
  feed: 128,
  // A viewer's poll is held for up to 30 seconds. Its own lane keeps it from
  // taking a place that a host needs.
  viewer: 128,
  renew: 8,
  ack: 8,
  effect: 8,
  result: 8,
  challenge: 4,
  webhooks: 4,
  // Anybody who reaches the page can sign in, and a slow provider holds them
  // here. They never take the place of a viewer who is signed in.
  signIn: 32,
};

export const REQUEST_DEADLINE_MS: Record<Lane, number> = {
  normal: 40_000,
  feed: 40_000,
  viewer: 40_000,
  renew: 2_000,
  ack: 2_000,
  effect: 5_000,
  result: 5_000,
  challenge: 2_000,
  webhooks: 45_000,
  signIn: 40_000,
};

/** Whether a request of this lane has only seconds to be answered. */
export const isUrgent = (lane: Lane): boolean =>
  REQUEST_DEADLINE_MS[lane] <= 5_000;

export function laneFor(
  listener: HubListener,
  path: string,
  challenge: boolean,
): Lane {
  if (listener === "webhooks") return "webhooks";
  if (isSignInRoute(listener, path)) return "signIn";
  if (listener !== "host") return "viewer";
  if (challenge) return "challenge";
  if (path === "/v1/lease/renew" || path === "/v1/lease/release")
    return "renew";
  if (path === "/v1/feed") return "feed";
  if (path === "/v1/ack") return "ack";
  if (path === "/v1/work/result") return "result";
  return path.startsWith("/v1/effect/") ? "effect" : "normal";
}

/** Lanes whose places are held for up to 30 seconds. A line there would keep a
 * request past its deadline, so they refuse at once. */
const LONG: ReadonlySet<Lane> = new Set(["feed", "viewer", "signIn"]);
/** The memory that the requests in one lane's line may hold: their bodies and
 * a round sum for everything else of a request. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const REQUEST_BYTES = 8 * 1024;

/** The places of each lane. A request that finds none is refused, unless the
 * Hub is waiting for its own disk: a slow flush would otherwise turn a burst
 * of short requests into refusals, and a forge sends a refused delivery only
 * once. Such a request stands in line for as long as its deadline lets it. */
function lanePool(
  capacity: Record<Lane, number>,
  retryMs: number,
  isWriting: () => boolean,
) {
  const active = new Map<Lane, number>();
  const lines = new Map<Lane, { bytes: number; waiting: Set<() => void> }>();

  const leaving = (lane: Lane) => () => {
    const waiting = lines.get(lane)?.waiting;
    const next = waiting?.values().next().value;
    if (waiting && next) {
      // The place passes on to whoever has waited longest.
      waiting.delete(next);
      next();
    } else active.set(lane, (active.get(lane) ?? 1) - 1);
  };

  return async function enter(
    lane: Lane,
    signal: AbortSignal,
    bodyBytes = 0,
  ): Promise<() => void> {
    const count = active.get(lane) ?? 0;
    if (count < capacity[lane]) {
      active.set(lane, count + 1);
      return leaving(lane);
    }
    const line = lines.get(lane) ?? { bytes: 0, waiting: new Set() };
    lines.set(lane, line);
    const bytes = bodyBytes + REQUEST_BYTES;
    if (
      LONG.has(lane) ||
      line.bytes + bytes > MAX_LINE_BYTES ||
      !(line.waiting.size > 0 || isWriting())
    )
      throw new RequestRefusal("hub-busy", retryMs);
    signal.throwIfAborted();
    const place = Promise.withResolvers<void>();
    const giveUp = () => {
      if (line.waiting.delete(place.resolve)) place.reject(signal.reason);
    };
    line.waiting.add(place.resolve);
    line.bytes += bytes;
    signal.addEventListener("abort", giveUp, { once: true });
    try {
      await place.promise;
    } finally {
      line.bytes -= bytes;
      signal.removeEventListener("abort", giveUp);
    }
    return leaving(lane);
  };
}

function uploadPool() {
  const active = new Map<Lane, Set<() => void>>();
  return function enter(lane: Lane, expire: () => void): () => void {
    const uploads = active.get(lane) ?? new Set<() => void>();
    active.set(lane, uploads);
    if (uploads.size >= DEFAULT_CAPACITY[lane]) {
      const oldest = uploads.values().next().value;
      if (oldest) {
        uploads.delete(oldest);
        oldest();
      }
    }
    uploads.add(expire);
    return () => uploads.delete(expire);
  };
}

/** `isWriting` tells whether the Hub has a decision to put on its disk. */
export function createLanes(
  config: HubLanes = {},
  isWriting: () => boolean = () => false,
) {
  const capacity = { ...DEFAULT_CAPACITY, ...config };
  const retryMs = config.retryMs ?? 2_000;
  for (const limit of [...Object.values(capacity), retryMs]) {
    if (!isNonNegativeInteger(limit) || limit === 0) {
      throw new HubStartupError(
        "invalid-configuration",
        "Invalid request lane capacity or retry delay",
      );
    }
  }
  return {
    upload: uploadPool(),
    authentication: lanePool(DEFAULT_CAPACITY, retryMs, isWriting),
    execution: lanePool(capacity, retryMs, isWriting),
  };
}

const MAX_QUOTA_ADDRESSES = 1_024;

/** Separate, bounded quotas for the unauthenticated epoch and enrollment entry points. */
export function createChallengeQuota() {
  const policies = {
    "/v1/epoch": {
      limit: 60,
      windowMs: 60_000,
      counts: new Map<string, number>(),
      window: -1,
    },
    "/v1/join": {
      limit: 10,
      windowMs: 3_600_000,
      counts: new Map<string, number>(),
      window: -1,
    },
  };
  return function check(path: string, address: string, now: number): void {
    if (path !== "/v1/epoch" && path !== "/v1/join") return;
    const { counts, windowMs, limit } = policies[path];
    const window = Math.floor(now / windowMs);
    if (window !== policies[path].window) {
      counts.clear();
      policies[path].window = window;
    }
    const count = counts.get(address);
    if (
      (count === undefined && counts.size >= MAX_QUOTA_ADDRESSES) ||
      (count ?? 0) >= limit
    ) {
      throw new RequestRefusal("rate-limited", (window + 1) * windowMs - now);
    }
    counts.set(address, (count ?? 0) + 1);
  };
}
