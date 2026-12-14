import { DRAIN_MS, LEASE_MS } from "../../hub/core/claim-operations.ts";
import {
  asObject,
  HOST_ID,
  OWNER_LEASES_CAPABILITY,
  type OwnerLeaseAnswer,
  readOwnerChallenges,
  repoSlug,
} from "../../hub/core/host-wire.ts";
import { callHub, type HubTarget } from "../../hub/host/client.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { keepOwnerMode, ownerModeKnown } from "./hub-owner-mode.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { OwnerPermit } from "./owner-effects.ts";
import { ownerClaimsOf } from "./owner-ticks.ts";

/** A signed answer may authorize an effect only within its request deadline. */
export const OWNER_CALL_MS = 2_000;

export interface OwnerLeases {
  readonly host: string;
  readonly at: number;
  readonly leases: ReadonlyMap<string, OwnerLeaseAnswer>;
}

function leasedOwner(
  { owner, leaseUntil }: Record<string, unknown>,
  at: number,
): Pick<OwnerLeaseAnswer, "owner" | "leaseUntil"> | null {
  if (
    typeof owner !== "string" ||
    !HOST_ID.test(owner) ||
    typeof leaseUntil !== "number" ||
    !Number.isSafeInteger(leaseUntil) ||
    leaseUntil < at ||
    leaseUntil - at > LEASE_MS
  )
    return null;
  return { owner, leaseUntil };
}

function readLease(value: unknown, at: number): OwnerLeaseAnswer | null {
  const row = asObject(value);
  if (row === null) return null;
  const { repository, owner, leaseUntil, status, drainMs, releaseGeneration } =
    row;
  if (
    typeof repository !== "string" ||
    repoSlug(repository) !== repository ||
    drainMs !== DRAIN_MS
  )
    return null;
  const generation =
    typeof releaseGeneration === "number" ? { releaseGeneration } : {};
  const shared = { repository, drainMs, ...generation };
  if (status === "leased") {
    const lease = leasedOwner(row, at);
    return lease === null ? null : { ...shared, ...lease, status };
  }
  if (owner !== null || leaseUntil !== null) return null;
  if (status === "disabled") {
    if (
      typeof releaseGeneration !== "number" ||
      !Number.isSafeInteger(releaseGeneration) ||
      releaseGeneration < 1
    )
      return null;
  } else if (
    status !== "none" &&
    status !== "quarantine" &&
    status !== "releasing"
  ) {
    return null;
  }
  return { ...shared, owner, leaseUntil, status };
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
    const lease = readLease(value, at);
    if (lease === null || leases.has(lease.repository)) return null;
    leases.set(lease.repository, lease);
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

/** Use a second hello to acknowledge an undo challenge with fresh host state. */
export async function sayOwnerHello(
  machine: MachineConfig,
  body: object,
  send: (body: unknown) => Promise<unknown>,
): Promise<{ answer: unknown; began: number }> {
  const began = performance.now();
  const answer = await send({ ...body, ownerClaims: ownerClaimsOf(machine) });
  const reply = asObject(answer);
  if (
    !Array.isArray(reply?.capabilities) ||
    !reply.capabilities.includes(OWNER_LEASES_CAPABILITY)
  )
    return { answer, began };
  const challenges = readOwnerChallenges(reply.ownerChallenges);
  if (challenges === null || challenges.length === 0) return { answer, began };
  const retryBegan = performance.now();
  const retry = await send({
    ...body,
    ownerClaims: ownerClaimsOf(machine, challenges),
  });
  return { answer: retry, began: retryBegan };
}

interface OwnerSessionOptions {
  root: string;
  target: HubTarget & { fingerprint: string };
  host: string;
  credential: string;
  capable: boolean;
  answer: unknown;
  began: number;
  connected: () => boolean;
  canRenew: () => boolean;
  stop: (code: string) => void;
}

/** Bind effects to the signed hub session or the allowed legacy owner mode. */
export function attachOwnerSession({
  root,
  target,
  host,
  credential,
  capable,
  answer,
  began,
  connected,
  canRenew,
  stop,
}: OwnerSessionOptions): Outcome<ReturnType<typeof ownerSession>> {
  if (!capable) {
    if (ownerModeKnown(root, target.fingerprint))
      return failed(
        "owner-capability-lost",
        "the pinned hub no longer advertises owner leases",
      );
    const owner: ReturnType<typeof ownerSession>["owner"] = (
      _repository,
      local,
      generation,
    ) => local && generation === undefined && connected();
    const permit: ReturnType<typeof ownerSession>["permit"] =
      (repository, local, generation) => async () =>
        owner(repository, local, generation) && canRenew();
    return ok({ owner, permit });
  }
  if (!keepOwnerMode(root, target.fingerprint).ok)
    return failed("owner-mode-unwritable", "cannot keep the hub's owner mode");
  const owners = readOwnerLeases(answer, host);
  if (owners === null)
    return failed(
      "invalid-owner-leases",
      "the hub returned invalid owner leases",
    );
  return ok(
    ownerSession(owners, began, async (repository) => {
      if (!connected() || !canRenew()) return null;
      const renewed = await callHub<unknown>(
        target,
        "renew",
        { leases: [], ownerRepositories: [repository] },
        { credential, timeoutMs: OWNER_CALL_MS },
      );
      if (!renewed.ok) {
        stop(renewed.failure.protocolCode ?? renewed.failure.code);
        return null;
      }
      const read = readOwnerLeases(renewed.value.body, host);
      if (read === null) stop("invalid-owner-renewal");
      return read;
    }),
  );
}
