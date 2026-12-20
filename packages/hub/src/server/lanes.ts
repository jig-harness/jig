import { RequestRefusal } from "./refusal.ts";
import { HubStartupError, isNonNegativeInteger } from "./startup.ts";
import type { HubLanes, HubListener } from "./types.ts";

export type Lane = Exclude<keyof HubLanes, "retryMs">;

const DEFAULT_CAPACITY: Record<Lane, number> = {
  normal: 32,
  renew: 8,
  ack: 8,
  effect: 8,
  result: 8,
  challenge: 4,
  webhooks: 64,
};

export const REQUEST_DEADLINE_MS: Record<Lane, number> = {
  normal: 40_000,
  renew: 2_000,
  ack: 2_000,
  effect: 5_000,
  result: 5_000,
  challenge: 2_000,
  webhooks: 45_000,
};

export function laneFor(
  listener: HubListener,
  path: string,
  challenge: boolean,
): Lane {
  if (listener === "webhooks") return "webhooks";
  if (listener !== "host") return "normal";
  if (challenge) return "challenge";
  if (path === "/v1/lease/renew" || path === "/v1/lease/release")
    return "renew";
  if (path === "/v1/ack") return "ack";
  if (path === "/v1/work/result") return "result";
  return path.startsWith("/v1/effect/") ? "effect" : "normal";
}

function lanePool(capacity: Record<Lane, number>, retryMs: number) {
  const active = new Map<Lane, number>();
  return function enter(lane: Lane): () => void {
    const count = active.get(lane) ?? 0;
    if (count >= capacity[lane]) {
      throw new RequestRefusal("hub-busy", retryMs);
    }
    active.set(lane, count + 1);
    return () => active.set(lane, (active.get(lane) ?? 1) - 1);
  };
}

function uploadPool(capacity: Record<Lane, number>) {
  const active = new Map<Lane, Set<() => void>>();
  return function enter(lane: Lane, expire: () => void): () => void {
    const uploads = active.get(lane) ?? new Set<() => void>();
    active.set(lane, uploads);
    if (uploads.size >= capacity[lane]) {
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

export function createLanes(config: HubLanes = {}) {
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
  const ingressCapacity: Record<Lane, number> = {
    ...DEFAULT_CAPACITY,
    webhooks: Math.min(DEFAULT_CAPACITY.webhooks, capacity.webhooks),
  };
  return {
    upload: uploadPool(ingressCapacity),
    authentication: lanePool(ingressCapacity, retryMs),
    execution: lanePool(capacity, retryMs),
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
