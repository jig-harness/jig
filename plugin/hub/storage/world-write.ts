/**
 * How the world view takes a write (`writeWorld`): one delivery's or one
 * authoritative read's facts, flags and placement, in one transaction.
 *
 * One rule holds throughout: older or unseen information never overrides,
 * brings back or erases newer. A fact keeps its version when it is dropped,
 * and its newest one when a read brings it back. What a read listed in full,
 * and what a departure erased, are kept as listing rows
 * (`LISTED` + the prefix), so a fact under one is judged against that time
 * whether or not the copy ever held it. The time a departure erased up to
 * bounds the return of its issue too.
 */
import { failed, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  type SQLiteColumn,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import { isChangeKind, movedKinds } from "../core/change-kinds.ts";
import type { JsonValue } from "../core/operations.ts";
import {
  type FactWrite,
  PULL_READ_INCOMPLETE,
  type TargetKind,
  type TargetWrite,
  writeWorld,
} from "../core/world-operations.ts";
import { bumpStatements } from "./change-log.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { webhookBodies, worldFacts, worldTargets } from "./schema.ts";

/** A marked target is read this long after its first mark. */
const READ_DELAY_MS = 10_000;
/** The most reads of one target in one minute. */
export const READS_A_MINUTE = 3;
const MINUTE_MS = 60_000;
/** The most targets, or facts of one target, one operation takes. */
export const MOST = 500;
/** The most prefixes one target's read lists in full. */
const MOST_PREFIXES = 20;
/**
 * What a listing row's name starts with, before the prefix it lists; no
 * fact's name starts with it. Its `droppedAt` is the time up to which
 * nothing under the prefix is held that the copy does not hold.
 */
export const LISTED = "\u0001";

export const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value);
export const refuse = (op: string, reason: string) =>
  failed("refused", `${op}: ${reason}`);
export const minuteOf = (now: number) =>
  Math.floor(now / MINUTE_MS) * MINUTE_MS;

/** A fact's value as the table keeps it. */
const stored = (value: JsonValue | null) =>
  value === null ? null : JSON.stringify(value);

/**
 * The first mark's deadline, or the pending one a new mark leaves alone: a
 * mark never moves a target's read earlier, whether it is another mark, a
 * claim, a timed-out read's backoff or a rate-limited read's reset.
 */
function dueOnMark(now: number): SQL {
  const minute = minuteOf(now);
  const due = sql`max(${now + READ_DELAY_MS}, case when ${worldTargets.readMinuteAt} = ${minute} and ${worldTargets.readsInMinute} >= ${READS_A_MINUTE} then ${minute + MINUTE_MS} else 0 end)`;
  return sql`case when ${worldTargets.readDueAt} is null then ${due} else ${worldTargets.readDueAt} end`;
}

/**
 * The columns a mark at `now` sets: due by `dueOnMark`, first marked now, and
 * the retry delay a pending read keeps. A mark leaves a pending due time in
 * place, so it leaves the backoff that produced it in place too: erasing the
 * delay here would restart the exponential fallback at its first step
 * whenever deliveries keep marking a target between failed attempts.
 */
export const markedAt = (now: number) => ({
  readDueAt: dueOnMark(now),
  readRetryDelay: sql`case when ${worldTargets.readDueAt} is null then 0 else ${worldTargets.readRetryDelay} end`,
  markedAt: sql`coalesce(${worldTargets.markedAt}, ${now})`,
});

const ofTarget = (partition: string, target: string) =>
  and(eq(worldTargets.partition, partition), eq(worldTargets.target, target));

/** Columns of a target to set, each to a value or to an expression. */
type TargetSet = {
  [K in keyof typeof worldTargets.$inferInsert]?:
    | (typeof worldTargets.$inferInsert)[K]
    | SQL;
};

/**
 * Whether a placement that returns an issue may undo its departure: only a
 * delivery newer than the time the departure erased up to, or a read begun
 * no earlier than that, as for a fact under a departure's listing row.
 */
