import { reviewerHold } from "./reviewer-health.ts";
// Scope: offers of ordinary work to one host: the decision that records one
// with its place in the host's feed, and the read that serves those still open.
import type { HostStage } from "./host-stages.ts";
import { closedPullStep, type StartOfWork } from "./closed-pulls.ts";
import {
  linkedPullOpen,
  linkedPullsInTheWay,
  onlyUnread,
  pullName,
} from "./linked-pulls.ts";
import { madeEffect } from "./publication.ts";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import type { WorkOfferedEvent } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { OverlapWait, WaitingItem } from "../core/eligibility/index.ts";
import {
  type ClaimKeyConfig,
  type Decision,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  canonicalJson,
  decidedNow,
  hostPartition,
  type CheckedHost,
  hostGrantMatches,
  parseStoredJson,
  quarantined,
  repoPartition,
} from "./records.ts";
import {
  type DeclineInput,
  declinedHosts,
  recordDecline,
} from "./offer-declines.ts";
import { replayIdentity } from "./replay.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  type HeldSources,
  offeredSources,
  sourceIds,
} from "./source-bindings.ts";
import { hasRetrySlot } from "./retry-slot.ts";
import { retryPublicationObstacle, retrySlotObstacle } from "./retry.ts";
import { settlementOf } from "./pull-settlement.ts";
import { takeoverInTheWay } from "./merged-rest.ts";
import { closedSinceDispatch } from "./source.ts";
import { sourceItemOperations } from "./source-items.ts";
import {
  latestGap,
  latestWatermark,
  offerEvidenceMatches,
  pickupBlocked,
} from "./source-reads.ts";
import { targetHeld, targetKey } from "./exclusive-target.ts";
import {
  blockingControls,
  decodeOffer,
  insertOffer,
  nextAttempt,
  offerBody,
  offeredEventRow,
  offerStands,
  wentPast,
  type WorkOffer,
} from "./work.ts";
import { isolationVerified } from "./publication-record.ts";
import { questionsForOffer } from "./questions.ts";
import { sourceItemOf } from "./work-id.ts";
import {
  checkIssueReady,
  issueRefusal,
  viewerDispatchOperations,
} from "./viewer-dispatch.ts";

/** One `work.offered` event as the feed sends it. */
export type OfferedWork = WorkOfferedEvent["payload"];

/** What the last evaluation left for the next one, kept as
 * `work_order.eligibility`. An open offer or attempt has a row of its own. */
export interface PickupRecord {
  readonly pickupPosition?: number;
  readonly wait?: OverlapWait;
  readonly baseRefusal?: string;
  readonly dispatchBaseRefusal?: string;
  /** The open offer, if the evaluator made it and not a person's command. It
   * stays while the attempt that claimed it runs. */
  readonly offerId?: string;
  /** The issue is up for pickup, and its last offer was refused. */
  readonly offerRefused?: true;
  /** Work could be offered except that no serving host could take it. */
  readonly waitingForHost?: true;
  /** The stage no serving host had room for. */
  readonly waitingStage?: HostStage;
  /** Why the issue is not offered. */
  readonly waiting?: Pick<WaitingItem, "status" | "reasons" | "nextDeadlineMs">;
}

/** What is offered, to whom and for how long. The decision adds the rest. */
export interface OfferTerms
  extends Pick<
      WorkOffer,
      "workId" | "target" | "evidenceRevision" | "offerId" | "inputs"
    >,
    Pick<WorkOffer, "targets">,
    Omit<CheckedHost, "nowMs">,
    Pick<OfferedWork, "repo" | "actionKind" | "allowedProviders"> {
  readonly lifetimeMs: number;
  readonly checkTrackerQueue?: true;
  /** The pickup label that a dispatch from the dashboard adds afterwards. */
  readonly addedLabel?: string;
  /** A person asked for this very offer. It goes past the pull requests that
   * only may close the issue. An offer that the Hub renews waits for them. */
  readonly byPerson?: true;
  /** The repository that gets the branch of the attempt. */
  readonly publishTo: {
    readonly sourceInstanceId: string;
    readonly repositoryId: string;
  };
  /** What the host works on, as the event carries it. */
  readonly offered: OfferedWork["target"];
  /** Set by the evaluator only: the generation it looked at, which must still
   * be the newest one, and what it keeps for its next evaluation. */
  readonly evaluated?: {
    readonly generation: number;
    readonly pickupPosition?: number;
    readonly wait?: OverlapWait;
  };
}

