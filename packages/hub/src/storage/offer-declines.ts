// A decline and the facts that can lift it are kept beside the offer.
import {
  accountWallsFor,
  type WorkDeclineRequest,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, refuse, storedInteger } from "./connection.ts";
import { lacks } from "./item-facts.ts";
import { latestHostSample } from "./host.ts";
import {
  type HostStage,
  openAttemptStages,
  type HostAttemptStages,
} from "./host-stages.ts";
import { canonicalJson, type CheckedHost, parseStoredJson } from "./records.ts";
import {
  checkedGenerationAndGrant,
  checkReplay,
  grantStale,
  type KeyedRequest,
  type ReplayIdentity,
  saveReplay,
} from "./replay.ts";
import { sourceItemOperations } from "./source-items.ts";
import { decodeOffer, offeredEventRow, offerStands } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

export type DeclineReason = WorkDeclineRequest["payload"]["reason"];
export type DeclineInput = CheckedHost &
  KeyedRequest &
  WorkDeclineRequest["payload"] & {
    readonly authorityGeneration: number;
  };
type Host = Pick<CheckedHost, "hostId" | "boot">;

/** How long a host that may only have been slow keeps an issue away. */
export const PASSING_DECLINE_MS = 5 * 60_000;
const MIN_TOOL_DECLINE_MS = 1_000;

function attempts(db: Queries, hostId: string): number {
  const count = first<{ n: bigint }>(
    db,
    sql`SELECT count(*) AS n FROM attempt
    WHERE p='work' AND host_id=${hostId} AND terminal IS NULL`,
  );
  return storedInteger(count?.n ?? 0n, "held attempts");
}

function offerStage(payload: string): HostStage {
  const body = decodeOffer(payload);
  if (body.followup) return "followup";
  if (body.round)
    return body.round.task === "review.respond" ? "review" : "repair";
  return "pickup";
}

function canStartStage(
  sample: ReturnType<typeof latestHostSample>,
  attemptsNow: HostAttemptStages,
  stage: HostStage,
): boolean {
  const stageSlots = sample?.stageSlots?.[stage];
  if (stageSlots === undefined) return false;
  const total = capacity(sample) - attemptsNow.running;
  const room = stageSlots - attemptsNow.stages[stage].running;
  return Math.min(total, room) > 0;
}

function capacity(sample: ReturnType<typeof latestHostSample>): number {
  return (
    sample?.usableSlots ??
    (sample ? sample.availableSlots + sample.activeAttempts : 0)
  );
}

/** For a pinned issue only the named runner can release the wall. */
function accountWalls(
  db: Queries,
  workId: string,
  sample: ReturnType<typeof latestHostSample>,
) {
  if (!sample) return [];
  const selected = accountWallsFor(sample, workId);
  if (selected !== undefined)
    return selected.filter(({ state }) => state === "exhausted");

  const ref = sourceItemOf(workId);
  const item =
    ref && sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  const pin =
    item?.kind === "issue"
      ? item.labels
          .find((label) => label.startsWith("runner:"))
          ?.slice("runner:".length)
      : undefined;
  return pin === undefined
    ? []
    : (sample.accountWalls?.filter(
        ({ provider, state }) => state === "exhausted" && provider === pin,
      ) ?? []);
}

interface Decline {
  readonly reason: DeclineReason;
  readonly sampleSeq: number;
  readonly slots: number;
  readonly held: number;
  readonly stage?: HostStage;
  readonly stageSlots?: number;
  readonly stageHeld?: number;
  readonly stageRunning?: number;
  readonly runnerSettingsRevision?: number;
  readonly toolRetryAtMs?: number;
  readonly walls: ReturnType<typeof accountWalls>;
}

export function recordDecline(
  tx: Queries,
  input: DeclineInput,
  identity: ReplayIdentity,
  opId: string,
) {
  const { offerId, workId, hostId, boot, nowMs } = input;
  if (!checkedGenerationAndGrant(tx, input)) return grantStale;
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
  if (!offeredEventRow(tx, offerId)) return refuse("not-found");
  const replay = checkReplay(tx, identity, "work");
  if (replay.kind === "conflict") return refuse("key-reused");
  if (replay.kind === "prior")
    return {
      ok: true,
      changed: false,
      value: storedInteger(replay.outcome, "decline time"),
    } as const;

  const previous = first<{ occurred_ms: bigint }>(
    tx,
    sql`SELECT occurred_ms FROM event_record
    WHERE p='work' AND family='offer-decline' AND entity=${offerId} AND revision=1`,
  );
  const active =
    offer.status === "pending" &&
    offer.current === 1n &&
    storedInteger(offer.expires_ms, "offer expiry") > nowMs &&
    offerStands(
      tx,
      workId,
      decodeOffer(offer.payload),
      nowMs,
      true,
      undefined,
      offerId,
    );
  if (active && !markDeclined(tx, input, offer.payload))
    return refuse("stale-evidence");
  const value = previous
    ? storedInteger(previous.occurred_ms, "decline time")
    : nowMs;
  saveReplay(tx, identity, "work", opId, value);
  return { ok: true, changed: true, value } as const;
}