function returnBound(
  partition: string,
  target: string,
  { departed, version }: NonNullable<TargetWrite["placement"]>,
  readAt: number | null,
) {
  if (departed) return undefined;
  const erasedAt = sql`coalesce((select ${worldFacts.droppedAt} from ${worldFacts} where ${worldFacts.partition} = ${partition} and ${worldFacts.target} = ${target} and ${worldFacts.fact} = ${LISTED}), 0)`;
  return or(
    eq(worldTargets.departed, 0),
    readAt === null
      ? sql`${erasedAt} < ${version}`
      : sql`${erasedAt} <= ${readAt}`,
  );
}

/**
 * Whether the departure bounds out a return newer than the held placement:
 * only a read begun since can then say where the issue is.
 */
function boundOut(
  held: { departed: number; placementVersion: number },
  placement: TargetWrite["placement"],
  readAt: number | null,
): boolean {
  if (held.departed !== 1 || placement?.departed !== false) return false;
  return readAt === null
    ? placement.version > held.placementVersion
    : placement.version >= held.placementVersion;
}

/** A target's flags and placement as held before a write moves them. */
type HeldFlags = {
  readonly scope: string | null;
  readonly open: number;
  readonly openVersion: number;
  readonly driveLabel: number;
  readonly driveLabelVersion: number;
  readonly departed: number;
  readonly placementVersion: number;
};

/** Each flag the write names: whether it says otherwise, its version and the held one's. */
function flagClaims(held: HeldFlags, write: TargetWrite) {
  const { open, driveLabel, placement } = write;
  const claims: { differs: boolean; version: number; heldVersion: number }[] =
    [];
  if (open !== undefined)
    claims.push({
      differs: open.value !== (held.open === 1),
      version: open.version,
      heldVersion: held.openVersion,
    });
  if (driveLabel !== undefined)
    claims.push({
      differs: driveLabel.value !== (held.driveLabel === 1),
      version: driveLabel.version,
      heldVersion: held.driveLabelVersion,
    });
  if (placement !== undefined)
    claims.push({
      differs:
        placement.departed !== (held.departed === 1) ||
        (placement.scope !== null &&
          held.scope !== null &&
          placement.scope !== held.scope),
      version: placement.version,
      heldVersion: held.placementVersion,
    });
  return claims;
}

/**
 * How a write's flags and placement meet the held ones, under the rule its
 * facts follow: a delivery at the held version that says otherwise cannot
 * be ordered (`conflict`), and a read older than the held one that says
 * otherwise is behind it (`stale`). A held version of 0 was never given.
 */
function flagOrder(
  held: HeldFlags | undefined,
  write: TargetWrite,
  readAt: number | null,
): { conflict: boolean; stale: boolean } {
  let conflict = false;
  let stale = false;
  if (held === undefined) return { conflict, stale };
  for (const { differs, version, heldVersion } of flagClaims(held, write)) {
    if (!differs || heldVersion === 0) continue;
    if (readAt === null) conflict ||= version === heldVersion;
    else stale ||= version < heldVersion;
  }
  return { conflict, stale };
}

/** The updates of a write's flags and placement, each gated by its own version. */
function flagStatements(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  readAt: number | null,
) {
  const { open, driveLabel, placement } = write;
  // A delivery moves only what is older than it; a read also what is level.
  const notNewer = readAt === null ? lt : lte;
  const update = (
    set: TargetSet,
    column: SQLiteColumn,
    version: number,
    only?: SQL,
  ) =>
    db
      .update(worldTargets)
      .set(set)
      .where(
        and(ofTarget(partition, write.target), notNewer(column, version), only),
      )
      .returning({ target: worldTargets.target })
      .prepare();
  const updates = [];
  if (open !== undefined)
    updates.push(
      update(
        {
          open: open.value ? 1 : 0,
          openVersion: open.version,
          closedAt: open.value
            ? null
            : sql`coalesce(${worldTargets.closedAt}, ${open.version})`,
        },
        worldTargets.openVersion,
        open.version,
      ),
    );
  if (driveLabel !== undefined)
    updates.push(
      update(
        {
          driveLabel: driveLabel.value ? 1 : 0,
          driveLabelVersion: driveLabel.version,
        },
        worldTargets.driveLabelVersion,
        driveLabel.version,
      ),
    );
  if (placement !== undefined)
    updates.push(
      update(
        {
          departed: placement.departed ? 1 : 0,
          placementVersion: placement.version,
          ...(placement.scope === null ? {} : { scope: placement.scope }),
        },
        worldTargets.placementVersion,
        placement.version,
        // Only a return is bounded; a departure moves by its version alone.
        returnBound(partition, write.target, placement, readAt),
      ),
    );
  return updates;
}