/** Where a host's feed stands: every event up to `after` was served. */
export interface OfferPosition extends Omit<CheckedHost, "nowMs"> {
  readonly after: number;
  readonly limit: number;
  /** Positions passed while their evidence could still become claimable. */
  readonly deferred: readonly number[];
  /** The host takes work on pull requests that were handed over. */
  readonly takesOver: boolean;
  /** The host checks whether a conflict is still real before launching an agent. */
  readonly conflictPrecheck?: boolean;
  /** The host reads the GitHub pickup label in a follow-up target. */
  readonly readsPickupLabel?: boolean;
  /** Set for a host that carries its agents' questions to the Hub. */
  readonly questions?: {
    /** The hosts whose agents cannot answer their own questions. */
    readonly verifiedHosts: readonly string[];
    /** Whose questions the host said that it carries. */
    readonly pickup: boolean;
    readonly followup: boolean;
  };
}

const AUDIENCE = "dispatcher";
// A cursor fits in 4096 characters even with this many full-width positions.
const MAX_DEFERRED = 160;

/** The questions that one reply of the feed may carry. The rest of its offers
 * wait for the next one. */
const MAX_ANSWER_BYTES = 512 * 1024;

type OfferPage = {
  readonly ready: readonly OfferedWork[];
  readonly after: number;
  readonly deferred: readonly number[];
};

export interface PendingOffer {
  readonly work_id: string;
  readonly offer_id?: string;
  readonly host_id: string;
  readonly boot: string;
  readonly grant_rev: bigint;
  readonly payload: string;
}

/** Whether the host could still claim a pending offer that has not expired. */
export function claimable(
  tx: Queries,
  offer: PendingOffer,
  nowMs: number,
): boolean {
  const host = {
    hostId: offer.host_id,
    boot: offer.boot,
    grantRevision: storedInteger(offer.grant_rev, "offer.grant_rev", 1),
    nowMs,
  };
  return (
    hostGrantMatches(tx, "work", host) &&
    offerStands(
      tx,
      offer.work_id,
      decodeOffer(offer.payload),
      nowMs,
      true,
      offer.offer_id,
    )
  );
}

/** Whether to serve a pending offer, revisit it later, or pass it. A withheld
 * follow-up is reconsidered separately, as is a round on a merged pull. */
function standingOf(
  tx: Queries,
  offer: PendingOffer,
  nowMs: number,
): "ready" | "passed" | "waits" {
  const publication = retrySlotObstacle(tx, offer.work_id, nowMs);
  if (publication?.merged) return "passed";
  if (!publication && claimable(tx, offer, nowMs)) return "ready";
  const { followup } = decodeOffer(offer.payload);
  const ref = sourceItemOf(offer.work_id);
  const isMerged = ref && settlementOf(tx, ref)?.outcome === "merged";
  return followup || isMerged ? "passed" : "waits";
}

type ObstacleTerms = Pick<
  OfferTerms,
  "workId" | "target" | "targets" | "evaluated" | "byPerson"
>;

/** Why this work cannot be offered now, whatever its source says. */
function obstacle(
  tx: Queries,
  { workId, target, targets, evaluated, byPerson }: ObstacleTerms,
  nowMs: number,
  keys = targets.map(targetKey),
): Decision {
  if (blockingControls(tx, workId, target, nowMs).length > 0)
    return refuse("work-held");
  const open = first(
    tx,
    sql`SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId} AND terminal IS NULL`,
  );
  const held = keys.some((key) => targetHeld(tx, key));
  if (open || held) return refuse("already-claimed");
  if (takeoverInTheWay(tx, workId, nowMs, evaluated !== undefined))
    return refuse("already-published");
  if (hasRetrySlot(tx, workId)) {
    const publication = retryPublicationObstacle(tx, workId, nowMs);
    if (publication) return refuse(publication.code);
  } else {
    if (
      first(
        tx,
        sql`SELECT 1 FROM attempt
      WHERE p='work' AND work_id=${workId} AND terminal='completed'`,
      )
    )
      return refuse("work-completed");
    if (
      first(
        tx,
        sql`SELECT 1 FROM effect
      WHERE p='work' AND work_id=${workId} AND effect_kind='forge.write'
        AND ${madeEffect} AND json_extract(target_body,'$.action')='pr-open'`,
      )
    )
      return refuse("already-published");
  }
  if (linkedPullOpen(tx, workId, () => byPerson === true))
    return refuse("pull-open");
  if (
    first(
      tx,
      sql`SELECT 1 FROM work_order
    WHERE p='work' AND work_id=${workId} AND remaining=0`,
    )
  )
    return refuse("attempts-exhausted");
  const pending = tx.all<PendingOffer>(
    sql`SELECT offer_id,work_id,host_id,boot,grant_rev,payload FROM offer
      WHERE p='work' AND work_id=${workId} AND status='pending' AND expires_ms>${nowMs}`,
  );
  return pending.some((offer) => claimable(tx, offer, nowMs))
    ? refuse("already-offered")
    : unchanged;
}