function markDeclined(tx: Queries, input: DeclineInput, payload: string) {
  const { offerId, workId, hostId, nowMs, reason, toolRetryInMs } = input;
  const sample = latestHostSample(tx, input);
  const stage = offerStage(payload);
  const open = openAttemptStages(tx, hostId);
  const stageCounts = open.stages[stage];
  const stageSlots = sample?.stageSlots?.[stage];
  const body: Decline = {
    reason,
    sampleSeq: sample?.hostSampleSeq ?? 0,
    slots: capacity(sample),
    held: open.held,
    ...(stageSlots === undefined
      ? {}
      : {
          stage,
          stageSlots,
          stageHeld: stageCounts.held,
          stageRunning: stageCounts.running,
        }),
    ...(sample?.runnerSettingsRevision === undefined
      ? {}
      : { runnerSettingsRevision: sample.runnerSettingsRevision }),
    walls: reason === "account-wall" ? accountWalls(tx, workId, sample) : [],
    ...(reason === "tool-mismatch" && toolRetryInMs !== undefined
      ? {
          toolRetryAtMs:
            nowMs +
            Math.min(
              PASSING_DECLINE_MS,
              Math.max(MIN_TOOL_DECLINE_MS, toolRetryInMs),
            ),
        }
      : {}),
  };
  if (reason === "account-wall" && !body.walls.length) return false;
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work','offer-decline',${offerId},1,${workId},${nowMs},${canonicalJson(body)})`);
  tx.run(
    sql`UPDATE offer SET status='declined' WHERE p='work' AND offer_id=${offerId}`,
  );
  return true;
}

function declines(db: Queries, workId: string, limit = -1) {
  return db.all<{
    offer_id: string;
    host_id: string;
    boot: string;
    payload: string;
    body: string;
    occurred_ms: bigint;
  }>(
    sql`SELECT o.offer_id,o.host_id,o.boot,o.payload,d.body,d.occurred_ms FROM event_record d
      JOIN offer o ON o.p=d.p AND o.offer_id=d.entity
      WHERE d.p='work' AND d.family='offer-decline' AND d.binding=${workId}
        AND o.evaluation > COALESCE((SELECT max(evaluation) FROM offer
          WHERE p='work' AND work_id=${workId} AND status='claimed'), 0)
      ORDER BY o.evaluation DESC LIMIT ${limit}`,
  );
}

function accountCleared(
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
  nowMs: number,
) {
  return decline.walls.some(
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
  );
}

/** A harness that did not answer its handshake in time arrives as a tool
 * mismatch, so this reason holds only for a while. The first such decline of
 * a host process gives way to a later sample with a free slot; a repeated one
 * waits out the whole bound, so the offer comes back no faster than that. */
function passingLifted(
  sample: ReturnType<typeof latestHostSample>,
  decline: Decline,
  { declinedMs, repeated }: Timing,
  nowMs: number,
) {
  return (
    nowMs - declinedMs >= PASSING_DECLINE_MS ||
    (!repeated &&
      sample !== undefined &&
      sample.hostSampleSeq > decline.sampleSeq &&
      sample.availableSlots > 0)
  );
}

interface Timing {
  readonly declinedMs: number;
  /** The same host process declined this work for the same reason before. */
  readonly repeated: boolean;
}

/** Whether the same host process reloaded its runner settings since the decline. */
function settingsChanged(
  host: Host,
  priorBoot: string,
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
): boolean {
  return (
    host.boot === priorBoot &&
    sample?.runnerSettingsRevision !== undefined &&
    sample.runnerSettingsRevision !== decline.runnerSettingsRevision
  );
}

/** Whether the host process was replaced or reloaded its runner settings. */
function hostChanged(
  host: Host,
  priorBoot: string,
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
): boolean {
  return (
    host.boot !== priorBoot || settingsChanged(host, priorBoot, decline, sample)
  );
}

/** Whether a decline for lack of room for its stage no longer holds: the
 * host can start that stage, and its stage room grew, its process was replaced,
 * its runner settings changed or an attempt of that stage ended. Undefined when
 * either the decline or the host's latest sample has no room by stage. */
