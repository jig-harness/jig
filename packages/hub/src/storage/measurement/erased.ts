// Scope: which measurements a purge has ended. A purge names one repository and
// a time, and stands in the independent log, so a restored copy knows it too.
import { once } from "../item-facts.ts";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { type Boundary, ofRepository } from "./boundary.ts";
import { digestOf } from "./model.ts";

interface EventIdentity {
  readonly partition: string;
  readonly source: string;
  readonly eventId: string;
}

/** An erased event cannot come back under the issue's next repository. */
export function rememberErasedTrackerEvent(
  tx: Queries,
  { partition, source, eventId }: EventIdentity,
) {
  if (source !== "tracker-history") return;
  tx.run(sql`INSERT INTO erased_tracker_event(p,event_digest)
    VALUES (${partition},${digestOf(eventId)}) ON CONFLICT DO NOTHING`);
}

export const wasErasedTrackerEvent = (
  tx: Queries,
  { partition, source, eventId }: EventIdentity,
): boolean =>
  source === "tracker-history" &&
  first(
    tx,
    sql`SELECT 1 FROM erased_tracker_event
    WHERE p=${partition} AND event_digest=${digestOf(eventId)}`,
  ) !== undefined;

const PURGED_OBJECT = "measurement:";

/** Names in code-unit order, so a marker's text never depends on the locale. */
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** One marker covers every stable and display name of a repository together. */
export const purgeObject = (names: readonly string[]) =>
  `${PURGED_OBJECT}${canonicalJson([...new Set(names)].sort(byName))}`;

export function purgeNames(objectId: string): readonly string[] {
  const encoded = objectId.slice(PURGED_OBJECT.length);
  if (!encoded.startsWith("[")) return [encoded];
  const names = parseStoredJson(encoded);
  return Array.isArray(names) && names.every((name) => typeof name === "string")
    ? names
    : [];
}

const PURGED_PULL = "measurement-pull:";

/** The marker of one pull request, by its work ID. The release before this one
 * reads no such marker, and leaves the rows for the next start. */
export const purgedPullObject = (pullId: string) => `${PURGED_PULL}${pullId}`;

/** The purges of single pull requests. They end what the Hub keeps of runs,
 * claims, waits and answers, and no evidence and no total. */
export const pullPurges = (tx: Queries) =>
  once(tx, ["pull-purges"], () =>
    tx
      .all<{ object_id: string; through_rev: bigint }>(
        sql`SELECT object_id,through_rev FROM applied_purge
          WHERE substr(object_id,1,${PURGED_PULL.length})=${PURGED_PULL} ORDER BY object_id`,
      )
      .map(({ object_id, through_rev }) => ({
        pullId: object_id.slice(PURGED_PULL.length),
        throughMs: Number(through_rev),
      })),
  );

/** The purges known now, by the names they cover, read once for many facts. */
export const measurementPurges = (tx: Queries) =>
  once(tx, ["measurement-purges"], () =>
    tx
      .all<{ object_id: string; through_rev: bigint }>(
        sql`SELECT object_id,through_rev FROM applied_purge
          WHERE ${MEASUREMENT_PURGE} ORDER BY object_id`,
      )
      .map(({ object_id, through_rev }) => ({
        names: purgeNames(object_id),
        throughMs: Number(through_rev),
      })),
  );

export function purgeReader(tx: Queries) {
  const purges = measurementPurges(tx);
  /** The purge that covers a fact, or the start of a period, at this time: the
   * last time whose measurements it ended. Undefined when none does. */
  return (boundary: Boundary, atMs: number): number | undefined => {
    const through = Math.max(
      0,
      ...purges
        .filter(({ names }) => names.some((name) => boundary.includes(name)))
        .map(({ throughMs }) => throughMs),
    );
    return through > 0 && atMs <= through ? through : undefined;
  };
}

export const purgeOf = (tx: Queries, boundary: Boundary, atMs: number) =>
  purgeReader(tx)(boundary, atMs);

export const isPurged = (tx: Queries, boundary: Boundary, atMs: number) =>
  purgeOf(tx, boundary, atMs) !== undefined;

/** The other repositories of a boundary, when a purge ended what it had then. */
export function namesLeft(
  tx: Queries,
  boundary: Boundary,
  atMs: number,
): Boundary {
  const gone = new Set(
    measurementPurges(tx)
      .filter(({ throughMs }) => atMs <= throughMs)
      .flatMap(({ names }) => names),
  );
  return boundary.filter(
    (name) => ![name, ...ofRepository(name)].some((one) => gone.has(one)),
  );
}

/** Selects the purges of measurements among the rows of `applied_purge`. */
export const MEASUREMENT_PURGE = sql`substr(object_id,1,${PURGED_OBJECT.length})=${PURGED_OBJECT}`;

/** Whether any repository's measurements were purged after this time. */
export const purgedSince = (tx: Queries, sinceMs: number) =>
  tx.all(
    sql`SELECT 1 FROM applied_purge WHERE ${MEASUREMENT_PURGE} AND through_rev>${sinceMs} LIMIT 1`,
  ).length > 0;

/** A feed position holds the erasures that were already visible at that point. */
export function measurementPurgeStamp(
  tx: Queries,
  repositoryIds: readonly string[],
): string | undefined {
  if (!repositoryIds.length) return undefined;
  const visible = new Set(repositoryIds);
  const purges = tx
    .all<{ object_id: string; through_ms: string }>(
      sql`SELECT object_id,CAST(through_rev AS TEXT) AS through_ms FROM applied_purge
      WHERE ${MEASUREMENT_PURGE} ORDER BY object_id`,
    )
    .filter(({ object_id }) =>
      purgeNames(object_id).some((name) => visible.has(name)),
    );
  return purges.length ? digestOf(purges) : undefined;
}