/** Whether a person's dispatch of this issue would be accepted, as far as the
 * Hub's own records tell. These are the rules of the dispatch itself, without
 * those about its caller, its machine and what it reads anew. */
export function dispatchAccepted(
  tx: Queries,
  workId: string,
  nowMs: number,
): boolean {
  const ref = workId.startsWith("issue:") ? sourceItemOf(workId) : undefined;
  const item =
    ref && sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  if (!ref || !item || quarantined(tx, nowMs)) return false;
  const [, sourceInstanceId = "", workspaceId = "", itemId = ""] =
    workId.split(":");
  const work = {
    workId,
    byPerson: true,
    target: canonicalJson([ref.partition, ref.item]),
    targets: [
      { kind: "tracker-assignment", sourceInstanceId, workspaceId, itemId },
    ],
  } as const;
  if (!obstacle(tx, work, nowMs).ok) return false;
  const source = { partition: ref.partition, target: ref.item };
  const watermark = latestWatermark(tx, source);
  // An open issue of the forge states no workflow. A tracker's states one, and
  // its Triage reads as a backlog here, which only the tracker can tell apart.
  const { workflow } = item;
  return (
    watermark > 0 &&
    workflow !== "backlogged" &&
    !issueRefusal(
      tx,
      { workId, inputs: [{ ...source, watermark }] },
      item,
      workflow !== null,
    )
  );
}

/** The generation of this offer. The evaluator's answer holds only for the
 * generation it looked at. Every offer starts another one. */
export function nextEvaluation(
  tx: Queries,
  { workId, evaluated }: Pick<OfferTerms, "workId" | "evaluated">,
): number | undefined {
  const work = first<{ evaluation: bigint }>(
    tx,
    sql`SELECT evaluation FROM work_order WHERE p='work' AND work_id=${workId}`,
  );
  const last = work
    ? storedInteger(work.evaluation, "work_order.evaluation", 1)
    : 0;
  return evaluated && evaluated.generation !== last ? undefined : last + 1;
}

/** Give the offer the next position of the work partition, the one sequence
 * every host's feed follows. */
export function announce(
  tx: Queries,
  { hostId }: Pick<OfferTerms, "hostId">,
  {
    offeredAtMs,
    pastUnread,
    ...event
  }: Omit<OfferedWork, "streamSeq"> & {
    readonly offeredAtMs?: number;
    /** The pull requests that the offer goes past: they only may close the
     * issue. */
    readonly pastUnread?: readonly string[];
  },
) {
  if (offeredAtMs !== undefined) {
    const body = canonicalJson({
      version: 1,
      ...(pastUnread?.length ? { pastUnread, offerId: event.offerId } : {}),
    });
    tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work','issue-offer-clock',${event.workId},1,${event.offerId},${offeredAtMs},${body})
      ON CONFLICT(p,family,entity,revision) DO UPDATE SET
        binding=excluded.binding, occurred_ms=excluded.occurred_ms, body=excluded.body`);
  }
  tx.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
    SELECT p,${AUDIENCE},applied_seq+1,0,${event.evaluationGeneration},${hostId},${canonicalJson(event)}
    FROM partition_head WHERE p='work'`);
}

/** What the attempt will hold. An offer ends with its first claim, so the
 * attempt that claims it is the next one of the work. */
const heldTargets = (
  tx: Queries,
  { workId, targets, publishTo }: OfferTerms,
): WorkOffer["targets"] => [
  ...targets,
  {
    kind: "branch",
    ...publishTo,
    ref: `refs/heads/${attemptBranch(workId, nextAttempt(tx, workId))}`,
  },
];

function clearBaseRefusal(tx: Queries, workId: string) {
  // The prefix makes the value text again, which is all a row may hold.
  tx.run(sql`UPDATE work_order SET eligibility='' || json_remove(eligibility,'$.dispatchBaseRefusal','$.baseRefusal')
    WHERE p='work' AND work_id=${workId} AND (json_type(eligibility,'$.dispatchBaseRefusal') IS NOT NULL
      OR json_type(eligibility,'$.baseRefusal') IS NOT NULL)`);
}

