// Scope: since when work waits for a host with room. The Hub makes an offer only
// once a host has room, so no offer tells of the time before it. The loops that
// make offers say after each look which work found none.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  type Queries,
  readQuery,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { goesOn, keepEndedWait, type OpenWait } from "./ended-waits.ts";
import { fields } from "./measurement/model.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { PLACE_WAIT } from "./source-events.ts";

/** The loop that looks for hosts for some work. */
export type PlacePass = "pickups" | "rounds" | "followups";

/** How often a wait that goes on is noted, and how long one note speaks. Each
 * loop looks at least once a minute while something waits. */
const NOTE_MS = 300_000;
const SPEAKS_MS = 420_000;

interface PlaceRow {
  readonly entity: string;
  readonly binding: string;
  readonly occurred_ms: bigint;
  readonly body: string;
}

/** What stands of a work's wait. */
interface Standing extends OpenWait {
  readonly seenMs: number;
  /** The work found only paused hosts since its last offer. A person ends a
   * pause, so nothing is recorded until the next offer. */
  readonly paused?: true;
}

const openRows = (db: Queries) =>
  db.all<PlaceRow>(
    sql`SELECT entity,binding,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${PLACE_WAIT} ORDER BY entity`,
  );

const noteAgainAt = ({ seenMs }: Standing) => seenMs + NOTE_MS;

/** Undefined when nobody can say when the wait was last seen. The mark of a
 * pause speaks longer, because its look is rounded down by up to one note. */
function waitOf(row: PlaceRow): Standing | undefined {
  const { seenMs, paused } = fields(parseStoredJson(row.body)) ?? {};
  return Number.isSafeInteger(seenMs)
    ? {
        sinceMs: Number(row.occurred_ms),
        untilMs:
          Number(seenMs) + SPEAKS_MS + (paused === undefined ? 0 : NOTE_MS),
        seenMs: Number(seenMs),
        ...(paused === undefined ? {} : { paused: true }),
      }
    : undefined;
}

interface Note {
  /** Undefined for work that found only paused hosts. */
  readonly sinceMs: number | undefined;
}

/** The mark of a pause has no start, and its look is rounded down, so the row
 * doesn't tell when a person paused a host. */
function note(
  tx: Queries,
  pass: PlacePass,
  workId: string,
  { sinceMs }: Note,
  nowMs: number,
) {
  const isPaused = sinceMs === undefined;
  const seenMs = isPaused ? nowMs - (nowMs % NOTE_MS) : nowMs;
  const body = { seenMs, version: 1, ...(isPaused ? { paused: true } : {}) };
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${PLACE_WAIT},${workId},1,${pass},${sinceMs ?? seenMs},${canonicalJson(body)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
      occurred_ms=excluded.occurred_ms,body=excluded.body`);
}

/** Without a time, the wait ends where it was last noted. */
function endRow(tx: Queries, row: PlaceRow, atMs?: number) {
  const { entity } = row;
  const wait = waitOf(row);
  if (wait && !wait.paused)
    keepEndedWait(tx, { partition: "work", entity }, "place", wait, atMs);
  tx.run(sql`DELETE FROM event_record WHERE p='work' AND family=${PLACE_WAIT}
    AND entity=${entity} AND revision=1`);
}

/** A host had room for this work. Only its offer ends a wait at a known time. */
export function endPlaceWait(tx: Queries, workId: string, nowMs: number) {
  for (const row of tx.all<PlaceRow>(
    sql`SELECT entity,binding,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${PLACE_WAIT} AND entity=${workId}`,
  ))
    endRow(tx, row, nowMs);
}

/** What one look of a loop found. Work that it doesn't name may have been
 * offered, closed or not been readable, so that says nothing of its wait. */
export interface PlaceLook {
  /** The work that no host had room for. */
  readonly waiting: readonly string[];
  /** The work that only paused hosts could take. */
  readonly paused: readonly string[];
}

/** A look while its loop goes through the work. */
export type PlaceNotes = { [List in keyof PlaceLook]: string[] };
export const placeNotes = (): PlaceNotes => ({ waiting: [], paused: [] });

interface PlaceSteps {
  /** The waits that end where they were last noted. */
  readonly over: readonly PlaceRow[];
  readonly noted: ReadonlyMap<string, Note>;
}

/** What a look changes: the waits that a pause ended or that no loop has seen
 * for long, and those that begin or whose last note is old. */
function stepsOf(
  db: Queries,
  { waiting, paused }: PlaceLook,
  nowMs: number,
): PlaceSteps {
  const over: PlaceRow[] = [];
  const noted = new Map<string, Note>([
    ...paused.map((workId) => [workId, { sinceMs: undefined }] as const),
    ...waiting.map((workId) => [workId, { sinceMs: nowMs }] as const),
  ]);
  for (const row of openRows(db)) {
    const wait = waitOf(row);
    const found = noted.get(row.entity);
    if (!goesOn(wait, nowMs)) over.push(row);
    else if (!found) continue;
    else if (!wait.paused && found.sinceMs === undefined) over.push(row);
    else if (nowMs >= noteAgainAt(wait))
      noted.set(row.entity, {
        sinceMs: wait.paused ? undefined : wait.sinceMs,
      });
    else noted.delete(row.entity);
  }
  return { over, noted };
}

/** Begin, go on with and end the waits that a look of one loop tells of. */
export function settlePlaceWaits(
  tx: Queries,
  pass: PlacePass,
  look: PlaceLook,
  nowMs: number,
): boolean {
  const { over, noted } = stepsOf(tx, look, nowMs);
  for (const row of over) endRow(tx, row);
  for (const [workId, found] of noted) note(tx, pass, workId, found, nowMs);
  return over.length + noted.size > 0;
}

/** End the waits that no loop has seen for long, also when none runs. */
export function sweepPlaceWaits(
  tx: Queries,
  partition: string,
  nowMs: number,
): void {
  if (partition === "work")
    settlePlaceWaits(tx, "pickups", placeNotes(), nowMs);
}

/** Keeps what one look of a loop over pull requests found. */
export const placeWaitKeeper =
  (mutate: RecoveryMutation, read: Queries, now: () => number) =>
  (pass: Exclude<PlacePass, "pickups">, look: PlaceLook): Promise<Decision> => {
    const clock = () => safeInteger(now(), "Hub clock");
    // A look that changes nothing doesn't wait for the writer.
    const { over, noted } = readQuery(() => stepsOf(read, look, clock()));
    if (!over.length && !noted.size) return Promise.resolve(unchanged);
    return mutate("work", [], (tx) =>
      settlePlaceWaits(tx, pass, look, clock()) ? changed : unchanged,
    );
  };
