// Scope: ending what the Hub keeps of a purged repository or pull request: what
// claims copied, what reports said of their runs, the rows of changes, the waits
// that ended, those for a place that stand, and the answers to reviews. No total and no evidence names
// these rows, so a purge looks for them on its own, in the partition of the work
// and in each repository's own. How far it has come is held in memory: a Hub that
// starts again looks once more, because a restored copy or an older Hub may have
// left some of them.
import { sql } from "drizzle-orm/sql";
import { CLAIM_FACTS } from "../claim-facts.ts";
import type { Queries, ReviewDigest } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { ENDED_WAIT, PLACE_WAIT, REVIEW_ANSWERS } from "../source-events.ts";
import { workIdOf } from "../work-id.ts";
import { ofRepository } from "./boundary.ts";
import {
  CHANGE_RECORD,
  changeRecordIn,
  parentDayOf,
  withoutParent,
  withoutRuns,
} from "./change-record.ts";
import { measurementPurges, pullPurges } from "./erased.ts";
import { lookAtPackagesAgain } from "./kept-packages.ts";
import {
  coveredBy,
  endedWithPull,
  isNames,
  lastPurge,
  parentIn,
  parentsEnded,
  placeNames,
  repositoriesNow,
} from "./kept-names.ts";
import { type Fields, fields } from "./model.ts";
import { commentEndedWithPull } from "./review-answers.ts";
import { RUN_RECORD, runRecordIn } from "./run-record.ts";

/** How many rows one decision reads. */
const PAGE = 500;

interface Walk {
  /** The purges it is for. */
  readonly purges: string;
  /** When it began. */
  readonly startedAtMs: number;
  /** The last row that was read, or undefined when all of them were. */
  after: readonly [family: string, workId: string, attempt: bigint] | undefined;
}

/** By the connection that decides, and by partition. */
const walks = new WeakMap<Queries, Map<string, Walk>>();

function walksOf(tx: Queries): Map<string, Walk> {
  const held = walks.get(tx) ?? new Map<string, Walk>();
  walks.set(tx, held);
  return held;
}

function walkFor(tx: Queries, partition: string, nowMs: number): Walk {
  const purges = canonicalJson([...measurementPurges(tx), ...pullPurges(tx)]);
  const held = walksOf(tx).get(partition);
  if (held?.purges === purges) return held;
  const walk: Walk = {
    purges,
    startedAtMs: nowMs,
    after: purges === "[]" ? undefined : ["", "", 0n],
  };
  walksOf(tx).set(partition, walk);
  return walk;
}

/** The repositories that a row names, or undefined when they can't be read. */
function namedIn(binding: string): readonly string[] | undefined {
  const names: unknown = parseStoredJson(binding);
  return isNames(names) ? names : undefined;
}

interface KeptRow {
  readonly p: string;
  readonly family: string;
  readonly entity: string;
  readonly revision: bigint;
  readonly binding: string;
  readonly occurred_ms: bigint;
  readonly body: string;
}

/** What a purge changes in a page of rows. */
interface Ended {
  readonly gone: readonly KeptRow[];
  /** Those that keep something, with the rest of their body. */
  readonly shorter: readonly { readonly row: KeptRow; readonly body: string }[];
}

/** The work of a row. In a repository's own partition a row names the item. */
const workOf = ({ p, entity }: KeptRow): string =>
  (p === "work" ? undefined : workIdOf({ partition: p, item: entity })) ??
  entity;

/** The attempt that a row is about. Waits are numbered by themselves. */
const attemptOf = ({ family, revision }: KeptRow) =>
  family === ENDED_WAIT || family === PLACE_WAIT ? undefined : Number(revision);

/** Whether a purge ends a whole row: by the repositories it names, by where its
 * work is now and all it acted on, and by the partition it lies in. A row that
 * cannot be read may name the repository, and nobody can use it. */