/**
 * Clears the facts a read no longer lists under the prefixes it lists in
 * full, keeping each one's row and version as what a delayed delivery is
 * compared with.
 */
function dropStatement(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  now: number,
  readAt: number,
) {
  const prefixes = (write.replaces ?? []).map(
    (prefix) =>
      sql`substr(${worldFacts.fact}, 1, ${prefix.length}) = ${prefix}`,
  );
  if (prefixes.length === 0) return null;
  const kept = write.facts.map((fact) => fact.fact);
  return db
    .update(worldFacts)
    .set({
      value: null,
      droppedAt: readAt,
      copiedAt: now,
      confirmedAt: readAt,
    })
    .where(
      and(
        eq(worldFacts.partition, partition),
        eq(worldFacts.target, write.target),
        isNull(worldFacts.droppedAt),
        // What the copy wrote since the read began, the read cannot unlist.
        lt(worldFacts.copiedAt, readAt),
        or(...prefixes),
        kept.length === 0
          ? undefined
          : sql`${worldFacts.fact} not in (${sql.join(
              kept.map((name) => sql`${name}`),
              sql`, `,
            )})`,
      ),
    )
    .prepare();
}

/** The listing row of `prefix`, moved to `at` unless it is already later. */
function listingStatement(
  db: HubDatabase,
  partition: string,
  target: string,
  prefix: string,
  at: number | SQL<number>,
  now: number,
) {
  return db
    .insert(worldFacts)
    .values({
      partition,
      target,
      fact: LISTED + prefix,
      value: null,
      version: 0,
      copiedAt: now,
      droppedAt: at,
    })
    .onConflictDoUpdate({
      target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
      set: {
        copiedAt: now,
        droppedAt: sql`max(${worldFacts.droppedAt}, excluded.dropped_at)`,
      },
    })
    .prepare();
}

/**
 * Removes every fact row of `target`, keeping one listing row at the latest
 * of `atLeast` and every version or drop among them: nothing held before then
 * may come back. That time never moves back. Run `erased` before `purge`.
 */
function erasure(
  db: HubDatabase,
  partition: string,
  target: string,
  atLeast: number | SQL<number>,
  now: number,
) {
  const newest = sql<number>`(select max(max(${worldFacts.version}, coalesce(${worldFacts.droppedAt}, 0))) from ${worldFacts} where ${worldFacts.partition} = ${partition} and ${worldFacts.target} = ${target})`;
  return {
    erased: listingStatement(
      db,
      partition,
      target,
      "",
      sql<number>`max(${atLeast}, coalesce(${newest}, 0))`,
      now,
    ),
    purge: db
      .delete(worldFacts)
      .where(
        and(
          eq(worldFacts.partition, partition),
          eq(worldFacts.target, target),
          sql`${worldFacts.fact} <> ${LISTED}`,
        ),
      )
      .returning({ fact: worldFacts.fact, droppedAt: worldFacts.droppedAt })
      .prepare(),
  };
}

/** A target as the copy first holds it. */
const newTarget = (
  partition: string,
  target: string,
  kind: TargetKind,
  copiedAt: number,
) => ({
  partition,
  target,
  kind,
  open: 1,
  openVersion: 0,
  driveLabel: 0,
  driveLabelVersion: 0,
  departed: 0,
  placementVersion: 0,
  readMinuteAt: 0,
  readsInMinute: 0,
  copiedAt,
});

/**
 * Departs an issue's target for a departure admitted at `at` and not yet
 * applied, leaving what an applied one leaves: departed, with no facts,
 * erased as of `at`. Its placement records the source version when given;
 * the time erased up to is what bounds a return. An issue the copy
 * holds no target of gets one, so a write that comes later is judged against
 * the departure too, and a sweep begun before `at` spares it.
 */
