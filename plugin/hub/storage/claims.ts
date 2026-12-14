/**
 * The claims, claim slots and quarantine operations
 * (`plugin/hub/core/claim-operations.ts`) over Drizzle's SQLite dialect.
 * Every decision sits in a statement's condition: the grant's upsert takes
 * the row only where it is ended or lapsed past its drain margin, a renewal
 * or an end matches the host, the attempt and no end, a slot is taken only
 * while one is free, and the quarantine is inserted only where none is.
 * Each statement reads its partition's rows through the table's primary
 * key.
 */
import { Defect, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { and, eq, gt, isNull, lt, sql } from "../../shared/vendor/drizzle.mjs";
import {
  CLAIM_STAGES,
  type ClaimRow,
  declareSlots,
  endClaim,
  grantClaim,
  type HeldKey,
  type QuarantineReason,
  readClaim,
  readQuarantine,
  renewClaim,
  restoreClaim,
  returnSlot,
  startQuarantine,
  knownIncarnations,
  MAX_ATTEMPT,
  takeSlot,
} from "../core/claim-operations.ts";
import { parsePartition } from "../core/partitions.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import {
  claimSlots,
  claims,
  hubIdentity,
  hubReportCheckpoints,
  quarantine,
} from "./schema.ts";

/** Whether `attempt` is a count from 1 up to the highest a claim takes. */
const attemptFits = (attempt: number): boolean =>
  Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= MAX_ATTEMPT;

const time = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function refuse(op: string, reason: string): Outcome<never, "refused"> {
  return failed("refused", `${op}: ${reason}`);
}

/** Why a claim operation's partition or key does not fit it, or null. */
function keyFault(
  partition: string,
  stage: string,
  target: string,
): string | null {
  const parsed = parsePartition(partition);
  if (!parsed.ok || parsed.value.kind !== "repository")
    return "a claim sits in a repository's partition";
  if (!(CLAIM_STAGES as readonly string[]).includes(stage))
    return `${JSON.stringify(stage)} is no claim stage`;
  return /^(?:pull:[1-9]\d{0,9}|item:.{1,128})$/su.test(target)
    ? null
    : `${JSON.stringify(target)} is no claim target`;
}

function claimKey(partition: string, stage: string, target: string) {
  return and(
    eq(claims.partition, partition),
    eq(claims.stage, stage),
    eq(claims.target, target),
  );
}

/** The condition that picks `host`'s claim at `attempt` on `target`, while it has no end. */
function heldBy(partition: string, key: HeldKey) {
  return and(
    claimKey(partition, key.stage, key.target),
    eq(claims.host, key.host),
    eq(claims.attempt, key.attempt),
    isNull(claims.endedAt),
  );
}

/** The insert of a claim's row, before what it does on a conflict with the row already there. */
function insertClaim(db: HubDatabase, row: typeof claims.$inferInsert) {
  return db.insert(claims).values(row);
}

function rowOf(row: typeof claims.$inferSelect): ClaimRow {
  return {
    attempt: row.attempt,
    host: row.host,
    claim: row.claim,
    grantedAt: row.grantedAt,
    leaseUntil: row.leaseUntil,
    endedAt: row.endedAt,
    end: row.end,
  };
}