function wholeEnds(
  tx: Queries,
  page: readonly KeptRow[],
  digest: ReviewDigest | undefined,
) {
  const works = page.map(workOf);
  const now = repositoriesNow(tx, works);
  const ended = endedWithPull(tx, works);
  const partition = page[0]?.p ?? "work";
  const commentEnded = commentEndedWithPull(tx, partition, digest);
  const covered = coveredBy(tx);
  const last = lastPurge(tx);
  return (row: KeptRow, body: Fields | undefined): boolean => {
    const atMs = Number(row.occurred_ms);
    const names = namedIn(row.binding);
    return (
      covered(
        [...(names ?? []), ...now(workOf(row)), ...ofRepository(row.p)],
        atMs,
      ) ||
      ((!names || !body) && atMs <= last) ||
      ended(workOf(row), atMs, attemptOf(row)) ||
      (partition !== "work" &&
        row.family === REVIEW_ANSWERS &&
        commentEnded(row.entity, body, atMs))
    );
  };
}

/** Which rows a purge ends where nothing in the body has a repository or a time
 * of its own. */
function endedWhole(
  tx: Queries,
  page: readonly KeptRow[],
  digest: ReviewDigest | undefined,
): Ended {
  const ends = wholeEnds(tx, page, digest);
  return {
    gone: page.filter((row) => ends(row, fields(parseStoredJson(row.body)))),
    shorter: [],
  };
}

/** The waits for a place that a purge ends while they stand, and the marks of a
 * pause. Their binding names a loop, so the body has the repositories. */
function endedPlaces(tx: Queries, page: readonly KeptRow[]): Ended {
  const ends = wholeEnds(tx, page, undefined);
  return {
    gone: page.filter((row) => {
      const body = fields(parseStoredJson(row.body));
      const names = placeNames(body);
      return ends({ ...row, binding: names ? canonicalJson(names) : "" }, body);
    }),
    shorter: [],
  };
}

/** Which claims a purge ends, and which only name one of its items as their
 * parent. Those are of another repository and lose the parent alone. */
function endedClaims(tx: Queries, page: readonly KeptRow[]): Ended {
  const claims = page.map((row) => {
    const body = fields(parseStoredJson(row.body));
    return { row, body, parent: parentIn(body) };
  });
  const ends = wholeEnds(tx, page, undefined);
  const losesParent = parentsEnded(
    tx,
    claims.map(({ parent }) => parent),
  );
  const gone: KeptRow[] = [];
  const shorter: { row: KeptRow; body: string }[] = [];
  for (const { row, body, parent } of claims) {
    const atMs = Number(row.occurred_ms);
    if (ends(row, body)) gone.push(row);
    else if (body && losesParent(parent, atMs)) {
      const { parent: _parent, ...rest } = body;
      shorter.push({ row, body: canonicalJson(rest) });
    }
  }
  return { gone, shorter };
}

/** Which runs a purge ends. The reports of one attempt may lie on both sides of
 * it, so a row can keep the later one. Nobody can say when the reports of a row
 * that cannot be read ended, so any purge of a repository takes all of it. That
 * of a pull request takes none of other work. */
function endedRuns(tx: Queries, page: readonly KeptRow[]): Ended {
  const works = page.map(({ entity }) => entity);
  const now = repositoriesNow(tx, works);
  const ended = endedWithPull(tx, works);
  const covered = coveredBy(tx);
  const last = lastPurge(tx);
  const gone: KeptRow[] = [];
  const shorter: { row: KeptRow; body: string }[] = [];
  for (const row of page) {
    const endedAt = (atMs: number) =>
      ended(row.entity, atMs, Number(row.revision));
    const kept = runRecordIn(row);
    if (!kept) {
      if (last > 0 || endedAt(Number(row.occurred_ms))) gone.push(row);
      continue;
    }
    const names = [...kept.names, ...now(row.entity)];
    const reports = kept.record.reports.filter(
      ({ atMs }) => !covered(names, atMs) && !endedAt(atMs),
    );
    if (reports.length === 0) gone.push(row);
    else if (reports.length !== kept.record.reports.length)
      shorter.push({
        row,
        body: canonicalJson({ ...fields(parseStoredJson(row.body)), reports }),
      });
  }
  return { gone, shorter };
}

/** Which changes a purge ends. Another one keeps its row and loses the runs that
 * a purge ended, such as those of a pull request that it replaced. */
