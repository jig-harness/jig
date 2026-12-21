// A decline and the facts that can lift it are kept beside the offer.
import type { WorkDeclineRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, refuse, storedInteger } from "./connection.ts";
import { latestHostSample } from "./host.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  parseStoredJson,
} from "./records.ts";
import { sourceItemOperations } from "./source-items.ts";
import { decodeOffer, offeredEventRow, offerStands } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

export type DeclineReason = WorkDeclineRequest["payload"]["reason"];
export type DeclineInput = CheckedHost & WorkDeclineRequest["payload"];
type Host = Pick<CheckedHost, "hostId" | "boot">;

function attempts(db: Queries, hostId: string): number {
  const count = first<{ n: bigint }>(
    db,
    sql`SELECT count(*) AS n FROM attempt
    WHERE p='work' AND host_id=${hostId} AND terminal IS NULL`,
  );
  return storedInteger(count?.n ?? 0n, "held attempts");
}

function capacity(sample: ReturnType<typeof latestHostSample>): number {
  return (
    sample?.usableSlots ??
    (sample ? sample.availableSlots + sample.activeAttempts : 0)
  );
}

/** For a pinned issue only the named runner can release the wall. */
function accountWalls(db: Queries, workId: string, host: Host) {
  const ref = sourceItemOf(workId);
  const item =
    ref && sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  const pin =
    item?.kind === "issue"
      ? item.labels
          .find((label) => label.startsWith("runner:"))
          ?.slice("runner:".length)
      : undefined;
  return (
    latestHostSample(db, host)?.accountWalls?.filter(
      ({ provider, state }) =>
        state === "exhausted" && (pin === undefined || provider === pin),
    ) ?? []
  );
}

interface Decline {
  readonly reason: DeclineReason;
  readonly sampleSeq: number;
  readonly slots: number;
  readonly held: number;
  readonly walls: ReturnType<typeof accountWalls>;
}

export function recordDecline(tx: Queries, input: DeclineInput) {
  const { offerId, workId, hostId, boot, nowMs, reason } = input;
  if (!hostGrantMatches(tx, "work", input)) return refuse("grant-unavailable");
  const offer = first<{
    host_id: string;
    boot: string;
    work_id: string;
    status: string;
    expires_ms: bigint;
    payload: string;
    current: bigint;
  }>(
    tx,
    sql`SELECT o.*, (w.evaluation=o.evaluation) AS current
    FROM offer o JOIN work_order w USING (p,work_id) WHERE o.p='work' AND o.offer_id=${offerId}`,
  );
  if (!offer || offer.work_id !== workId) return refuse("not-found");
  if (offer.host_id !== hostId || offer.boot !== boot)
    return refuse("outside-scope");
  const previous = first<{ occurred_ms: bigint }>(
    tx,
    sql`SELECT occurred_ms FROM event_record
    WHERE p='work' AND family='offer-decline' AND entity=${offerId} AND revision=1`,
  );
  if (previous)
    return {
      ok: true,
      changed: false,
      value: storedInteger(previous.occurred_ms, "decline time"),
    } as const;
  if (
    offer.status !== "pending" ||
    offer.current !== 1n ||
    storedInteger(offer.expires_ms, "offer expiry") <= nowMs ||
    !offerStands(tx, workId, decodeOffer(offer.payload), nowMs)
  )
    return { ok: true, changed: false, value: nowMs } as const;

  if (!offeredEventRow(tx, offerId)) return refuse("not-found");
  const sample = latestHostSample(tx, input);
  const body: Decline = {
    reason,
    sampleSeq: sample?.hostSampleSeq ?? 0,
    slots: capacity(sample),
    held: attempts(tx, hostId),
    walls: reason === "account-wall" ? accountWalls(tx, workId, input) : [],
  };
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work','offer-decline',${offerId},1,${workId},${nowMs},${canonicalJson(body)})`);
  tx.run(
    sql`UPDATE offer SET status='declined' WHERE p='work' AND offer_id=${offerId}`,
  );
  return { ok: true, changed: true, value: nowMs } as const;
}