function recordOffer(
  tx: Queries,
  terms: OfferTerms,
  targets: WorkOffer["targets"],
  nowMs: number,
  namesSource?: boolean,
): Decision {
  const { workId, offerId, grantRevision, evidenceRevision } = terms;
  const evaluation = nextEvaluation(tx, terms);
  // A dependency can open again after the evaluator looked. A person's command
  // goes ahead all the same.
  if (
    evaluation === undefined ||
    (terms.evaluated && pickupBlocked(tx, terms.inputs))
  )
    return refuse("stale-evidence");
  const expiresAtMs = nowMs + terms.lifetimeMs;
  const stored = insertOffer(
    tx,
    { ...terms, targets, evaluation, expiresAtMs, remaining: 1 },
    offerBody({
      ...terms,
      targets,
      ...(terms.evaluated ? { automatic: true } : {}),
    }),
    namesSource,
  );
  if (!stored.ok) return stored;
  if (terms.evaluated) {
    const { wait } = terms.evaluated;
    const { pickupPosition } = terms.evaluated;
    const record: PickupRecord = {
      ...(wait ? { wait } : {}),
      ...(pickupPosition === undefined ? {} : { pickupPosition }),
      offerId,
    };
    tx.run(sql`UPDATE work_order SET eligibility=${canonicalJson(record)}
      WHERE p='work' AND work_id=${workId}`);
  } else clearBaseRefusal(tx, workId);
  announce(tx, terms, {
    offerId,
    workId,
    repo: terms.repo,
    actionKind: terms.actionKind,
    ...(terms.allowedProviders
      ? { allowedProviders: terms.allowedProviders }
      : {}),
    target: terms.offered,
    evidenceRevision,
    evaluationGeneration: evaluation,
    grantRevision,
    offerExpiresAtMs: expiresAtMs,
    offeredAtMs: nowMs,
    // Nothing else was let past them, and the person was told of them.
    pastUnread: linkedPullsInTheWay(tx, workId).map(pullName),
  });
  return stored;
}

function decide(
  tx: Queries,
  terms: OfferTerms,
  nowMs: number,
  held: HeldSources,
  namesSource?: boolean,
): Decision {
  if (quarantined(tx, nowMs)) return refuse("quarantine-active");
  if (!hostGrantMatches(tx, "work", { ...terms, nowMs }))
    return refuse("grant-unavailable");
  const targets = heldTargets(tx, terms);
  if (held(tx, sourceIds(targets))) return refuse("recovery-paused");
  const { offered, publishTo } = terms;
  if (
    offered.targetKind === "pickup" &&
    reviewerHold(
      tx,
      repoPartition(publishTo.sourceInstanceId, publishTo.repositoryId),
      offered.baseBranch,
    )
  )
    return refuse("reviewer-silent");
  const free = obstacle(tx, { ...terms, targets }, nowMs);
  if (!free.ok) return free;
  if (!terms.inputs.every((input) => offerEvidenceMatches(tx, input, true)))
    return refuse("stale-evidence");
  const issueProblem = terms.checkTrackerQueue
    ? checkIssueReady(tx, terms)
    : undefined;
  return issueProblem ?? recordOffer(tx, terms, targets, nowMs, namesSource);
}

function decodeEvent(delta: string, streamSeq: bigint): OfferedWork {
  const value = parseStoredJson(delta);
  if (typeof value !== "object" || value === null)
    throw new HubStorageError("invalid-database", "invalid stored Hub event");
  // The reply's own check refuses an event of another shape.
  return {
    ...(value as Omit<OfferedWork, "streamSeq">),
    streamSeq: storedInteger(streamSeq, "stream_delta.stream_seq", 1),
  };
}

type Reoffer = Omit<CheckedHost, "nowMs"> & {
  readonly previous: OfferedWork;
  readonly allowedProviders?: OfferedWork["allowedProviders"] | null;
  readonly offerId: string;
  readonly lifetimeMs: number;
};

/** A failed read is tried again after this long, and in its last minute a held
 * offer does not wait for its read. */
const LAST_READ_MS = 60_000;

const explicitOffer = sql`json_type(o.payload,'$.automatic') IS NULL
  AND json_type(o.payload,'$.round') IS NULL AND json_type(o.payload,'$.followup') IS NULL`;