const grantClaimImpl = implement(grantClaim, (db, partition, input) => {
  const { stage, target, host, claim, now, leaseMs, drainMs } = input;
  const fault = keyFault(partition, stage, target);
  if (fault !== null) return refuse(grantClaim.name, fault);
  const attempt = input.attempt ?? 1;
  if (
    !time(now) ||
    !time(leaseMs) ||
    leaseMs < 1 ||
    !time(drainMs) ||
    !attemptFits(attempt)
  )
    return refuse(
      grantClaim.name,
      `now, leaseMs and drainMs must be whole milliseconds and attempt a count from 1 to ${MAX_ATTEMPT}`,
    );
  const leaseUntil = now + leaseMs;
  const take = insertClaim(db, {
    partition,
    stage,
    target,
    attempt,
    host,
    claim,
    grantedAt: now,
    leaseUntil,
  })
    .onConflictDoUpdate({
      target: [claims.partition, claims.stage, claims.target],
      set: {
        attempt: sql`max(${claims.attempt} + 1, excluded.attempt)`,
        host,
        claim,
        grantedAt: now,
        leaseUntil,
        endedAt: null,
        end: null,
      },
      // Ended, or lapsed past the drain margin, and below the highest
      // attempt; a live or draining claim holds, even against its own host.
      setWhere: sql`(${claims.endedAt} is not null or ${claims.leaseUntil} + ${drainMs} <= ${now}) and ${claims.attempt} < ${MAX_ATTEMPT}`,
    })
    .returning({ attempt: claims.attempt, leaseUntil: claims.leaseUntil })
    .prepare();
  const held = db
    .select()
    .from(claims)
    .where(claimKey(partition, stage, target))
    .prepare();
  return ok({
    statements: [take, held],
    run: () => {
      const [taken] = take.all();
      if (taken !== undefined)
        return {
          granted: true,
          attempt: taken.attempt,
          leaseUntil: taken.leaseUntil,
        } as const;
      // The row the insert conflicted with is there in this transaction.
      const [row] = held.all();
      if (row === undefined)
        throw new Defect(
          `the claim on ${target} in ${partition} was neither granted nor found`,
        );
      return { granted: false, holder: rowOf(row) } as const;
    },
  });
});

const readClaimImpl = implement(readClaim, (db, partition, input) => {
  const fault = keyFault(partition, input.stage, input.target);
  if (fault !== null) return refuse(readClaim.name, fault);
  const read = db
    .select()
    .from(claims)
    .where(claimKey(partition, input.stage, input.target))
    .prepare();
  return ok({
    statements: [read],
    run: () => {
      const [row] = read.all();
      return row === undefined ? null : rowOf(row);
    },
  });
});

const renewClaimImpl = implement(renewClaim, (db, partition, input) => {
  const { stage, target, leaseUntil } = input;
  const fault = keyFault(partition, stage, target);
  if (fault !== null) return refuse(renewClaim.name, fault);
  if (!time(leaseUntil))
    return refuse(renewClaim.name, "leaseUntil must be whole milliseconds");
  const renew = db
    .update(claims)
    // A renewal keeps the longest lease the host was told it held, whatever
    // order the requests reached this update in.
    .set({ leaseUntil: sql`max(${claims.leaseUntil}, ${leaseUntil})` })
    .where(heldBy(partition, input))
    .returning({ attempt: claims.attempt, leaseUntil: claims.leaseUntil })
    .prepare();
  return ok({
    statements: [renew],
    run: () => renew.all()[0]?.leaseUntil ?? null,
  });
});

const endClaimImpl = implement(endClaim, (db, partition, input) => {
  const { stage, target, end, now } = input;
  const fault = keyFault(partition, stage, target);
  if (fault !== null) return refuse(endClaim.name, fault);
  if (!time(now))
    return refuse(endClaim.name, "now must be whole milliseconds");
  const close = db
    .update(claims)
    .set({ endedAt: now, end })
    .where(heldBy(partition, input))
    .returning({ grantedAt: claims.grantedAt, claim: claims.claim })
    .prepare();
  return ok({
    statements: [close],
    run: () => {
      const [ended] = close.all();
      return ended === undefined
        ? null
        : { grantedAt: ended.grantedAt, claim: ended.claim };
    },
  });
});