export function forgetContent(
  db: HubDatabase,
  partition: string,
  target: string,
  at: number,
  sourceVersion?: number,
) {
  const stamped = db
    .insert(worldTargets)
    .values({
      ...newTarget(partition, target, "linear", at),
      departed: 1,
      placementVersion: sourceVersion ?? 0,
    })
    .onConflictDoUpdate({
      target: [worldTargets.partition, worldTargets.target],
      set: {
        departed: 1,
        copiedAt: sql`max(${worldTargets.copiedAt}, ${at})`,
        readDueAt: null,
        markedAt: null,
        ...(sourceVersion === undefined
          ? {}
          : { placementVersion: sourceVersion }),
      },
    })
    .prepare();
  const { erased, purge } = erasure(db, partition, target, at, at);
  const bumps = bumpStatements(db, partition, at);
  return {
    statements: [stamped, erased, purge, ...bumps.statements],
    /** Departs the target; 1 when that cleared a held fact, which bumps its version. */
    run: () => {
      stamped.run();
      erased.run();
      const cleared = purge.all().some((row) => row.droppedAt === null);
      return cleared && bumps.bump(target, ["state"]) ? 1 : 0;
    },
  };
}

/** The statements of one target's write. */
function targetStatements(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  now: number,
  read: { at: number; swept: boolean } | null,
) {
  const { target } = write;
  const facts = and(
    eq(worldFacts.partition, partition),
    eq(worldFacts.target, target),
  );
  const put = (fact: FactWrite) => {
    const values = {
      value: stored(fact.value),
      version: fact.version,
      copiedAt: now,
      droppedAt: null,
    };
    const confirmed = read === null ? {} : { confirmedAt: read.at };
    return db
      .insert(worldFacts)
      .values({
        partition,
        target,
        fact: fact.fact,
        ...values,
        ...confirmed,
      })
      .onConflictDoUpdate({
        target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
        set: {
          ...values,
          // A restored fact keeps the newest version it was ever given.
          version: sql`max(${worldFacts.version}, ${fact.version})`,
          ...confirmed,
        },
      })
      .prepare();
  };
  const stamp = (set: Partial<typeof worldTargets.$inferInsert>) =>
    db
      .update(worldTargets)
      .set(set)
      .where(ofTarget(partition, target))
      .prepare();
  return {
    ensure: db
      .insert(worldTargets)
      .values(newTarget(partition, target, write.kind, now))
      .onConflictDoNothing()
      .prepare(),
    flags: flagStatements(db, partition, write, read?.at ?? null),
    prior: db
      .select({
        scope: worldTargets.scope,
        open: worldTargets.open,
        openVersion: worldTargets.openVersion,
        driveLabel: worldTargets.driveLabel,
        driveLabelVersion: worldTargets.driveLabelVersion,
        departed: worldTargets.departed,
        placementVersion: worldTargets.placementVersion,
      })
      .from(worldTargets)
      .where(ofTarget(partition, target))
      .prepare(),
    placed: db
      .select({
        departed: worldTargets.departed,
        placementVersion: worldTargets.placementVersion,
      })
      .from(worldTargets)
      .where(ofTarget(partition, target))
      .prepare(),
    held: db
      .select({
        fact: worldFacts.fact,
        value: worldFacts.value,
        version: worldFacts.version,
        copiedAt: worldFacts.copiedAt,
        droppedAt: worldFacts.droppedAt,
      })
      .from(worldFacts)
      .where(facts)
      .prepare(),
    // A departure erases every fact held as of its placement.
    ...erasure(
      db,
      partition,
      target,
      sql<number>`(select ${worldTargets.placementVersion} from ${worldTargets} where ${worldTargets.partition} = ${partition} and ${worldTargets.target} = ${target})`,
      now,
    ),
    puts: write.facts.map(put),
    listings:
      read === null
        ? []
        : (write.replaces ?? []).map((prefix) =>
            listingStatement(db, partition, target, prefix, read.at, now),
          ),
    drop:
      read === null ? null : dropStatement(db, partition, write, now, read.at),
    confirmed: read === null ? null : stamp({ confirmedAt: read.at }),
    swept: read?.swept ? stamp({ sweptAt: read.at }) : null,
    copied: stamp({ copiedAt: now }),
    mark: db
      .update(worldTargets)
      .set(markedAt(now))
      .where(ofTarget(partition, target))
      .prepare(),
  };
}

