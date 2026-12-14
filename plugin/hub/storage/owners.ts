import { failed, ok } from "../../shared/outcome.ts";
import { and, eq, gt, lte, sql } from "../../shared/vendor/drizzle.mjs";
import { DRAIN_MS, LEASE_MS } from "../core/claim-operations.ts";
import {
  decideOwner,
  readOwnerDisable,
  readOwnerLease,
  recordOwnerDisable,
  type OwnerDisable,
} from "../core/owner-operations.ts";
import { HOST_ID } from "../core/host-wire.ts";
import { parsePartition } from "../core/partitions.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { ownerDisables, ownerLeases } from "./schema.ts";

function readLease(db: HubDatabase, partition: string) {
  return db
    .select({
      host: sql<string>`${ownerLeases.host}`,
      leaseUntil: sql<number>`${ownerLeases.leaseUntil}`,
    })
    .from(sql`${ownerLeases} indexed by owner_leases_read`)
    .where(eq(ownerLeases.partition, partition))
    .prepare();
}

function readDisable(db: HubDatabase, partition: string) {
  return db
    .select({
      generation: sql<number>`${ownerDisables.generation}`,
      disabledUntil: sql<number | null>`${ownerDisables.disabledUntil}`,
      designatedHost: sql<string | null>`${ownerDisables.designatedHost}`,
      proofExpiresAt: sql<number | null>`${ownerDisables.proofExpiresAt}`,
    })
    .from(sql`${ownerDisables} indexed by owner_disables_read`)
    .where(eq(ownerDisables.partition, partition))
    .prepare();
}

function invalid(reason: string) {
  return failed("refused", reason);
}

function disableOf(
  repository: string,
  row:
    | {
        generation: number;
        disabledUntil: number | null;
        designatedHost: string | null;
        proofExpiresAt: number | null;
      }
    | undefined,
): OwnerDisable | null {
  if (row === undefined) return null;
  const { generation, disabledUntil, designatedHost, proofExpiresAt } = row;
  return {
    repository,
    generation,
    disabledUntil,
    ...(designatedHost === null ? {} : { designatedHost }),
    ...(proofExpiresAt === null ? {} : { proofExpiresAt }),
  };
}

const readLeaseImpl = implement(readOwnerLease, (db, partition) => {
  const parsed = parsePartition(partition);
  if (!parsed.ok || parsed.value.kind !== "repository")
    return invalid("owner leases sit in repository partitions");
  const read = readLease(db, partition);
  return ok({ statements: [read], run: () => read.all()[0] ?? null });
});

const readDisableImpl = implement(readOwnerDisable, (db, partition) => {
  const parsed = parsePartition(partition);
  if (!parsed.ok || parsed.value.kind !== "repository")
    return invalid("owner disables sit in repository partitions");
  const { repository } = parsed.value;
  const read = readDisable(db, partition);
  return ok({
    statements: [read],
    run: () => {
      return disableOf(repository, read.all()[0]);
    },
  });
});

const decideOwnerImpl = implement(decideOwner, (db, partition, input) => {
  const parsed = parsePartition(partition);
  if (!parsed.ok || parsed.value.kind !== "repository")
    return invalid("owner leases sit in repository partitions");
  const { repository } = parsed.value;
  const { host, now, claim, renew } = input;
  if (host === "" || !Number.isSafeInteger(now + LEASE_MS) || now < 0)
    return invalid("an owner decision requires a host and a valid time");

  const read = readLease(db, partition);
  const disabled = readDisable(db, partition);
  const liveHolder = and(
    eq(ownerLeases.host, host),
    gt(ownerLeases.leaseUntil, now),
  );
  const grant = db
    .insert(ownerLeases)
    .values({ partition, host, leaseUntil: now + LEASE_MS })
    .onConflictDoUpdate({
      target: ownerLeases.partition,
      set: {
        host,
        leaseUntil: sql`max(${ownerLeases.leaseUntil}, ${now + LEASE_MS})`,
      },
      setWhere: sql`${liveHolder} or ${ownerLeases.leaseUntil} + ${DRAIN_MS} <= ${now}`,
    })
    .returning({ host: ownerLeases.host, leaseUntil: ownerLeases.leaseUntil })
    .prepare();
  const extend = db
    .update(ownerLeases)
    .set({ leaseUntil: sql`max(${ownerLeases.leaseUntil}, ${now + LEASE_MS})` })
    .where(and(eq(ownerLeases.partition, partition), liveHolder))
    .returning({ host: ownerLeases.host, leaseUntil: ownerLeases.leaseUntil })
    .prepare();
  return ok({
    statements: [disabled, read, ...(claim ? [grant] : renew ? [extend] : [])],
    run: () => {
      // The disable and the conditional write share the repository transaction.
      const disable = disableOf(repository, disabled.all()[0]);
      if (disable !== null && disable.disabledUntil !== null)
        return { disable, lease: null, outcome: "disabled" };
      const [previous] = read.all();
      const live =
        previous !== undefined && previous.leaseUntil > now ? previous : null;
      const [updated] = claim ? grant.all() : renew ? extend.all() : [];
      if (updated !== undefined)
        return {
          disable,
          lease: updated,
          outcome: live === null ? "granted" : "renewed",
        };
      return { disable, lease: live, outcome: live === null ? "none" : "held" };
    },
  });
});

function validDesignation(
  host: string | undefined,
  expiresAt: number | undefined,
  drainUntil: number | null,
): boolean {
  if (host === undefined) return expiresAt === undefined;
  return (
    HOST_ID.test(host) &&
    expiresAt !== undefined &&
    Number.isSafeInteger(expiresAt) &&
    drainUntil !== null &&
    expiresAt > drainUntil
  );
}

const recordDisableImpl = implement(
  recordOwnerDisable,
  (db, partition, input) => {
    const {
      repository,
      generation,
      disabledUntil,
      designatedHost,
      proofExpiresAt,
    } = input;
    const parsed = parsePartition(partition);
    if (
      !parsed.ok ||
      parsed.value.kind !== "repository" ||
      parsed.value.repository !== repository
    )
      return invalid("an owner disable must name its repository partition");
    if (
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      (disabledUntil !== null &&
        (!Number.isSafeInteger(disabledUntil) || disabledUntil < 0))
    )
      return invalid(
        "an owner disable must have a positive generation and a valid drain end",
      );
    if (!validDesignation(designatedHost, proofExpiresAt, disabledUntil))
      return invalid(
        "only an active owner disable can designate an enrolled host with an absolute proof cutoff after the drain",
      );
    const values = {
      generation,
      disabledUntil,
      designatedHost: designatedHost ?? null,
      proofExpiresAt: proofExpiresAt ?? null,
    };
    const keep = db
      .insert(ownerDisables)
      .values({ partition, ...values })
      .onConflictDoUpdate({
        target: ownerDisables.partition,
        set: values,
        setWhere: lte(ownerDisables.generation, generation - 1),
      })
      .returning({ generation: ownerDisables.generation })
      .prepare();
    const revoke = db
      .delete(ownerLeases)
      .where(eq(ownerLeases.partition, partition))
      .prepare();
    return ok({
      statements: disabledUntil === null ? [keep] : [keep, revoke],
      run: () => {
        if (keep.all().length === 0) return false;
        if (disabledUntil !== null) revoke.run();
        return true;
      },
    });
  },
);

export const OWNER_IMPLEMENTATIONS = [
  readLeaseImpl,
  readDisableImpl,
  decideOwnerImpl,
  recordDisableImpl,
] as const;
