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
import type {
  HubCredentials,
  readHubCredentials,
} from "../../hub/host/credentials.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import { keepOwnerMode, ownerModeKnown } from "./hub-owner-mode.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { OwnerPermit } from "./owner-effects.ts";
import { ownerProofState } from "./owner-proof-state.ts";
import {
  type OwnerInventory,
  ownerClaimsOf,
  ownerInventory,
  refreshOwnerInventory,
} from "./owner-ticks.ts";
import type { TickBound } from "./sources/bounded.ts";

/** A signed answer may authorize an effect only within its request deadline. */
export const OWNER_CALL_MS = 2_000;
/**
 * How long a signed owner lease from `hello` or `renew` may be reused before
 * renewing again. Stays well inside `DRAIN_MS - OWNER_EFFECT_MS` (30 s) so an
 * online release drain (60 s) outlasts any effect started under a reused lease.
 */
export const OWNER_LEASE_REUSE_MS = 15_000;
/** How far the wall clock and the monotonic clock may differ over a lease's age before the lease is renewed, not reused. */
const OWNER_CLOCK_SKEW_MS = 2_000;
const monotonicClock = (): number => performance.now();
const OWNER_RETRY_MIN_ROOM_MS = 250;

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
  const { repository, owner, leaseUntil, status, drainMs } = row;
  if (
    typeof repository !== "string" ||
    repoSlug(repository) !== repository ||
    drainMs !== DRAIN_MS
  )
    return null;
  const shared = { repository, drainMs };
  if (status === "leased") {
    const lease = leasedOwner(row, at);
    return lease === null ? null : { ...shared, ...lease, status };
  }
  if (owner !== null || leaseUntil !== null) return null;
  if (
    status !== "disabled" &&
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
  elapsed: number,
): boolean {
  if (!Number.isFinite(elapsed) || elapsed < 0) return false;
  const lease = snapshot.leases.get(repository);
  return (
    lease?.status === "leased" &&
    lease.owner === snapshot.host &&
    lease.leaseUntil !== null &&
    lease.leaseUntil - snapshot.at - elapsed >= lease.drainMs
  );
}

export interface OwnerSession {
  owner(repository: string, local: boolean): boolean;
  permit(repository: string, local: boolean): OwnerPermit;
}

export interface OwnerAuthority {
  owner(repository: string, local: boolean, proof?: string): boolean;
  permitOwner(repository: string, local: boolean, proof?: string): OwnerPermit;
}

export interface OwnerTickOptions {
  bound?: TickBound | undefined;
  track?: ((inventory: OwnerInventory) => boolean) | undefined;
}

export async function ownerTickSetup(
  machine: MachineConfig,
  root: string,
  enrollment: HubCredentials | null,
  options: OwnerTickOptions,
) {
  const gathered = await ownerInventory(machine, options.bound, root);
  const registered = options.track?.(gathered) ?? true;
  const tracked = registered && gathered.complete;
  const inventory = tracked ? gathered : { ...gathered, complete: false };
  const proofs =
    enrollment !== null && HOST_ID.test(enrollment.host)
      ? ownerProofState(root, enrollment)
      : undefined;
  const scope = {
    repositories: [...inventory.claims.keys()].sort((a, b) =>
      a.localeCompare(b),
    ),
    queues: Object.keys(machine.serveDefaults ?? {}).sort((a, b) =>
      a.localeCompare(b),
    ),
  };
  return { inventory, tracked, proofs, scope };
}

export function matchingEnrollment(
  target: HubTarget,
  credentials: ReturnType<typeof readHubCredentials>,
): HubCredentials | null {
  if (!credentials.ok || credentials.value === null) return null;
  const kept = credentials.value;
  return kept.url === target.url && kept.fingerprint === target.fingerprint
    ? kept
    : null;
}

const pausedOwners: OwnerSession = {
  owner: () => false,
  permit: () => async () => false,
};

/** A configured proof must verify even if a hub session also answered. */
export function ownerAuthority(
  session: OwnerSession | undefined,
  proofs: ReturnType<typeof ownerProofState> | undefined,
  tracked: boolean,
): OwnerAuthority {
  if (!tracked)
    return { owner: pausedOwners.owner, permitOwner: pausedOwners.permit };
  const hub = session ?? pausedOwners;
  const released = (repository: string, local: boolean, proof: string) =>
    local && proofs?.allows(repository, proof) === true;
  return {
    owner: (repository, local, proof) =>
      proof === undefined
        ? hub.owner(repository, local)
        : released(repository, local, proof),
    permitOwner: (repository, local, proof) =>
      proof === undefined
        ? hub.permit(repository, local)
        : async () => released(repository, local, proof),
  };
}