// A decline starts a retry of the explicit dispatch. Its last offer can then
// expire on a dispatcher that never declines. A claim ends this retry.
export const waitingDispatch = sql`o.evaluation=w.evaluation
  AND o.status IN ('declined','pending','invalidated')
  AND ${explicitOffer}
  AND EXISTS (SELECT 1 FROM offer d WHERE d.p=o.p AND d.work_id=o.work_id
    AND d.status='declined' AND d.evaluation > COALESCE((
      SELECT max(evaluation) FROM offer c WHERE c.p=o.p AND c.work_id=o.work_id AND c.status='claimed'
    ), 0))`;

// A question ended the attempt of an explicit dispatch, and nothing holds the
// work for it any more. `reofferDispatch` finds this offer stale, so its caller
// renews the dispatch from a fresh read of the issue.
export const askedDispatch = sql`o.status='claimed' AND w.remaining>=1
  AND ${explicitOffer}
  AND EXISTS (SELECT 1 FROM attempt AS a JOIN attempt_recovery AS r
      ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
    WHERE a.p=o.p AND a.work_id=o.work_id AND a.terminal='asked' AND r.offer_id=o.offer_id
      AND a.attempt_no=(SELECT max(attempt_no) FROM attempt WHERE p=o.p AND work_id=o.work_id))
  AND NOT EXISTS (SELECT 1 FROM control_request AS c WHERE c.p=o.p AND c.target=o.work_id
    AND c.request_id LIKE 'question:%' AND c.disposition IS NULL)`;

function declinedOrder(tx: Queries, offerId: string) {
  return first<{
    payload: string;
    target: string;
    evaluation: bigint;
    status: string;
    expires_ms: bigint;
  }>(
    tx,
    sql`SELECT o.payload,w.target,w.evaluation,o.status,o.expires_ms
      FROM offer o JOIN work_order w USING (p,work_id)
      WHERE o.p='work' AND o.offer_id=${offerId} AND ${waitingDispatch}`,
  );
}

function replaceDeclined(
  tx: Queries,
  input: Reoffer,
  nowMs: number,
  held: HeldSources,
  namesSource?: boolean,
): Decision {
  const { previous, offerId, lifetimeMs } = input;
  const {
    workId,
    evidenceRevision,
    streamSeq: _,
    allowedProviders: prior,
    ...original
  } = previous;
  const allowedProviders =
    input.allowedProviders === undefined ? prior : input.allowedProviders;
  const row = declinedOrder(tx, previous.offerId);
  if (!row) return refuse("stale-evidence");
  if (
    row.status === "pending" &&
    storedInteger(row.expires_ms, "offer expiry") > nowMs
  )
    return refuse("already-offered");
  if (quarantined(tx, nowMs)) return refuse("quarantine-active");
  const host = { ...input, nowMs };
  if (!hostGrantMatches(tx, "work", host)) return refuse("grant-unavailable");
  if (declinedHosts(tx, workId, [host], nowMs).size)
    return refuse("work-unavailable");
  const body = decodeOffer(row.payload);
  if (held(tx, offeredSources([workId], body.targets)))
    return refuse("recovery-paused");
  // A close ended the dispatch. Stale evidence would have it renewed instead.
  if (body.inputs.some((position) => closedSinceDispatch(tx, position)))
    return refuse("work-unavailable");
  if (!offerStands(tx, workId, body, nowMs, true, previous.offerId))
    return refuse("stale-evidence");
  const free = obstacle(
    tx,
    { workId, target: row.target, targets: [] },
    nowMs,
    [...body.targets],
  );
  if (!free.ok) return free;
  const evaluation = storedInteger(row.evaluation, "offer evaluation", 1) + 1;
  const expiresAtMs = nowMs + lifetimeMs;
  const stored = insertOffer(
    tx,
    {
      ...input,
      target: row.target,
      targets: [],
      inputs: body.inputs,
      evaluation,
      workId,
      evidenceRevision,
      expiresAtMs,
      remaining: 1,
    },
    body,
    namesSource,
  );
  if (stored.ok) {
    clearBaseRefusal(tx, workId);
    announce(tx, input, {
      ...original,
      ...(allowedProviders ? { allowedProviders } : {}),
      workId,
      offerId,
      evidenceRevision,
      evaluationGeneration: evaluation,
      grantRevision: input.grantRevision,
      offerExpiresAtMs: expiresAtMs,
      offeredAtMs: nowMs,
    });
  }
  return stored;
}

function offerSources(terms: OfferTerms): string[] {
  const { workId, target, offerId, hostId, boot } = terms;
  [workId, target, offerId, hostId, boot].forEach(identifier);
  safeInteger(terms.evidenceRevision, "work evidence revision", 1);
  safeInteger(terms.lifetimeMs, "offer lifetime", 1);
  return offerBody(terms).inputs.map(({ partition }) => partition);
}

