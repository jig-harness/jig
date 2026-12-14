import { DRAIN_MS, LEASE_MS } from "../../hub/core/claim-operations.ts";
import {
  asObject,
  HOST_ID,
  type OwnerLeaseAnswer,
  repoSlug,
} from "../../hub/core/host-wire.ts";
import type { OwnerPermit } from "./owner-effects.ts";

/** A signed answer may authorize an effect only within its request deadline. */
export const OWNER_CALL_MS = 2_000;

export interface OwnerLeases {
  readonly host: string;
  readonly at: number;
  readonly leases: ReadonlyMap<string, OwnerLeaseAnswer>;
}

export function readOwnerLeases(
  body: unknown,
  host: string,
): OwnerLeases | null {
  const answer = asObject(body);
  if (
    !HOST_ID.test(host) ||
    typeof answer?.ownerAt !== "number" ||
    !Number.isSafeInteger(answer.ownerAt) ||
    !Array.isArray(answer.ownerLeases)
  )
    return null;
  const at = answer.ownerAt;
  const leases = new Map<string, OwnerLeaseAnswer>();
  for (const value of answer.ownerLeases) {
    const row = asObject(value);
    if (row === null) return null;
    const {
      repository,
      owner,
      leaseUntil,
      status,
      drainMs,
      releaseGeneration,
    } = row;
    if (
      typeof repository !== "string" ||
      repoSlug(repository) !== repository ||
      drainMs !== DRAIN_MS ||
      leases.has(repository) ||
      (status !== "leased" &&
        status !== "none" &&
        status !== "quarantine" &&
        status !== "releasing" &&
        status !== "disabled")
    )
      return null;
    if (status === "leased") {
      if (
        typeof owner !== "string" ||
        !HOST_ID.test(owner) ||
        typeof leaseUntil !== "number" ||
        !Number.isSafeInteger(leaseUntil) ||
        leaseUntil < at ||
        leaseUntil - at > LEASE_MS
      )
        return null;
    } else if (owner !== null || leaseUntil !== null) {
      return null;
    }
    if (
      status === "disabled" &&
      (typeof releaseGeneration !== "number" ||
        !Number.isSafeInteger(releaseGeneration) ||
        releaseGeneration < 1)
    )
      return null;
    leases.set(repository, {
      repository,
      owner,
      leaseUntil,
      status,
      drainMs,
      ...(typeof releaseGeneration === "number" ? { releaseGeneration } : {}),
    });
  }
  return { host, at, leases };
}

function permitted(
  snapshot: OwnerLeases,
  repository: string,
  local: boolean,
  elapsed: number,
  releaseGeneration: number | undefined,
): boolean {
  const lease = snapshot.leases.get(repository);
  if (lease?.status === "disabled")
    return (
      local &&
      releaseGeneration !== undefined &&
      lease.releaseGeneration === releaseGeneration
    );
  return (
    lease?.status === "leased" &&
    lease.owner === snapshot.host &&
    lease.leaseUntil !== null &&
    lease.leaseUntil - snapshot.at - elapsed >= lease.drainMs
  );
}

/** One successful hello for planning, and a fresh renewal at each owner effect. */
export function ownerSession(
  hello: OwnerLeases,
  started: number,
  renew: (repository: string) => Promise<OwnerLeases | null>,
  elapsedClock: () => number = () => performance.now(),
) {
  let unavailable = false;
  const renewed = new Map<string, { snapshot: OwnerLeases; began: number }>();
  const current = (repository: string) =>
    renewed.get(repository) ?? { snapshot: hello, began: started };
  const owner = (
    repository: string,
    local: boolean,
    releaseGeneration?: number,
  ): boolean => {
    const { snapshot, began } = current(repository);
    return (
      !unavailable &&
      permitted(
        snapshot,
        repository,
        local,
        elapsedClock() - began,
        releaseGeneration,
      )
    );
  };
  const permit =
    (
      repository: string,
      local: boolean,
      releaseGeneration?: number,
    ): OwnerPermit =>
    async () => {
      const { snapshot } = current(repository);
      const prior = snapshot.leases.get(repository);
      if (
        unavailable ||
        !(
          prior?.owner === snapshot.host ||
          (prior?.status === "disabled" &&
            local &&
            releaseGeneration !== undefined &&
            prior.releaseGeneration === releaseGeneration)
        )
      )
        return false;
      const began = elapsedClock();
      const answer = await renew(repository);
      const elapsed = elapsedClock() - began;
      if (answer === null || elapsed >= OWNER_CALL_MS) unavailable = true;
      if (unavailable || answer === null) return false;
      // A call that began earlier cannot overwrite a later call's answer.
      if (began < current(repository).began) return false;
      renewed.set(repository, { snapshot: answer, began });
      return permitted(answer, repository, local, elapsed, releaseGeneration);
    };
  return { owner, permit };
}