/**
 * One successful hello for planning, reusing a signed lease within
 * `OWNER_LEASE_REUSE_MS` while its drain margin holds and renewing once that
 * window or margin passes.
 */
export function ownerSession(
  hello: OwnerLeases,
  started: number,
  renew: (repository: string) => Promise<OwnerLeases | null>,
  elapsedClock: () => number = monotonicClock,
  canReuse: () => boolean = () => true,
  wallClock: () => number = elapsedClock === monotonicClock
    ? currentMs
    : elapsedClock,
  startedWall?: number,
): OwnerSession {
  let unavailable = false;
  // A reading below the last one starts a new era: leases of an earlier era
  // were timed by a clock that went backwards, so they are renewed, not reused.
  let era = 0;
  let last = Number.NEGATIVE_INFINITY;
  const reading = (): number => {
    const at = elapsedClock();
    if (at < last) era++;
    last = at;
    return at;
  };
  interface Held {
    snapshot: OwnerLeases;
    began: number;
    wallBegan: number;
    era: number;
  }
  const first = reading();
  const renewed = new Map<string, Held>();
  const initial: Held = {
    snapshot: hello,
    began: started,
    // Without the hello's own wall start, rebuild it from now.
    wallBegan: startedWall ?? wallClock() - (first - started),
    era,
  };
  // A hello whose clocks already disagree (a suspend before the session was
  // attached) is never reused: effects renew first.
  if (trustedAge(initial, first) === null) initial.era = -1;
  const inFlight = new Map<string, Promise<boolean>>();
  const current = (repository: string): Held =>
    renewed.get(repository) ?? initial;
  /** The lease's age when its clocks agree and it is of this era, else null: the lease is not reused. */
  function trustedAge(held: Held, at: number): number | null {
    const age = at - held.began;
    if (held.era !== era || !(age >= 0)) return null;
    // A monotonic clock that stops in system suspend runs behind the wall clock.
    const wallAge = wallClock() - held.wallBegan;
    return Math.abs(wallAge - age) <= OWNER_CLOCK_SKEW_MS ? age : null;
  }
  const owner = (repository: string): boolean => {
    const held = current(repository);
    const age = trustedAge(held, reading());
    return (
      !unavailable && age !== null && permitted(held.snapshot, repository, age)
    );
  };
  const permit =
    (repository: string): OwnerPermit =>
    async () => {
      const held = current(repository);
      const prior = held.snapshot.leases.get(repository);
      if (unavailable || prior?.owner !== held.snapshot.host) return false;
      const age = trustedAge(held, reading());
      if (
        canReuse() &&
        age !== null &&
        age < OWNER_LEASE_REUSE_MS &&
        permitted(held.snapshot, repository, age)
      ) {
        return true;
      }
      const pending = inFlight.get(repository);
      // A joiner checks its own eligibility before and after the shared renewal.
      if (pending !== undefined) {
        if (!canReuse()) return false;
        return (await pending) && canReuse();
      }
      const refresh = (async () => {
        const began = reading();
        const wallBegan = wallClock();
        const beganEra = era;
        const answer = await renew(repository);
        const elapsed = reading() - began;
        // A clock that went backwards, or ran apart from the wall clock
        // (a suspend), during the call makes its answer's age unknown.
        if (
          beganEra !== era ||
          Math.abs(wallClock() - wallBegan - elapsed) > OWNER_CLOCK_SKEW_MS
        ) {
          // Earlier leases cannot be trusted again once the clocks realign.
          era++;
          return false;
        }
        if (
          answer === null ||
          !Number.isFinite(elapsed) ||
          elapsed < 0 ||
          elapsed >= OWNER_CALL_MS
        ) {
          unavailable = true;
        }
        if (unavailable || answer === null) return false;
        // A call that began earlier cannot overwrite a later call's answer.
        if (began < current(repository).began) return false;
        renewed.set(repository, { snapshot: answer, began, wallBegan, era });
        return permitted(answer, repository, elapsed);
      })().finally(() => {
        if (inFlight.get(repository) === refresh) inFlight.delete(repository);
      });
      inFlight.set(repository, refresh);
      return refresh;
    };
  return { owner, permit };
}