export function offerOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  { sourceInstanceClaimKeys: namesSource }: ClaimKeyConfig = {},
) {
  const viewerDispatch = viewerDispatchOperations(mutate, read, now, {
    held,
    heldTargets,
    offerSources,
    obstacle,
    recordOffer: (tx, terms, targets, nowMs) =>
      recordOffer(tx, terms, targets, nowMs, namesSource),
  });
  return Object.assign(viewerDispatch, {
    declineOffer(input: DeclineInput) {
      const row = readQuery(() =>
        first<{ payload: string }>(
          read,
          sql`
        SELECT payload FROM offer WHERE p='work' AND offer_id=${input.offerId}
          AND work_id=${input.workId} AND host_id=${input.hostId} AND boot=${input.boot}`,
        ),
      );
      const sources = row
        ? decodeOffer(row.payload).inputs.map(({ partition }) => partition)
        : [];
      const { offerId, workId, reason, hostId, nowMs } = input;
      // The retry delay may shrink in transit. The first accepted decline owns its deadline.
      const identity = replayIdentity(
        hostId,
        "OP-HOST-21",
        input,
        { offerId, workId, reason },
        nowMs,
      );
      return mutate(
        "work",
        ["directory", hostPartition(input.hostId), ...sources],
        (tx, opId) => recordDecline(tx, decidedNow(input, now), identity, opId),
        { retryKey: identity.key },
      );
    },

    /** Explicit dispatches have no label or duty loop to make their next offer. */
    declinedDispatches() {
      // Check for candidates once. If any qualify, walk the dispatcher feed
      // once to resolve their announcements in stream order.
      return readQuery(() =>
        read
          .all<{
            delta: string;
            stream_seq: bigint;
            status: string;
            expires_ms: bigint;
            payload: string;
          }>(
            sql`WITH eligible AS MATERIALIZED (
              SELECT o.offer_id,o.host_id,o.evaluation,o.status,o.expires_ms,o.payload
              FROM offer o JOIN work_order w USING (p,work_id)
              WHERE o.p='work' AND (${waitingDispatch} OR ${askedDispatch})
            )
            SELECT s.delta,s.stream_seq,e.status,e.expires_ms,e.payload
            FROM (SELECT 1 FROM eligible LIMIT 1) AS gate
            CROSS JOIN stream_delta s
            CROSS JOIN eligible e ON e.offer_id=json_extract(s.delta,'$.offerId')
              AND e.host_id=s.binding AND e.evaluation=s.revision
            WHERE s.p='work' AND s.audience='dispatcher'
            ORDER BY s.stream_seq`,
          )
          .filter(
            ({ payload }) =>
              !decodeOffer(payload).inputs.some((position) =>
                closedSinceDispatch(read, position),
              ),
          )
          .map(({ delta, stream_seq, status, expires_ms }) => ({
            offer: decodeEvent(delta, stream_seq),
            dueAtMs:
              status === "pending"
                ? storedInteger(expires_ms, "offer expiry")
                : 0,
          })),
      );
    },

    /** The issues whose open explicit offer only waits for a newer read of the
     * issue and of its closing pull requests, and when each is due. */
    heldDispatches() {
      return readQuery(() =>
        read
          .all<{ offer_id: string; work_id: string; expires_ms: bigint }>(
            sql`SELECT o.offer_id,o.work_id,o.expires_ms FROM offer AS o
              WHERE o.p='work' AND o.status='pending' AND o.expires_ms>${now()}
                AND ${explicitOffer}`,
          )
          .flatMap(({ offer_id: offerId, work_id: workId, expires_ms }) => {
            const pulls = linkedPullsInTheWay(read, workId).filter(
              (pull) =>
                !(onlyUnread(pull) && wentPast(read, workId, pull, offerId)),
            );
            const due = pulls.flatMap(({ issueDueAtMs }) => issueDueAtMs ?? []);
            // A read that did not find the issue holds the offer back alone.
            const { partition, item: target = "" } = sourceItemOf(workId) ?? {};
            const gap = partition
              ? latestGap(read, { partition, target })
              : undefined;
            if (gap?.open && pulls.length === 0)
              due.push(gap.observedAtMs + LAST_READ_MS);
            // One that is known to be open keeps the offer back all the same.
            if (due.length === 0 || due.length < pulls.length) return [];
            const expiresAtMs = storedInteger(expires_ms, "offer expiry");
            const dueAtMs = Math.min(...due, expiresAtMs - LAST_READ_MS);
            return [{ offerId, workId, dueAtMs }];
          }),
      );
    },

    reofferDispatch(input: Reoffer) {
      const row = readQuery(() => declinedOrder(read, input.previous.offerId));
      if (!row) return Promise.resolve(refuse("stale-evidence"));
      const sources = decodeOffer(row.payload).inputs.map(
        ({ partition }) => partition,
      );
      return mutate(
        "work",
        ["directory", hostPartition(input.hostId), ...sources],
        (tx) =>
          replaceDeclined(
            tx,
            input,
            decidedNow({ nowMs: 0 }, now).nowMs,
            held,
            namesSource,
          ),
      );
    },

    /** Refuses what `offerWork` would refuse before it looks at the source.
     * Reading an item again ends the offers made on its earlier evidence, so
     * a caller asks this first. */
    offerObstacle: (work: Omit<ObstacleTerms, "evaluated">) =>
      readQuery(() => obstacle(read, work, now())),

    /** The next write that carries a closed pull request of this work over to
     * the work partition, and the time to name with it. */
    closedPullStep(workId: string, start: StartOfWork) {
      return readQuery(() => {
        const position = closedPullStep(read, workId, start);
        return position && { position, atMs: now() };
      });
    },

    /** Record one offer and its place in the host's feed in one decision. */
    offerWork(terms: OfferTerms, signal?: AbortSignal) {
      const sources = offerSources(terms);
      return mutate("work", ["directory", ...sources], (tx) =>
        signal?.aborted
          ? refuse("deadline-passed")
          : decide(
              tx,
              terms,
              safeInteger(now(), "Hub clock"),
              held,
              namesSource,
            ),
      );
    },

    /** Check policy only for a new claim of an offer to this host. */
    pendingOfferedWork({
      offerId,
      workId,
      hostId,
      boot,
      grantRevision,
    }: Omit<CheckedHost, "nowMs"> & Pick<OfferedWork, "offerId" | "workId">):
      | OfferedWork
      | undefined {
      return readQuery(() => {
        const pending = first<{ offer_id: string }>(
          read,
          sql`SELECT offer_id FROM offer WHERE p='work' AND offer_id=${offerId}
            AND work_id=${workId} AND host_id=${hostId} AND boot=${boot}
            AND grant_rev=${grantRevision} AND status='pending' AND expires_ms>${now()}`,
        );
        const event = pending && offeredEventRow(read, offerId);
        return event && decodeEvent(event.delta, event.stream_seq);
      });
    },

    /** The offer behind a launch admission about to be consumed. A matching
     * reservation without a recorded offer cannot establish its policy. */
    reservedLaunchOffer({
      reservationId,
      workId,
      attempt,
      leaseId,
      hostId,
      boot,
    }: {
      readonly reservationId: string;
      readonly workId: string;
      readonly attempt: number;
      readonly leaseId: string;
      readonly hostId: string;
      readonly boot: string;
    }): OfferedWork | null | undefined {
      return readQuery(() => {
        const launch = first<{ offer_id: string | null }>(
          read,
          sql`SELECT r.offer_id FROM effect e JOIN attempt a USING (p,work_id,attempt_no)
            LEFT JOIN attempt_recovery r USING (p,work_id,attempt_no)
            WHERE e.p='work' AND e.reservation=${reservationId}
              AND e.effect_kind='launch' AND e.status='reserved'
              AND a.work_id=${workId} AND a.attempt_no=${attempt} AND a.lease_id=${leaseId}
              AND a.host_id=${hostId} AND a.boot=${boot} AND a.terminal IS NULL
              AND a.expires_ms>${now()}`,
        );
        if (!launch) return undefined;
        if (launch.offer_id === null) return null;
        const event = offeredEventRow(read, launch.offer_id);
        return event ? decodeEvent(event.delta, event.stream_seq) : null;
      });
    },

    /** A claim may need the target again after the offer left the feed. */
    offeredTarget(offerId: string): OfferedWork["target"] | undefined {
      return readQuery(() => {
        const event = offeredEventRow(read, offerId);
        return event && decodeEvent(event.delta, event.stream_seq).target;
      });
    },

    /** Ready offers in feed order, including ones passed on an earlier poll. */
    openOffers(position: OfferPosition): OfferPage {
      return readQuery(() => openPage(read, position, now()));
    },
  });
}