function endedChanges(tx: Queries, page: readonly KeptRow[]): Ended {
  const rows = page.map((row) => ({ row, kept: changeRecordIn(row) }));
  const works = rows.flatMap(({ row, kept }) => [
    workOf(row),
    ...(kept?.record.runs ?? []).map(({ workId }) => workId),
  ]);
  const now = repositoriesNow(tx, works);
  const ended = endedWithPull(tx, works);
  const covered = coveredBy(tx);
  const last = lastPurge(tx);
  const losesParent = parentsEnded(
    tx,
    rows.flatMap(({ kept }) =>
      (kept?.record.runs ?? []).map(({ start }) => parentIn(start)),
    ),
  );
  const gone: KeptRow[] = [];
  const shorter: { row: KeptRow; body: string }[] = [];
  for (const { row, kept } of rows) {
    const atMs = Number(row.occurred_ms);
    const runs = kept?.record.runs ?? [];
    const names = [
      ...ofRepository(row.p),
      ...(kept?.names ?? []),
      ...runs.flatMap(({ workId }) => now(workId)),
    ];
    if (
      covered(names, atMs) ||
      ended(workOf(row), atMs) ||
      (!kept && atMs <= last)
    )
      gone.push(row);
    else if (kept) {
      const body = withoutRuns(
        row.body,
        ({ workId, attempt, dayMs }) =>
          covered(names, dayMs) || ended(workId, dayMs, attempt),
        (run) =>
          losesParent(parentIn(run.start), parentDayOf(run))
            ? withoutParent(run)
            : run,
      );
      if (body !== undefined) shorter.push({ row, body });
    }
  }
  return { gone, shorter };
}

const FAMILIES = [
  [CHANGE_RECORD, endedChanges],
  [CLAIM_FACTS, endedClaims],
  [ENDED_WAIT, endedWhole],
  [PLACE_WAIT, endedPlaces],
  [REVIEW_ANSWERS, endedWhole],
  [RUN_RECORD, endedRuns],
] as const;

/** Remove and shorten the rows of a page of one partition. True when there were
 * any. */
function endPage(
  tx: Queries,
  partition: string,
  page: readonly KeptRow[],
  digest: ReviewDigest | undefined,
): boolean {
  let hasChanged = false;
  for (const [name, endedOf] of FAMILIES) {
    const own = page.filter(({ family }) => family === name);
    if (own.length === 0) continue;
    const { gone, shorter } = endedOf(tx, own, digest);
    if (gone.length > 0)
      tx.run(sql`DELETE FROM event_record WHERE p=${partition} AND family=${name}
        AND (entity,revision) IN (SELECT CAST(json_extract(value,'$[0]') AS TEXT),
          CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(${canonicalJson(
            gone.map(({ entity, revision }) => [entity, String(revision)]),
          )}))`);
    for (const { row, body } of shorter)
      tx.run(sql`UPDATE event_record SET body=${body} WHERE p=${partition} AND family=${name}
        AND entity=${row.entity} AND revision=${row.revision}`);
    if (gone.length > 0 && name === CLAIM_FACTS) lookAtPackagesAgain(tx);
    if (gone.length > 0 || shorter.length > 0) hasChanged = true;
  }
  return hasChanged;
}

/** Remove what is kept of the work of a purged repository or pull request. True
 * while there may be more. */
export const forgetKept =
  (digest: ReviewDigest | undefined) =>
  (tx: Queries, partition: string, nowMs: number): boolean => {
    if (partition !== "work" && !partition.startsWith("repo:")) return false;
    const walk = walkFor(tx, partition, nowMs);
    if (!walk.after) return false;
    const [family, workId, attempt] = walk.after;
    const page = tx.all<KeptRow>(
      sql`SELECT p,family,entity,revision,binding,occurred_ms,body FROM event_record
      WHERE p=${partition} AND family IN (${CHANGE_RECORD},${CLAIM_FACTS},${ENDED_WAIT},${PLACE_WAIT},${REVIEW_ANSWERS},${RUN_RECORD})
        AND (family,entity,revision)>(${family},${workId},${attempt})
      ORDER BY family,entity,revision LIMIT ${PAGE}`,
    );
    // The next step reads this page again, since the decision may be undone.
    if (endPage(tx, partition, page, digest)) return true;
    const last = page.length === PAGE ? page.at(-1) : undefined;
    if (last) {
      walk.after = [last.family, last.entity, last.revision];
      return true;
    }
    // A row may still get the very time that a purge reaches to. Until the
    // clock is past it, the next upkeep looks again.
    const isPast = [...measurementPurges(tx), ...pullPurges(tx)].every(
      ({ throughMs }) => throughMs < walk.startedAtMs,
    );
    if (isPast) walk.after = undefined;
    else walksOf(tx).delete(partition);
    return false;
  };