type TargetStatements = ReturnType<typeof targetStatements>;

type HeldRow = ReturnType<TargetStatements["held"]["all"]>[number];

/**
 * The latest time a listing row says `name` was not there unless held, or
 * -Infinity when none covers it.
 */
function listedAt(held: ReadonlyMap<string, HeldRow>, name: string): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const row of held.values())
    if (
      row.fact.startsWith(LISTED) &&
      name.startsWith(row.fact.slice(LISTED.length))
    )
      latest = Math.max(latest, row.droppedAt ?? latest);
  return latest;
}

/** The time `name` is held gone as of: its drop, or a listing that covers it. */
function goneSince(held: ReadonlyMap<string, HeldRow>, name: string): number {
  return Math.max(
    held.get(name)?.droppedAt ?? Number.NEGATIVE_INFINITY,
    listedAt(held, name),
  );
}

/**
 * Why a write's fact may not go over the held one: the held one is newer
 * (`stale`), or the two cannot be ordered and only a read can say
 * (`unplaced`); `old` is a delivery there is nothing to learn from, and null
 * lets the fact in. A fact that is not held, dropped or never seen, is held
 * gone as of the latest read or departure that says so: a later read brings
 * it in, and a delivery only with a version after that.
 */
function refusal(
  held: ReadonlyMap<string, HeldRow>,
  fact: FactWrite,
  readAt: number | null,
): "stale" | "unplaced" | "old" | null {
  const was = held.get(fact.fact);
  if (was !== undefined && was.droppedAt === null)
    return againstLive(was, fact, readAt);
  const goneAt = goneSince(held, fact.fact);
  if (readAt !== null) return readAt < goneAt ? "stale" : null;
  if (fact.version > goneAt) return null;
  return was === undefined || fact.version > was.version ? "unplaced" : "old";
}

/** `refusal` over a fact the copy holds. */
function againstLive(
  was: HeldRow,
  fact: FactWrite,
  readAt: number | null,
): "stale" | "unplaced" | "old" | null {
  const same = was.value === stored(fact.value);
  if (fact.version < was.version)
    // A read that sees the held value again contradicts nothing.
    return readAt !== null && same ? null : "stale";
  if (readAt !== null || fact.version > was.version) return null;
  return same ? "old" : "unplaced";
}

/**
 * Puts each fact the write may place over the held one: which values moved,
 * whether any was accepted, whether a delivery met what it cannot be ordered
 * against, and whether the copy holds something newer than the write's.
 */
function putFacts(
  statements: TargetStatements,
  held: ReadonlyMap<string, HeldRow>,
  write: TargetWrite,
  readAt: number | null,
) {
  const changed: string[] = [];
  let written = false;
  let conflict = false;
  let stale = false;
  write.facts.forEach((fact, at) => {
    const refused = refusal(held, fact, readAt);
    if (refused !== null) {
      stale ||= refused === "stale";
      conflict ||= refused === "unplaced";
      return;
    }
    const was = held.get(fact.fact);
    if (was === undefined || was.value !== stored(fact.value))
      changed.push(fact.fact);
    written = true;
    statements.puts[at]?.run();
  });
  return { changed, written, conflict, stale };
}

/**
 * Drops what a read no longer lists under the prefixes it lists in full, and
 * records that it listed them: which values that cleared, and whether the
 * copy holds a fact there, written since the read began, that the read never
 * saw.
 */
function dropUnlisted(
  statements: TargetStatements,
  held: ReadonlyMap<string, HeldRow>,
  write: TargetWrite,
  readAt: number,
) {
  const named = new Set(write.facts.map((fact) => fact.fact));
  const unlisted = [...held.values()].filter(
    (row) =>
      row.droppedAt === null &&
      !named.has(row.fact) &&
      (write.replaces ?? []).some((prefix) => row.fact.startsWith(prefix)),
  );
  statements.drop?.run();
  for (const listing of statements.listings) listing.run();
  return {
    changed: unlisted
      .filter((row) => row.copiedAt < readAt && row.value !== null)
      .map((row) => row.fact),
    stale: unlisted.some((row) => row.copiedAt >= readAt),
  };
}