const restoreClaimImpl = implement(restoreClaim, (db, partition, input) => {
  const { stage, target, host, attempt, claim, now, leaseUntil, drainMs } =
    input;
  const fault = keyFault(partition, stage, target);
  if (fault !== null) return refuse(restoreClaim.name, fault);
  if (
    !time(now) ||
    !time(leaseUntil) ||
    !time(drainMs) ||
    !attemptFits(attempt)
  )
    return refuse(
      restoreClaim.name,
      `now, leaseUntil and drainMs must be whole milliseconds and attempt a count from 1 to ${MAX_ATTEMPT}`,
    );
  const restore = insertClaim(db, {
    partition,
    stage,
    target,
    attempt,
    host,
    claim,
    grantedAt: now,
    leaseUntil,
  })
    .onConflictDoUpdate({
      target: [claims.partition, claims.stage, claims.target],
      set: {
        attempt,
        host,
        // The same attempt keeps its launch metadata and grant time, and so
        // whether it took a slot.
        claim: sql`case when ${claims.attempt} = ${attempt} then ${claims.claim} else ${claim} end`,
        grantedAt: sql`case when ${claims.attempt} = ${attempt} then ${claims.grantedAt} else ${now} end`,
        leaseUntil: sql`max(${claims.leaseUntil}, ${leaseUntil})`,
        endedAt: null,
        end: null,
      },
      // The host's own claim at this attempt with no end; or an earlier
      // attempt that is the host's own, ended, or lapsed past its drain
      // margin. Another host's live claim, or any later attempt, holds.
      setWhere: sql`(${claims.attempt} = ${attempt} and ${claims.host} = ${host} and ${claims.endedAt} is null) or (${claims.attempt} < ${attempt} and (${claims.host} = ${host} or ${claims.endedAt} is not null or ${claims.leaseUntil} + ${drainMs} <= ${now}))`,
    })
    .returning({ attempt: claims.attempt })
    .prepare();
  return ok({
    statements: [restore],
    run: () => restore.all().length > 0,
  });
});

function hostOnly(
  op: string,
  partition: string,
): Outcome<never, "refused"> | null {
  const parsed = parsePartition(partition);
  return parsed.ok && parsed.value.kind === "host"
    ? null
    : refuse(op, "claim slots sit in a host's partition");
}

const declareSlotsImpl = implement(
  declareSlots,
  (db, partition, { declared, now }) => {
    const wrong = hostOnly(declareSlots.name, partition);
    if (wrong !== null) return wrong;
    if (!time(declared) || !time(now))
      return refuse(
        declareSlots.name,
        "declared must be a count and now whole milliseconds",
      );
    const write = db
      .insert(claimSlots)
      .values({ partition, declared, taken: 0, declaredAt: now })
      .onConflictDoUpdate({
        target: [claimSlots.partition],
        set: { declared, taken: 0, declaredAt: now },
      })
      .prepare();
    return ok({
      statements: [write],
      run: () => {
        write.run();
        return null;
      },
    });
  },
);

const takeSlotImpl = implement(takeSlot, (db, partition) => {
  const wrong = hostOnly(takeSlot.name, partition);
  if (wrong !== null) return wrong;
  const take = db
    .update(claimSlots)
    .set({ taken: sql`${claimSlots.taken} + 1` })
    .where(
      and(
        eq(claimSlots.partition, partition),
        lt(claimSlots.taken, claimSlots.declared),
      ),
    )
    .returning({ declaredAt: claimSlots.declaredAt })
    .prepare();
  return ok({ statements: [take], run: () => take.all()[0] ?? null });
});

const returnSlotImpl = implement(returnSlot, (db, partition, input) => {
  const wrong = hostOnly(returnSlot.name, partition);
  if (wrong !== null) return wrong;
  const declaration = "declaration" in input ? input.declaration : null;
  const grantedAt = "grantedAt" in input ? input.grantedAt : null;
  if (declaration !== null && !time(declaration))
    return refuse(returnSlot.name, "declaration must be whole milliseconds");
  if (grantedAt !== null && !time(grantedAt))
    return refuse(returnSlot.name, "grantedAt must be whole milliseconds");
  const give = db
    .update(claimSlots)
    .set({ taken: sql`${claimSlots.taken} - 1` })
    .where(
      and(
        eq(claimSlots.partition, partition),
        gt(claimSlots.taken, 0),
        // The reservation's own declaration still counts it: a declaration
        // made since started the count again, and one made in the same
        // millisecond as the grant gives nothing back.
        declaration !== null
          ? eq(claimSlots.declaredAt, declaration)
          : lt(claimSlots.declaredAt, grantedAt as number),
      ),
    )
    .returning({ taken: claimSlots.taken })
    .prepare();
  return ok({ statements: [give], run: () => give.all().length > 0 });
});