function declines(db: Queries, workId: string) {
  return db.all<{
    host_id: string;
    boot: string;
    payload: string;
    body: string;
  }>(
    sql`SELECT o.host_id,o.boot,o.payload,d.body FROM event_record d
      JOIN offer o ON o.p=d.p AND o.offer_id=d.entity
      WHERE d.p='work' AND d.family='offer-decline' AND d.binding=${workId}
      ORDER BY o.evaluation DESC`,
  );
}

function accountCleared(
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
  nowMs: number,
) {
  return (
    decline.walls.length > 0 &&
    decline.walls.every(
      ({ provider, resetsAtMs }) =>
        (resetsAtMs !== null &&
          resetsAtMs <= nowMs &&
          !sample?.accountWalls?.some(
            (wall) =>
              wall.provider === provider &&
              wall.state === "exhausted" &&
              (wall.resetsAtMs === null || wall.resetsAtMs > nowMs),
          )) ||
        (sample !== undefined &&
          sample.hostSampleSeq > decline.sampleSeq &&
          sample.accountWalls !== undefined &&
          !sample.accountWalls.some(
            (wall) => wall.provider === provider && wall.state === "exhausted",
          )),
    )
  );
}

function lifted(
  db: Queries,
  host: Host,
  priorBoot: string,
  decline: Decline,
  nowMs: number,
) {
  const sample = latestHostSample(db, host);
  switch (decline.reason) {
    case "no-capacity":
      return (
        capacity(sample) > decline.slots ||
        attempts(db, host.hostId) < decline.held
      );
    case "draining":
      return (
        sample !== undefined &&
        (host.boot !== priorBoot || sample.hostSampleSeq > decline.sampleSeq) &&
        capacity(sample) > 0 &&
        sample.limitedBy !== "draining" &&
        sample.limitedBy !== "paused"
      );
    case "account-wall":
      return accountCleared(
        decline,
        // A new incarnation starts its status sequence again.
        host.boot === priorBoot || sample === undefined
          ? sample
          : { ...sample, hostSampleSeq: decline.sampleSeq + 1 },
        nowMs,
      );
    default:
      return host.boot !== priorBoot;
  }
}

/** Only the last decline of each host can stand against this work. */
export function declinedHosts(
  db: Queries,
  workId: string,
  hosts: readonly Host[],
  nowMs: number,
) {
  const seen = new Set<string>();
  const blocked = new Map<string, DeclineReason>();
  const byId = new Map(hosts.map((host) => [host.hostId, host]));
  for (const row of declines(db, workId)) {
    const host = byId.get(row.host_id);
    if (!host || seen.has(host.hostId)) continue;
    seen.add(host.hostId);
    if (!offerStands(db, workId, decodeOffer(row.payload), nowMs)) continue;
    const decline = parseStoredJson(row.body) as Decline;
    if (!lifted(db, host, row.boot, decline, nowMs))
      blocked.set(host.hostId, decline.reason);
  }
  return blocked;
}

export function lastDecline(
  db: Queries,
  workId: string,
  nowMs: number,
): DeclineReason | undefined {
  const row = first<{ payload: string; body: string }>(
    db,
    sql`
    SELECT o.payload,d.body FROM event_record d
      JOIN offer o ON o.p=d.p AND o.offer_id=d.entity
      WHERE d.p='work' AND d.family='offer-decline' AND d.binding=${workId}
        AND o.evaluation > COALESCE((SELECT max(evaluation) FROM offer
          WHERE p='work' AND work_id=${workId} AND status='claimed'), 0)
      ORDER BY o.evaluation DESC LIMIT 1`,
  );
  return row && offerStands(db, workId, decodeOffer(row.payload), nowMs)
    ? (parseStoredJson(row.body) as Decline).reason
    : undefined;
}