/** Use a second hello to acknowledge an undo challenge with fresh host state. */
export async function sayOwnerHello(
  inventory: OwnerInventory,
  machinePath: string,
  body: object,
  send: (body: unknown) => Promise<unknown>,
  proofState: ReturnType<typeof ownerProofState> | undefined,
): Promise<{ answer: unknown; began: number; wallBegan: number }> {
  const epoch = proofState?.initialize();
  const fields = epoch === undefined ? {} : { releaseEpoch: epoch };
  const began = performance.now();
  const wallBegan = currentMs();
  const answer = await send({
    ...body,
    ownerClaims: { ...ownerClaimsOf(inventory), ...fields },
  });
  const reply = asObject(answer);
  if (
    !Array.isArray(reply?.capabilities) ||
    !reply.capabilities.includes(OWNER_LEASES_CAPABILITY)
  )
    return { answer, began, wallBegan };
  const challenges = readOwnerChallenges(reply.ownerChallenges);
  if (challenges === null || challenges.length === 0)
    return { answer, began, wallBegan };
  const retryBegan = performance.now();
  const retryWallBegan = currentMs();
  const current = ownerClaimsOf(refreshOwnerInventory(inventory, machinePath));
  const echoes = challenges.filter(({ repository, releaseGeneration }) => {
    if (!current.complete) return false;
    if (releaseGeneration === undefined) return true;
    if (repository === undefined) return false;
    const report = current.repositories.find(
      (row) => row.repository === repository,
    );
    return (
      report?.local !== true &&
      report?.running !== true &&
      proofState?.revoke(repository, releaseGeneration) === true
    );
  });
  if (echoes.length === 0) return { answer, began, wallBegan };
  const retry = await send({
    ...body,
    ownerClaims: { ...current, ...fields, challenges: echoes },
  });
  return { answer: retry, began: retryBegan, wallBegan: retryWallBegan };
}

interface OwnerSessionOptions {
  root: string;
  target: HubTarget & { fingerprint: string };
  host: string;
  credential: string;
  capable: boolean;
  answer: unknown;
  began: number;
  wallBegan?: number;
  connected: () => boolean;
  canRenew: () => boolean;
  stop: (code: string) => void;
}

async function renewOwnerLease(
  target: HubTarget & { fingerprint: string },
  repository: string,
  credential: string,
  connected: () => boolean,
  canRenew: () => boolean,
) {
  const started = performance.now();
  const first = await callHub<unknown>(
    target,
    "renew",
    { leases: [], ownerRepositories: [repository] },
    { credential, timeoutMs: OWNER_CALL_MS },
  );
  if (first.ok) return first;
  const retryAfterMs = first.failure.retryAfterMs;
  if (
    first.failure.protocolCode !== "unavailable" ||
    retryAfterMs === undefined ||
    retryAfterMs < 0
  ) {
    return first;
  }
  const remaining = OWNER_CALL_MS - (performance.now() - started);
  if (
    !connected() ||
    !canRenew() ||
    retryAfterMs + OWNER_RETRY_MIN_ROOM_MS >= remaining
  ) {
    return first;
  }
  await Bun.sleep(retryAfterMs);
  if (!connected() || !canRenew()) return first;
  const retryTimeout = Math.floor(
    OWNER_CALL_MS - (performance.now() - started),
  );
  if (retryTimeout <= 0) return first;
  return callHub<unknown>(
    target,
    "renew",
    { leases: [], ownerRepositories: [repository] },
    { credential, timeoutMs: retryTimeout },
  );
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
  wallBegan,
  connected,
  canRenew,
  stop,
}: OwnerSessionOptions): Outcome<OwnerSession> {
  if (!capable) {
    if (ownerModeKnown(root, target.fingerprint))
      return failed(
        "owner-capability-lost",
        "the pinned hub no longer advertises owner leases",
      );
    const owner: OwnerSession["owner"] = (_repository, local) =>
      local && connected();
    const permit: OwnerSession["permit"] = (repository, local) => async () =>
      owner(repository, local) && canRenew();
    return ok({ owner, permit });
  }
  const kept = keepOwnerMode(root, target.fingerprint);
  if (!kept.ok) {
    log.warn(
      "owner duties are suspended because the hub's owner mode could not be saved",
      { reason: kept.failure.reason },
    );
    return failed("owner-mode-unwritable", "cannot keep the hub's owner mode");
  }
  const owners = readOwnerLeases(answer, host);
  if (owners === null)
    return failed(
      "invalid-owner-leases",
      "the hub returned invalid owner leases",
    );
  return ok(
    ownerSession(
      owners,
      began,
      async (repository) => {
        if (!connected() || !canRenew()) return null;
        const renewed = await renewOwnerLease(
          target,
          repository,
          credential,
          connected,
          canRenew,
        );
        if (!renewed.ok) {
          const code = renewed.failure.protocolCode ?? renewed.failure.code;
          log.warn(
            "the dispatcher could not renew the repository owner lease",
            {
              repository,
              code,
            },
          );
          stop(code);
          return null;
        }
        const read = readOwnerLeases(renewed.value.body, host);
        if (read === null) {
          log.warn("the hub returned an invalid repository owner renewal", {
            repository,
          });
          stop("invalid-owner-renewal");
        }
        return read;
      },
      undefined,
      () => connected() && canRenew(),
      undefined,
      wallBegan,
    ),
  );
}