/** The facts of a target that did not depart: the puts, then a read's drops. */
function placeFacts(
  statements: TargetStatements,
  write: TargetWrite,
  readAt: number | null,
) {
  const held = new Map(
    statements.held.all().map((row) => [row.fact, row] as const),
  );
  const head = held.get("head")?.value;
  if (write.forHead !== undefined && head !== stored(write.forHead)) {
    // The PR timestamp can move without its head moving. A check run's
    // identity binds it to a commit, while a status context can be reused.
    const older = write.facts.every((fact) => {
      const version = held.get(fact.fact)?.version;
      return (
        fact.fact.startsWith("check:") &&
        version !== undefined &&
        fact.version < version
      );
    });
    return { changed: [], written: false, conflict: !older, stale: older };
  }
  const put = putFacts(statements, held, write, readAt);
  const watch = write.markOnHeadChange;
  if (
    (watch === "discovered" || (watch === "known" && head != null)) &&
    put.changed.includes("head")
  )
    statements.mark.run();
  if (readAt === null) return put;
  const dropped = dropUnlisted(statements, held, write, readAt);
  return {
    ...put,
    changed: [...put.changed, ...dropped.changed],
    stale: put.stale || dropped.stale,
  };
}

/** Removes a departed target's facts, keeping when it erased them. */
function eraseFacts(statements: TargetStatements) {
  statements.erased.run();
  const changed = statements.purge
    .all()
    .filter((row) => row.droppedAt === null)
    .map((row) => row.fact);
  return { changed, written: false, conflict: false, stale: false };
}

/**
 * The team a tracker issue's placement moved it out of, when the write
 * placed it in another: null when it stayed, departed or was not placed.
 */
function leftTeam(
  before: string | null | undefined,
  write: TargetWrite,
  placed: boolean,
): string | null {
  const into = write.placement?.scope ?? null;
  return placed && before != null && into !== null && into !== before
    ? before
    : null;
}

/**
 * Runs one target's write: which facts moved, whether it met a conflict,
 * and the team a placement moved a tracker issue out of.
 */
function runTarget(
  statements: TargetStatements,
  write: TargetWrite,
  readAt: number | null,
): { changed: string[]; conflict: boolean; left: string | null } {
  statements.ensure.run();
  const before = statements.prior.all()[0];
  const order = flagOrder(before, write, readAt);
  const flagged = statements.flags.map((flag) => flag.all().length > 0);
  // The placement's update, when the write has one, is the last flag.
  const left = leftTeam(
    before?.scope,
    write,
    write.placement !== undefined && flagged.at(-1) === true,
  );
  const placed = statements.placed.all()[0];
  const result =
    placed?.departed === 1
      ? eraseFacts(statements)
      : placeFacts(statements, write, readAt);
  const unplaced =
    placed !== undefined && boundOut(placed, write.placement, readAt);
  const conflict = result.conflict || unplaced || order.conflict;
  settleTarget(
    statements,
    write,
    readAt,
    {
      ...result,
      conflict,
      // A read the departure bounds out, or one behind a held flag, confirms nothing.
      stale: result.stale || unplaced || order.stale,
    },
    flagged.includes(true),
  );
  return { changed: result.changed, conflict, left };
}

/** Stamps and marks a target as its facts' write came out. */
function settleTarget(
  statements: TargetStatements,
  write: TargetWrite,
  readAt: number | null,
  result: ReturnType<typeof placeFacts>,
  flagged: boolean,
) {
  const { changed, written, conflict, stale } = result;
  if (!stale) statements.confirmed?.run();
  statements.swept?.run();
  // Any accepted write stamps the target, moved or not: the sweep spares it.
  if (flagged || written || changed.length > 0) statements.copied.run();
  // A fixed-cap read waits for a new delivery or sweep even when its
  // header is stale. Keep any mark a separate write has already made.
  const behind =
    stale &&
    readAt !== null &&
    !write.facts.some(
      ({ fact, value }) =>
        fact === PULL_READ_INCOMPLETE && typeof value === "string",
    );
  if (write.mark === true || conflict || behind) statements.mark.run();
}

