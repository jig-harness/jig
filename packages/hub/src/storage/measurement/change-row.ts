// Scope: making the row of one merged change from what the Hub still has, and
// writing it. What an earlier row knows stays where the facts below it have gone,
// so the row is the same however often and in whatever order it is made.
import { sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { first, type Queries } from "../connection.ts";
import { CONFIGURED_MERGE_ACTOR, takeoverOf } from "../pull-takeover.ts";
import { canonicalJson } from "../records.ts";
import type { SourceItemRef } from "../source-model.ts";
import { workIdOf } from "../work-id.ts";
import { ofRepository } from "./boundary.ts";
import {
  CHANGE_RECORD,
  type ChangeRecord,
  changeRecordIn,
  type ChangeRun,
  type ChangeSizes,
  parentDayOf,
  withoutParent,
  withoutStart,
} from "./change-record.ts";
import {
  attemptsOfChange,
  firstStarts,
  isSameAttempt,
  runsOf,
  withKnown,
} from "./change-runs.ts";
import {
  hasNewReads,
  NO_READS,
  readSizes,
  type SizesSoFar,
  withFinalHead,
  withHeld,
} from "./change-sizes.ts";
import { pullPurges, purgeOf } from "./erased.ts";
import {
  coveredBy,
  endedWithPull,
  parentIn,
  parentsEnded,
  repositoriesNow,
} from "./kept-names.ts";
import { dayOf, keptAfter } from "./periods.ts";
import { MAX_BINDING } from "./run-record.ts";
import type { Openings } from "./samples.ts";

const MAX_RUNS = 100;

export interface Merged {
  readonly ref: SourceItemRef;
  /** When the forge says that it was merged. */
  readonly endMs: number;
  readonly head: string | null;
  readonly base: string | null;
}

/** A row without its sizes, which may take more than one decision to read. */
export interface BuiltChange {
  readonly dayMs: number;
  readonly names: readonly string[];
  readonly row: Omit<ChangeRecord, keyof ChangeSizes | "repositories">;
  /** The sizes that an earlier row has. */
  readonly sizes?: ChangeSizes;
  /** Reads up to this time were purged. */
  readonly purgedMs: number;
  readonly stored?: { readonly body: string; readonly binding: string };
}

/** The earlier row, unless it had its time. */
function storedChange(tx: Queries, { partition, item }: SourceItemRef) {
  const row = first<{ body: string; binding: string; occurred_ms: bigint }>(
    tx,
    sql`SELECT body,binding,occurred_ms FROM event_record WHERE p=${partition}
      AND family=${CHANGE_RECORD} AND entity=${item} AND revision=1`,
  );
  return row && { row, kept: changeRecordIn(row) };
}

/** When the Hub first heard of the merge, for as long as it has that evidence. */
const learnedAt = (tx: Queries, { partition, item }: SourceItemRef) =>
  first<{ at: bigint | null }>(
    tx,
    sql`SELECT min(observed_ms) AS at FROM observation WHERE p=${partition}
      AND source='forge-landed' AND event_id=${canonicalJson([item, "merge"])}`,
  )?.at ?? null;

function daysOf(
  tx: Queries,
  { ref, endMs }: Merged,
  stored: ReturnType<typeof storedChange>,
) {
  if (stored?.kept)
    return {
      dayMs: Number(stored.row.occurred_ms),
      learnedDayMs: stored.kept.record.learnedDayMs,
    };
  const heard = learnedAt(tx, ref);
  // A forge whose clock is ahead names a time that no purge covers.
  const dayMs = dayOf(heard === null ? endMs : Math.min(endMs, Number(heard)));
  const learnedDayMs = heard === null ? dayMs : dayOf(Number(heard));
  return {
    dayMs,
    learnedDayMs: learnedDayMs === dayMs ? undefined : learnedDayMs,
  };
}

/** The runs that still have their time and that no purge ended. */
function lastingRuns(
  tx: Queries,
  runs: readonly ChangeRun[],
  names: readonly string[],
  nowMs: number,
): readonly ChangeRun[] {
  const after = keptAfter(nowMs);
  const covered = coveredBy(tx);
  const ended = endedWithPull(
    tx,
    runs.map(({ workId }) => workId),
  );
  const losesParent = parentsEnded(
    tx,
    runs.map(({ start }) => parentIn(start)),
  );
  return runs
    .filter(
      ({ workId, attempt, dayMs }) =>
        dayMs > after &&
        !covered(names, dayMs) &&
        !ended(workId, dayMs, attempt),
    )
    .map((run) =>
      losesParent(parentIn(run.start), parentDayOf(run))
        ? withoutParent(run)
        : run,
    );
}

/** What Jig did for a pull request, or undefined when it had no part in it. */
function partOf(
  tx: Queries,
  ref: SourceItemRef,
  pullId: string,
  openings: Openings,
) {
  const takeover = takeoverOf(tx, ref);
  const taken =
    takeover?.actor === CONFIGURED_MERGE_ACTOR ? undefined : takeover;
  const openers = openings(pullId);
  const issues = [
    ...new Set([...openers, ...(taken ? [taken.issue] : [])]),
  ].filter((workId) => workId !== pullId);
  const { attempts, isShared } = attemptsOfChange(tx, pullId, issues, openings);
  if (attempts.length === 0 && openers.length === 0 && !taken) return undefined;
  const works = [
    ...new Set([pullId, ...issues, ...attempts.map(({ workId }) => workId)]),
  ];
  return { attempts, isShared, works, takenOver: taken !== undefined };
}

/** Every repository that the work of a change rests on. */
const namesOf = (
  tx: Queries,
  { partition }: SourceItemRef,
  works: readonly string[],
  known: readonly string[],
): readonly string[] =>
  [
    ...new Set([
      ...ofRepository(partition),
      ...known,
      ...works.flatMap(repositoriesNow(tx, works)),
    ]),
  ].sort(byCodeUnit);

/** Up to when a purge took what the change rests on, or 0. */
const purgedThrough = (
  tx: Queries,
  names: readonly string[],
  pullId: string,
): number =>
  Math.max(
    purgeOf(tx, names, 0) ?? 0,
    ...pullPurges(tx)
      .filter((purge) => purge.pullId === pullId)
      .map(({ throughMs }) => throughMs),
  );

type Row = BuiltChange["row"];
/** The marks that are true. */
const marked = (
  marks: {
    readonly [Mark in keyof Row]?: Row[Mark] | undefined | false;
  },
): Partial<Row> =>
  Object.fromEntries(Object.entries(marks).filter(([, value]) => value));

/** The row of a merged change, or undefined when Jig had no part in it, when it
 * had its time, or when a purge ended it. */
export function buildChange(
  tx: Queries,
  merged: Merged,
  openings: Openings,
  nowMs: number,
): BuiltChange | undefined {
  const { ref, endMs } = merged;
  const pullId = workIdOf(ref);
  const part = pullId && partOf(tx, ref, pullId, openings);
  if (!part) return undefined;
  const stored = storedChange(tx, ref);
  const held = stored?.kept?.record;
  const { dayMs, learnedDayMs } = daysOf(tx, merged, stored);
  if (dayMs <= keptAfter(nowMs)) return undefined;
  const known = runsOf(tx, part.attempts, endMs);
  const names = namesOf(tx, ref, part.works, [
    ...(stored?.kept?.names ?? []),
    ...known.flatMap((run) => run.names),
  ]);
  if (coveredBy(tx)(names, dayMs) || endedWithPull(tx, [pullId])(pullId, dayMs))
    return undefined;
  const isFirst = firstStarts(part.attempts);
  const all = part.attempts.flatMap((one) => {
    const run = known.find((other) => isSameAttempt(other.run, one))?.run;
    const before = held?.runs.find((other) => isSameAttempt(other, one));
    const kept = run ? withKnown(run, before) : before;
    return kept ? (isFirst(one) ? kept : withoutStart(kept)) : [];
  });
  const lasting = lastingRuns(tx, all, names, nowMs);
  const purgedMs = purgedThrough(tx, names, pullId);
  return {
    dayMs,
    names,
    purgedMs,
    ...(held && { sizes: held }),
    ...(stored && { stored: stored.row }),
    row: {
      version: 1,
      end: "merged",
      runs: lasting.slice(0, MAX_RUNS),
      ...marked({
        learnedDayMs,
        takenOver: part.takenOver,
        sharedRuns: part.isShared,
        moreRuns: lasting.length > MAX_RUNS,
        isPartial:
          lasting.length < all.length || purgedMs > 0 || held?.isPartial,
        lost: held?.lost || (stored !== undefined && !stored.kept),
      }),
    },
  };
}

/** The sizes of a change, with the next page of its reads when no earlier row has
 * them, or when there are new ones. */
export function sizesOf(
  tx: Queries,
  { ref, endMs, head, base }: Merged,
  built: BuiltChange,
  so: SizesSoFar = NO_READS,
): { readonly sizes: SizesSoFar; readonly isDone: boolean } {
  const held = built.sizes;
  const ended = (known: ChangeSizes) => withFinalHead(known, head, base);
  if (held && !hasNewReads(tx, ref, held.lastRead ?? 0))
    return { sizes: { ...ended(held), after: 0 }, isDone: true };
  const { sizes, isDone } = readSizes(tx, ref, so, {
    purgedMs: built.purgedMs,
    endMs,
  });
  if (!isDone) return { sizes, isDone };
  const { after: lastRead, ...read } = sizes;
  const known = ended(withHeld(ended(read), held));
  return { sizes: { ...known, lastRead, after: 0 }, isDone };
}

/** Write the row in place of the earlier one. False when it says the same. */
export function writeChange(
  tx: Queries,
  { ref: { partition, item } }: Merged,
  { row, names, dayMs, stored }: BuiltChange,
  { versions, last, lastRead, moreVersions, areas }: ChangeSizes,
): boolean {
  const listed = canonicalJson(names);
  const isShort = Buffer.byteLength(listed) <= MAX_BINDING;
  const binding = isShort ? listed : "[]";
  const body = canonicalJson({
    ...row,
    versions,
    ...(last === undefined ? {} : { last }),
    ...(lastRead ? { lastRead } : {}),
    ...(moreVersions && { moreVersions }),
    ...(areas && { areas }),
    ...(isShort ? {} : { repositories: names }),
  } satisfies ChangeRecord);
  if (stored?.body === body && stored.binding === binding) return false;
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES (${partition},${CHANGE_RECORD},${item},1,${binding},${dayMs},${body})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
      occurred_ms=excluded.occurred_ms,body=excluded.body`);
  return true;
}
