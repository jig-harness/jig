/**
 * The hub's claims and leases, and its quarantine
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * A host claims a target (a pull request's drive or follow-up, a tracker
 * item's pickup) before it launches the stage, re-checks the claim before
 * each act it guards, renews every lease it holds in one call, and writes
 * the stage's end onto its claim. A lease lasts `LEASE_MS`; a claim whose
 * host stopped renewing it stays that host's for `DRAIN_MS` after its lease
 * passes, so the host stops before another starts, and only then is the
 * target granted again. Lapse is read from `lease_until` whenever a claim is
 * read or granted: no timer rewrites a claim, and nothing here ends a host's
 * session.
 *
 * Every change is one storage operation in one partition, its decision in
 * its own condition. A grant spans two partitions, so it is two changes
 * ordered so either alone is safe: it takes one of the host's free slots
 * (in the host's partition) first and gives it back when the target was not
 * granted; a slot a lost answer never gives back stays taken until the
 * host's next `hello` declares its slots again, which grants less, never
 * more. The quarantine is read from the directory before a grant; it is
 * recorded before the hub serves any host, so no grant races its start.
 *
 * Nothing is kept in memory between calls: every answer is read from, or
 * decided by, the storage.
 */
import { dropped } from "../../shared/dropped.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import { claimHostOf, forgeBacks } from "./claim-backing.ts";
import {
  type ClaimRow,
  DRAIN_MS,
  declareSlots,
  endClaim,
  grantClaim,
  LEASE_MS,
  QUARANTINE_MS,
  type QuarantineRow,
  readClaim,
  readQuarantine,
  renewClaim,
  restoreClaim,
  returnSlot,
  startQuarantine,
  takeSlot,
} from "./claim-operations.ts";
import type { AttemptTarget, ClaimTarget } from "./claim-wire.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { type StorageFailureCode, type StoragePort, step } from "./storage.ts";
import type { UnitContext } from "./unit.ts";
import { readWorldTargets } from "./world-operations.ts";

export { DRAIN_MS, LEASE_MS, QUARANTINE_MS } from "./claim-operations.ts";

type Storage = Pick<StoragePort, "run" | "batch">;
type Answer<T> = Promise<Outcome<T, StorageFailureCode>>;

/** Where a claim stands at `now`: ended, live, draining (its lease passed less than `DRAIN_MS` ago), or lapsed. */
export type ClaimState = "ended" | "live" | "draining" | "lapsed";

function claimState(row: ClaimRow, now: number): ClaimState {
  if (row.endedAt !== null) return "ended";
  if (now < row.leaseUntil) return "live";
  return now < row.leaseUntil + DRAIN_MS ? "draining" : "lapsed";
}

/** The hub's quarantine at `now`: active until its end, or over (or never recorded). */
export type QuarantineStatus =
  | ({ readonly active: true } & QuarantineRow)
  | ({ readonly active: false } & Partial<QuarantineRow>);

function statusOf(row: QuarantineRow | null, now: number): QuarantineStatus {
  if (row === null) return { active: false };
  return now < row.until ? { active: true, ...row } : { active: false, ...row };
}

/**
 * Whether the hub is in its quarantine at `now`, during which it grants no
 * new claim: the one window every grant the hub makes reads.
 */
export async function quarantineStatus(
  storage: Pick<StoragePort, "run">,
  context: UnitContext,
  now: number,
): Answer<QuarantineStatus> {
  const row = await storage.run(
    context,
    DIRECTORY_PARTITION,
    readQuarantine,
    {},
  );
  return row.ok ? ok(statusOf(row.value, now)) : row;
}

/**
 * Records the quarantine when the hub starts on a database that holds
 * none: a new database, or one restored from the enrollment backup, which
 * does not copy it. Runs before the hub serves any host.
 */
export async function beginQuarantine(
  ports: Pick<HubPorts, "storage" | "observability">,
  context: UnitContext,
  now: number,
): Answer<QuarantineStatus> {
  const row = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    startQuarantine,
    { now, quarantineMs: QUARANTINE_MS },
  );
  if (!row.ok) return row;
  const { started, ...recorded } = row.value;
  if (started)
    ports.observability.event(context, {
      name: "hub.claims.quarantine-started",
      at: now,
      fields: { database: recorded.reason, until: recorded.until },
    });
  return ok(statusOf(recorded, now));
}

/** Who holds a target, as a refused grant or a check names them. */
export interface Holder {
  readonly host: string;
  readonly attempt: number;
  readonly leaseUntil: number;
  readonly state: ClaimState;
}

function holderOf(row: ClaimRow, now: number): Holder {
  return {
    host: row.host,
    attempt: row.attempt,
    leaseUntil: row.leaseUntil,
    state: claimState(row, now),
  };
}