type FeedOffer = PendingOffer & { stream_seq: bigint; delta: string };

function* pendingInFeed(read: Queries, position: OfferPosition, nowMs: number) {
  const { boot, grantRevision, deferred } = position;
  const hostId = identifier(position.hostId);
  const after = safeInteger(position.after, "feed position");
  const eligible = deferred.length
    ? sql`(s.stream_seq>${after} OR s.stream_seq IN (${sql.join(
        deferred.map((seq) => sql`${seq}`),
        sql`,`,
      )}))`
    : sql`s.stream_seq>${after}`;
  let scanned = deferred.length ? 0 : after;
  const size = Math.max(32, position.limit);
  for (;;) {
    const pending = read.all<FeedOffer>(
      sql`SELECT o.offer_id,o.work_id,o.host_id,o.boot,o.grant_rev,o.payload,s.stream_seq,s.delta
        FROM offer AS o JOIN stream_delta AS s ON s.p=o.p AND s.audience=${AUDIENCE}
          AND s.binding=o.host_id AND json_extract(s.delta,'$.offerId')=o.offer_id
        WHERE o.p='work' AND o.host_id=${hostId} AND o.status='pending'
          AND o.expires_ms>${nowMs} AND o.boot=${boot} AND o.grant_rev=${grantRevision}
          AND ${eligible} AND s.stream_seq>${scanned} ORDER BY s.stream_seq LIMIT ${size}`,
    );
    for (const offer of pending) {
      scanned = storedInteger(offer.stream_seq, "stream_delta.stream_seq", 1);
      yield { offer, seq: scanned };
    }
    if (pending.length < size) return;
  }
}