function directoryOnly(
  op: string,
  partition: string,
): Outcome<never, "refused"> | null {
  const parsed = parsePartition(partition);
  return parsed.ok && parsed.value.kind === "directory"
    ? null
    : refuse(op, "the quarantine sits in the directory");
}

function quarantineOf(row: typeof quarantine.$inferSelect) {
  if (row.reason !== "new-database" && row.reason !== "restored")
    throw new Defect(`the stored quarantine names no reason: ${row.reason}`);
  return {
    reason: row.reason as QuarantineReason,
    startedAt: row.startedAt,
    until: row.quarantineUntil,
  };
}

const startQuarantineImpl = implement(
  startQuarantine,
  (db, partition, { now, quarantineMs }) => {
    const wrong = directoryOnly(startQuarantine.name, partition);
    if (wrong !== null) return wrong;
    if (!time(now) || !time(quarantineMs))
      return refuse(
        startQuarantine.name,
        "now and quarantineMs must be whole milliseconds",
      );
    const identity = db
      .select({ partition: hubIdentity.partition })
      .from(hubIdentity)
      .where(eq(hubIdentity.partition, partition))
      .prepare();
    const begin = (reason: QuarantineReason) =>
      db
        .insert(quarantine)
        .values({
          partition,
          reason,
          startedAt: now,
          quarantineUntil: now + quarantineMs,
        })
        .onConflictDoNothing()
        .returning({ until: quarantine.quarantineUntil })
        .prepare();
    const restored = begin("restored");
    const fresh = begin("new-database");
    const read = db
      .select()
      .from(quarantine)
      .where(eq(quarantine.partition, partition))
      .prepare();
    return ok({
      statements: [identity, restored, fresh, read],
      run: () => {
        const known = identity.all().length > 0;
        const started = (known ? restored : fresh).all().length > 0;
        const [row] = read.all();
        if (row === undefined)
          throw new Defect("the quarantine was neither recorded nor found");
        return { ...quarantineOf(row), started };
      },
    });
  },
);

const readQuarantineImpl = implement(readQuarantine, (db, partition) => {
  const wrong = directoryOnly(readQuarantine.name, partition);
  if (wrong !== null) return wrong;
  const read = db
    .select()
    .from(quarantine)
    .where(eq(quarantine.partition, partition))
    .prepare();
  return ok({
    statements: [read],
    run: () => {
      const [row] = read.all();
      return row === undefined ? null : quarantineOf(row);
    },
  });
});

/** The most incarnations one read of a host's lists. */
const MOST_INCARNATIONS = 100;

const knownIncarnationsImpl = implement(
  knownIncarnations,
  (db, partition, { limit }) => {
    const wrong = hostOnly(knownIncarnations.name, partition);
    if (wrong !== null) return wrong;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST_INCARNATIONS)
      return refuse(
        knownIncarnations.name,
        `limit must be 1 to ${MOST_INCARNATIONS}`,
      );
    const read = db
      .select({ incarnation: hubReportCheckpoints.incarnation })
      .from(hubReportCheckpoints)
      .where(eq(hubReportCheckpoints.partition, partition))
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () => read.all().map((row) => row.incarnation),
    });
  },
);

/** The claims, claim slots and quarantine operations' implementations. */
export const CLAIM_IMPLEMENTATIONS = [
  knownIncarnationsImpl,
  grantClaimImpl,
  readClaimImpl,
  renewClaimImpl,
  endClaimImpl,
  restoreClaimImpl,
  declareSlotsImpl,
  takeSlotImpl,
  returnSlotImpl,
  startQuarantineImpl,
  readQuarantineImpl,
] as const;
