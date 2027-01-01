// Scope: until when a merge's follow-up waits for a request limit that a host
// ran into. The host names the time when it gives the attempt back, and no host
// is offered the follow-up before it.
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { canonicalJson, jsonOrNone } from "./records.ts";

/** One record for each attempt that a request limit ended. */
export const FOLLOWUP_WAIT = "followup-wait";
/** The least wait after a host gave its lease back: a follow-up asks several
 * times, and the time that a limit names may be that of one request. */
const LEAST_WAIT_MS = 60_000;
/** The longest wait that a host can ask for. The limits of the trackers start
 * again within an hour, so a later time is a host's mistake. */
const MAX_FOLLOWUP_WAIT_MS = 24 * 60 * 60_000;

const untilOf = (body: SQL) =>
  sql`CAST(json_extract(${body},'$.untilMs') AS INTEGER)`;

/** Keep the wait of an attempt whose lease its host gives back, or that lapsed
 * before the host could say so. Only the lapse can outlast the wait. The first
 * time that a host names for an attempt stands. */
export function recordFollowupWait(
  tx: Queries,
  workId: string,
  attempt: number,
  retryAtMs: number,
  nowMs: number,
  hasLapsed: boolean,
): void {
  const least = hasLapsed ? 0 : nowMs + LEAST_WAIT_MS;
  const untilMs = Math.max(
    least,
    Math.min(retryAtMs, nowMs + MAX_FOLLOWUP_WAIT_MS),
  );
  const body = canonicalJson({ version: 1, untilMs });
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${FOLLOWUP_WAIT},${workId},${attempt},${workId},${nowMs},${body})
    ON CONFLICT DO NOTHING`);
}

/** Until when the follow-up of `workId` waits, or undefined when it does not. */
export function followupWaitUntil(
  db: Queries,
  workId: string,
  nowMs: number,
): number | undefined {
  const until = first<{ at: bigint | null }>(
    db,
    sql`SELECT max(${untilOf(sql`body`)}) AS at FROM event_record
      WHERE p='work' AND family=${FOLLOWUP_WAIT} AND entity=${workId}`,
  )?.at;
  if (until == null) return undefined;
  const atMs = storedInteger(until, "follow-up wait");
  return atMs > nowMs ? atMs : undefined;
}

/** Clock boundaries that end a wait without a write. */
export function followupWaitDeadlinesAfter(nowMs: number) {
  const untilMs = untilOf(jsonOrNone(sql`body`));
  return sql`SELECT entity AS id,${untilMs} AS at FROM event_record
    WHERE p='work' AND family=${FOLLOWUP_WAIT} AND ${untilMs}>${nowMs}`;
}