/** What a grant answers. */
export type GrantAnswer =
  | {
      readonly granted: true;
      readonly attempt: number;
      readonly leaseUntil: number;
    }
  | { readonly granted: false; readonly code: "held"; readonly holder: Holder }
  | { readonly granted: false; readonly code: "slots-full" }
  | {
      readonly granted: false;
      readonly code: "quarantine";
      readonly until: number;
    };

/** Gives back the slot `host` took for a grant that did not use it; a failure leaves it taken until the next `hello`. */
async function giveBack(
  storage: Storage,
  context: UnitContext,
  host: string,
  grantedAt: number,
): Promise<void> {
  const given = await storage.run(context, hostPartition(host), returnSlot, {
    grantedAt,
  });
  if (!given.ok)
    dropped(
      given.failure.cause ?? given.failure,
      `a claim slot stays taken until the host's next hello (${given.failure.code}: ${given.failure.reason})`,
    );
}

/**
 * Grants `host` the claim on `target`: refused during the quarantine, past
 * the free slots the host declared, and while another claim on the target
 * is live or draining.
 */
export async function grant(
  storage: Storage,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly target: ClaimTarget;
    readonly claim: string;
    readonly attempt?: number;
    readonly now: number;
  },
): Answer<GrantAnswer> {
  const { host, target, now } = input;
  const quarantined = await quarantineStatus(storage, context, now);
  if (!quarantined.ok) return quarantined;
  if (quarantined.value.active)
    return ok({
      granted: false,
      code: "quarantine",
      until: quarantined.value.until,
    });
  const slot = await storage.run(context, hostPartition(host), takeSlot, {});
  if (!slot.ok) return slot;
  if (!slot.value) return ok({ granted: false, code: "slots-full" });
  const granted = await storage.run(
    context,
    repositoryPartition(target.repository),
    grantClaim,
    {
      stage: target.stage,
      target: target.target,
      host,
      claim: input.claim,
      now,
      leaseMs: LEASE_MS,
      drainMs: DRAIN_MS,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    },
  );
  if (!granted.ok || !granted.value.granted)
    await giveBack(storage, context, host, now);
  if (!granted.ok) return granted;
  return granted.value.granted
    ? ok(granted.value)
    : ok({
        granted: false,
        code: "held",
        holder: holderOf(granted.value.holder, now),
      });
}

/** What a check answers: the host holds its claim at that attempt with a live lease, or why not. */
export type CheckAnswer =
  | { readonly held: true; readonly leaseUntil: number }
  | {
      readonly held: false;
      readonly code: "unclaimed" | "ended" | "lapsed" | "superseded";
      readonly holder?: Holder;
    };

/**
 * Whether `host` holds its claim on `target` at `attempt` now: the row
 * names both, has no end, and its lease has not passed. A host whose lease
 * passed acts no more until a renewal brings it back.
 */
export async function check(
  storage: Pick<StoragePort, "run">,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly target: AttemptTarget;
    readonly now: number;
  },
): Answer<CheckAnswer> {
  const { host, target, now } = input;
  const row = await storage.run(
    context,
    repositoryPartition(target.repository),
    readClaim,
    { stage: target.stage, target: target.target },
  );
  if (!row.ok) return row;
  if (row.value === null) return ok({ held: false, code: "unclaimed" });
  const holder = holderOf(row.value, now);
  if (row.value.host !== host || row.value.attempt !== target.attempt)
    return ok({ held: false, code: "superseded", holder });
  if (holder.state === "ended") return ok({ held: false, code: "ended" });
  return holder.state === "live"
    ? ok({ held: true, leaseUntil: row.value.leaseUntil })
    : ok({ held: false, code: "lapsed", holder });
}

/** How one lease of a `renew` came out. */
export type RenewOutcome =
  | { readonly outcome: "renewed"; readonly leaseUntil: number }
  | { readonly outcome: "lost" }
  | { readonly outcome: StorageFailureCode };

/**
 * Renews every lease in `leases` that `host` still holds, one atomic batch
 * per repository partition: each lease moves to `now + LEASE_MS` where its
 * row still names the host and the attempt and has no end, and is lost
 * where it does not. Answers each lease's outcome in the order given.
 */
export async function renewAll(
  storage: Storage,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly leases: readonly AttemptTarget[];
    readonly now: number;
  },
): Promise<RenewOutcome[]> {
  const { host, leases, now } = input;
  const leaseUntil = now + LEASE_MS;
  const byPartition = new Map<string, number[]>();
  leases.forEach((lease, index) => {
    const partition = repositoryPartition(lease.repository);
    byPartition.set(partition, [...(byPartition.get(partition) ?? []), index]);
  });
  const outcomes: RenewOutcome[] = leases.map(() => ({ outcome: "lost" }));
  for (const [partition, indexes] of byPartition) {
    const steps = indexes.map((index) => {
      const lease = leases[index] as AttemptTarget;
      return step(renewClaim, {
        stage: lease.stage,
        target: lease.target,
        host,
        attempt: lease.attempt,
        leaseUntil,
      });
    });
    const renewed = await storage.batch(context, partition, steps);
    indexes.forEach((index, position) => {
      outcomes[index] = !renewed.ok
        ? { outcome: renewed.failure.code }
        : renewed.value[position] === true
          ? { outcome: "renewed", leaseUntil }
          : { outcome: "lost" };
    });
  }
  return outcomes;
}