function stageRoomReturned(
  db: Queries,
  host: Host,
  priorBoot: string,
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
): boolean | undefined {
  const { stage, stageSlots } = decline;
  if (stage === undefined || stageSlots === undefined) return undefined;
  const reported = sample?.stageSlots?.[stage];
  if (reported === undefined) return undefined;
  const open = openAttemptStages(db, host.hostId);
  if (!canStartStage(sample, open, stage)) return false;
  const now = open.stages[stage];
  return (
    reported > stageSlots ||
    hostChanged(host, priorBoot, decline, sample) ||
    now.running < (decline.stageRunning ?? now.running) ||
    now.held < (decline.stageHeld ?? now.held)
  );
}

/** Whether a decline for lack of room no longer holds, by stage when both the
 * decline and the latest sample count room by stage. */
function capacityLifted(
  db: Queries,
  host: Host,
  priorBoot: string,
  decline: Decline,
  sample: ReturnType<typeof latestHostSample>,
): boolean {
  return (
    stageRoomReturned(db, host, priorBoot, decline, sample) ??
    (capacity(sample) > decline.slots ||
      (hostChanged(host, priorBoot, decline, sample) &&
        (sample?.availableSlots ?? 0) > 0) ||
      attempts(db, host.hostId) < decline.held)
  );
}

function lifted(
  db: Queries,
  host: Host,
  priorBoot: string,
  decline: Decline,
  timing: Timing,
  nowMs: number,
) {
  const sample = latestHostSample(db, host);
  switch (decline.reason) {
    case "no-capacity":
      return capacityLifted(db, host, priorBoot, decline, sample);
    case "draining":
      return (
        sample !== undefined &&
        (host.boot !== priorBoot || sample.hostSampleSeq > decline.sampleSeq) &&
        capacity(sample) > 0 &&
        sample.limitedBy !== "draining" &&
        sample.limitedBy !== "paused"
      );
    case "account-wall":
      return (
        settingsChanged(host, priorBoot, decline, sample) ||
        accountCleared(
          decline,
          // A new incarnation starts its status sequence again.
          host.boot === priorBoot || sample === undefined
            ? sample
            : { ...sample, hostSampleSeq: decline.sampleSeq + 1 },
          nowMs,
        )
      );
    case "tool-mismatch":
      return decline.toolRetryAtMs === undefined
        ? host.boot !== priorBoot ||
            passingLifted(sample, decline, timing, nowMs)
        : nowMs >= decline.toolRetryAtMs ||
            settingsChanged(host, priorBoot, decline, sample);
    case "policy-refused":
      return hostChanged(host, priorBoot, decline, sample);
    default:
      return host.boot !== priorBoot;
  }
}

/** Whether the declined offer still says what its source does. */
const declineCounts = (
  db: Queries,
  workId: string,
  { payload, offer_id }: ReturnType<typeof declines>[number],
  nowMs: number,
) =>
  offerStands(
    db,
    workId,
    decodeOffer(payload),
    nowMs,
    true,
    undefined,
    offer_id,
  );

/** Only the last decline of each host can stand against this work. */
export function declinedHosts(
  db: Queries,
  workId: string,
  hosts: readonly Host[],
  nowMs: number,
) {
  const last = new Map<string, ReturnType<typeof declines>[number]>();
  const repeated = new Set<string>();
  const byId = new Map(hosts.map((host) => [host.hostId, host]));
  for (const row of declines(db, workId)) {
    const latest = last.get(row.host_id);
    if (!latest) last.set(row.host_id, row);
    else if (
      latest.boot === row.boot &&
      (parseStoredJson(row.body) as Decline).reason ===
        (parseStoredJson(latest.body) as Decline).reason
    )
      repeated.add(row.host_id);
  }
  const blocked = new Map<string, DeclineReason>();
  for (const [hostId, row] of last) {
    const host = byId.get(hostId);
    if (!host) continue;
    if (!declineCounts(db, workId, row, nowMs)) continue;
    const decline = parseStoredJson(row.body) as Decline;
    const timing = {
      declinedMs: storedInteger(row.occurred_ms, "decline time"),
      repeated: repeated.has(hostId),
    };
    if (!lifted(db, host, row.boot, decline, timing, nowMs))
      blocked.set(host.hostId, decline.reason);
  }
  return blocked;
}

export function lastDecline(
  db: Queries,
  workId: string,
  nowMs: number,
): DeclineReason | undefined {
  if (lacks(db, workId, "decline")) return undefined;
  const [row] = declines(db, workId, 1);
  return row && declineCounts(db, workId, row, nowMs)
    ? (parseStoredJson(row.body) as Decline).reason
    : undefined;
}