/** Why a target's write is refused, or null when it is within bounds. */
function unbounded(write: TargetWrite): string | null {
  if (write.facts.length > MOST) return `at most ${MOST} facts of one target`;
  if ((write.replaces?.length ?? 0) > MOST_PREFIXES)
    return `at most ${MOST_PREFIXES} replaced prefixes of one target`;
  if (new Set(write.facts.map((fact) => fact.fact)).size < write.facts.length)
    return "a target's write names each fact once";
  if (
    [...write.facts.map((fact) => fact.fact), ...(write.replaces ?? [])].some(
      (name) => name.startsWith(LISTED),
    )
  )
    return "a fact's name may not start with the listing mark";
  if (!(write.moved ?? []).every(isChangeKind))
    return "a write's moved kinds are the change feed's kinds";
  return null;
}

export const writeWorldImpl = implement(
  writeWorld,
  (db, partition, { writes, now, read, applied }) => {
    if (!isTime(now) || (read !== null && !isTime(read.at)))
      return refuse(
        writeWorld.name,
        "now and read.at must be whole milliseconds",
      );
    if (writes.length > MOST || applied.length > MOST)
      return refuse(
        writeWorld.name,
        `at most ${MOST} writes and ${MOST} deliveries`,
      );
    for (const write of writes) {
      const reason = unbounded(write);
      if (reason !== null) return refuse(writeWorld.name, reason);
    }
    const prepared = writes.map((write) =>
      targetStatements(db, partition, write, now, read),
    );
    const applies = applied.map(({ source, deliveryId }) =>
      db
        .update(webhookBodies)
        .set({ appliedAt: now, body: null, size: 0 })
        .where(
          and(
            eq(webhookBodies.partition, partition),
            eq(webhookBodies.source, source),
            eq(webhookBodies.deliveryId, deliveryId),
            isNull(webhookBodies.appliedAt),
          ),
        )
        .prepare(),
    );
    const heldTotal =
      applies.length === 0
        ? null
        : db
            .select({
              bytes: sql<number>`coalesce(sum(${webhookBodies.size}), 0)`,
            })
            .from(webhookBodies)
            .where(
              and(
                eq(webhookBodies.partition, partition),
                isNull(webhookBodies.appliedAt),
              ),
            )
            .prepare();
    const bumps = bumpStatements(db, partition, now);
    return ok({
      statements: [
        ...prepared.flatMap((s) =>
          [
            s.ensure,
            s.prior,
            ...s.flags,
            s.placed,
            s.erased,
            s.purge,
            s.held,
            ...s.puts,
            s.drop,
            ...s.listings,
            s.confirmed,
            s.swept,
            s.copied,
            s.mark,
          ].filter((statement) => statement !== null),
        ),
        ...applies,
        ...(heldTotal === null ? [] : [heldTotal]),
        ...bumps.statements,
      ],
      run: () => {
        const changed: { target: string; facts: string[] }[] = [];
        const conflicts: string[] = [];
        let bumped = 0;
        prepared.forEach((statements, at) => {
          const write = writes[at] as TargetWrite;
          const result = runTarget(statements, write, read?.at ?? null);
          if (result.changed.length > 0)
            changed.push({ target: write.target, facts: result.changed });
          if (result.conflict) conflicts.push(write.target);
          // The facts that moved, and what the write says moved that the
          // copy keeps no fact of, bump the target in the same transaction.
          // A tracker issue placed in another team moved its `state` for
          // the hosts of both teams: the new one sees it arrive, the old
          // one sees it go.
          const moved = [
            ...(write.moved ?? []),
            ...(result.left === null ? [] : (["state"] as const)),
          ];
          const kinds = movedKinds(result.changed, moved);
          if (bumps.bump(write.target, kinds)) bumped++;
          if (
            result.left !== null &&
            bumps.bump(write.target, ["state"], result.left)
          )
            bumped++;
        });
        for (const apply of applies) apply.run();
        return {
          changed,
          conflicts,
          bumped,
          ...(heldTotal === null
            ? {}
            : { heldBodyBytes: Number(heldTotal.all()[0]?.bytes ?? 0) }),
        };
      },
    });
  },
);