/**
 * Writes `end` onto `host`'s claim at its attempt, where the host still
 * holds it with no end; a claim granted since the host last declared its
 * slots gives its slot back.
 */
export async function end(
  storage: Storage,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly target: AttemptTarget;
    readonly end: string;
    readonly now: number;
  },
): Answer<boolean> {
  const { host, target, now } = input;
  const ended = await storage.run(
    context,
    repositoryPartition(target.repository),
    endClaim,
    {
      stage: target.stage,
      target: target.target,
      host,
      attempt: target.attempt,
      end: input.end,
      now,
    },
  );
  if (!ended.ok) return ended;
  if (ended.value === null) return ok(false);
  await giveBack(storage, context, host, ended.value.grantedAt);
  return ok(true);
}

/** Sets the free claim slots `host` declared in its `hello`. */
export function declare(
  storage: Pick<StoragePort, "run">,
  context: UnitContext,
  host: string,
  slots: number,
  now: number,
): Answer<null> {
  return storage.run(context, hostPartition(host), declareSlots, {
    declared: slots,
    now,
  });
}

/** How one replayed claim came out: restored, or why not. */
export type ReplayOutcome =
  | "restored"
  | "unbacked"
  | "held"
  | "outside-scope"
  | StorageFailureCode;

/**
 * Restores the claims a host replays on `hello` after an outage. A claim is
 * restored only where the world view holds the forge's own claim on it,
 * from a vouched author, naming the digest of the replaying `hello`'s
 * incarnation, at the replayed attempt and with no end; and only where no
 * other host was granted the target since (`restoreClaim`'s condition).
 * A pickup's tracker claim names no host the world view can attribute, so a
 * replayed pickup is refused: a host's word alone restores nothing. The
 * world view is read before the restore: a forge claim that gains its end
 * between the two leaves a restored claim its own host ends, never a grant
 * to another host, since the restore's condition alone decides that.
 */
export async function replay(
  storage: Storage,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly incarnation: string;
    readonly claims: readonly AttemptTarget[];
    readonly covers: (repository: string) => boolean;
    readonly now: number;
  },
): Promise<ReplayOutcome[]> {
  const claimHost = claimHostOf(input.incarnation);
  const outcomes: ReplayOutcome[] = [];
  for (const target of input.claims)
    outcomes.push(
      input.covers(target.repository)
        ? await replayOne(storage, context, {
            host: input.host,
            claimHost,
            target,
            now: input.now,
          })
        : "outside-scope",
    );
  return outcomes;
}

/** Whether the world view holds the forge's claim on `target` naming `claimHost`, or the store's failure to read it. */
async function backed(
  storage: Storage,
  context: UnitContext,
  target: AttemptTarget,
  claimHost: string,
): Promise<boolean | StorageFailureCode> {
  if (target.stage === "pickup" || target.pr === null) return false;
  const world = await storage.run(
    context,
    repositoryPartition(target.repository),
    readWorldTargets,
    { targets: [target.target] },
  );
  if (!world.ok) return world.failure.code;
  const facts = world.value.find(
    (held) => held.target === target.target,
  )?.facts;
  return (
    facts !== undefined &&
    forgeBacks(facts, {
      stage: target.stage,
      pr: target.pr,
      attempt: target.attempt,
      claimHost,
    })
  );
}

/** Restores one replayed claim the world view backs. */
async function replayOne(
  storage: Storage,
  context: UnitContext,
  input: {
    readonly host: string;
    readonly claimHost: string;
    readonly target: AttemptTarget;
    readonly now: number;
  },
): Promise<ReplayOutcome> {
  const { host, target, now } = input;
  const backing = await backed(storage, context, target, input.claimHost);
  if (backing !== true) return backing === false ? "unbacked" : backing;
  const restored = await storage.run(
    context,
    repositoryPartition(target.repository),
    restoreClaim,
    {
      stage: target.stage,
      target: target.target,
      host,
      attempt: target.attempt,
      claim: JSON.stringify({ replayed: true }),
      now,
      leaseUntil: now + LEASE_MS,
      drainMs: DRAIN_MS,
    },
  );
  if (!restored.ok) return restored.failure.code;
  return restored.value ? "restored" : "held";
}