/** An older host refuses a follow-up target with a field it does not know. */
function withoutLabels(event: OfferedWork): OfferedWork {
  if (event.target.targetKind !== "followup") return event;
  const {
    clearStateLabels: _cleanup,
    pickupLabel: _unread,
    ...target
  } = event.target;
  return { ...event, target };
}

function offerForHost(
  read: Queries,
  offer: FeedOffer,
  nowMs: number,
  { takesOver, conflictPrecheck, readsPickupLabel, questions }: OfferPosition,
  verified: boolean,
) {
  const standing = standingOf(read, offer, nowMs);
  if (standing !== "ready") return standing;
  const event = decodeEvent(offer.delta, offer.stream_seq);
  // A newer dispatcher may resume this cursor with takeover support.
  if (!takesOver && "takenOver" in event.target) return "waits";
  if (!conflictPrecheck && decodeOffer(offer.payload).round?.comparedBaseSha)
    return "waits";
  const { targetKind } = event.target;
  if (targetKind !== "pickup" && targetKind !== "followup") return event;
  const known = readsPickupLabel ? event : withoutLabels(event);
  const { mayAsk, answers } = questionsForOffer(read, event.workId);
  // An older host cannot read the answers, and must not work without them.
  if (!questions?.[targetKind]) return answers.length ? "waits" : known;
  return {
    ...known,
    ...(mayAsk && verified ? { mayAsk: true as const } : {}),
    ...(answers.length ? { answers } : {}),
  };
}

const answerSize = ({ answers }: OfferedWork) =>
  answers ? Buffer.byteLength(JSON.stringify(answers)) : 0;

function openPage(
  read: Queries,
  position: OfferPosition,
  nowMs: number,
): OfferPage {
  const { after, limit, questions, deferred } = position;
  const verified =
    questions !== undefined &&
    isolationVerified(read, position.hostId, questions.verifiedHosts);
  let answerBytes = 0;
  let watermark = after;
  const ready: OfferedWork[] = [];
  const waiting: number[] = [];
  let resumeThrough: number | undefined;
  for (const { offer, seq } of pendingInFeed(read, position, nowMs)) {
    watermark = Math.max(watermark, seq);
    const event = offerForHost(read, offer, nowMs, position, verified);
    if (event === "passed") continue;
    if (event === "waits") {
      if (waiting.length < MAX_DEFERRED) waiting.push(seq);
      // Keep excess positions in the next scan. An offer beyond this point
      // can repeat until claimed, but none is dropped to fit the cursor.
      else resumeThrough ??= seq - 1;
      continue;
    }
    ready.push(event);
    answerBytes += answerSize(event);
    if (ready.length === limit || answerBytes > MAX_ANSWER_BYTES) {
      waiting.push(...deferred.filter((pending) => pending > seq));
      break;
    }
  }
  return {
    ready,
    after: resumeThrough ?? watermark,
    deferred: waiting,
  };
}
