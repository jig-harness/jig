// The Hub's clock-hour allowance caps request count. GitHub reports separate
// windows for REST requests and GraphQL points on each credential.
export type GithubResource = "core" | "graphql";
const RESERVE_SHARE = 5;
/** GitHub's windows last an hour, so no answer may pause reads for longer. */
const LONGEST_MS = 3_600_000;

export function githubShares(
  limit: number,
  ids: readonly string[],
  webhooks = false,
) {
  const reserve = Math.ceil(limit / RESERVE_SHARE);
  const probes = Math.min(
    Math.max(0, limit - reserve - 1),
    Math.max(1, Math.floor(limit / 100)),
  );
  const available = limit - reserve - probes;
  const delivery = webhooks
    ? Math.min(
        Math.max(0, available - ids.length),
        Math.max(1, Math.floor(limit / 10)),
      )
    : 0;
  const background = available - delivery;
  return {
    reserve,
    probes,
    delivery,
    repositories: Object.fromEntries(
      [...ids]
        .sort()
        .map((id, index) => [
          id,
          Math.floor(background / ids.length) +
            Number(index < background % ids.length),
        ]),
    ),
  };
}

interface Window {
  readonly limit: number;
  remaining: number;
  readonly resetAtMs: number;
}

function integer(headers: Headers, suffix: string): number | undefined {
  const raw = headers.get(`x-ratelimit-${suffix}`);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : undefined;
}

function readWindow(headers: Headers): Window | undefined {
  const limit = integer(headers, "limit");
  const remaining = integer(headers, "remaining");
  const reset = integer(headers, "reset");
  if (limit === undefined || remaining === undefined || reset === undefined)
    return undefined;
  const resetAtMs = reset * 1_000;
  return limit > 0 && remaining <= limit && Number.isSafeInteger(resetAtMs)
    ? { limit, remaining, resetAtMs }
    : undefined;
}

export type GithubBudget = ReturnType<typeof createGithubBudget>;

export function createGithubBudget(now: () => number) {
  const windows = new Map<GithubResource, Window>();
  const holds = new Map<GithubResource, number>();
  let secondaryUntil = 0;
  const inFlight = { core: 0, graphql: 0 };
  const capped = (until: number) => Math.min(until, now() + LONGEST_MS);
  return {
    observe(resource: GithubResource, headers: Headers) {
      const namedResource = headers.get("x-ratelimit-resource");
      if (namedResource !== null && namedResource !== resource) return;
      const named = readWindow(headers);
      if (!named || named.resetAtMs <= now()) return;
      const window = { ...named, resetAtMs: capped(named.resetAtMs) };
      const prior = windows.get(resource);
      if (prior && prior.resetAtMs > window.resetAtMs) return;
      if (prior?.resetAtMs === window.resetAtMs)
        window.remaining = Math.min(window.remaining, prior.remaining);
      windows.set(resource, window);
    },
    secondary(until: number) {
      secondaryUntil = Math.max(secondaryUntil, capped(until));
    },
    hold(resource: GithubResource, until: number) {
      holds.set(resource, Math.max(holds.get(resource) ?? 0, capped(until)));
    },
    begin(resource: GithubResource, cost: number) {
      inFlight[resource] += cost;
      return () => {
        inFlight[resource] -= cost;
      };
    },
    wait(resource: GithubResource, priority: boolean, cost = 1) {
      const held = Math.max(secondaryUntil, holds.get(resource) ?? 0);
      if (held > now()) return held;
      const window = windows.get(resource);
      if (!window || window.resetAtMs <= now()) return undefined;
      const reserve = priority ? 0 : Math.ceil(window.limit / RESERVE_SHARE);
      const available = window.remaining - cost - reserve;
      if (available < 0) return window.resetAtMs;
      return available < inFlight[resource] ? now() + 1_000 : undefined;
    },
    usage(resource: GithubResource) {
      const window = windows.get(resource);
      if (!window || window.resetAtMs <= now()) return undefined;
      return { limit: window.limit, used: window.limit - window.remaining };
    },
  };
}
