import { issueSourceKind } from "@jig/protocol/source-kind";
import { reviewerHold } from "./reviewer-health.ts";
import { endHeldWishes } from "./merge-wish-rows.ts";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  compareBytes,
  type ConfiguredRepository,
  contention,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  orderedPartitions,
  readHead,
  type Mutate,
  type Queries,
  refuse,
  safeInteger,
  storageFailure,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  parseStoredJson,
  canonicalJson,
  type CheckedHost,
  decidedNow,
  hostGrantMatches,
  isSourcePartition,
  quarantined,
  repoPartition,
} from "./records.ts";
import { readEnrollment } from "./enrollment-records.ts";
import { blockingControls } from "./controls-in-force.ts";
import type { DriveRound } from "../drives/round.ts";
import { roundHeld, roundRuns, roundStands } from "./drive-rounds.ts";
import { type Followup, followupStands, issueControls } from "./followup.ts";
import { linkedPullOpen } from "./linked-pulls.ts";
import { coveredByTakeover } from "./pull-takeover.ts";
import { pullRepositoryId, repoHoldLabels } from "./repo-hold-labels.ts";
import { retrySlotObstacle } from "./retry.ts";
import {
  checkOwnerLease,
  checkDutyLease,
  isOwnerDuty,
  type OwnerDuty,
  type OwnerLease,
  type OwnerProof,
  ownerLeaseRefusal,
  readOwnerDuty,
  takeOwnerLease,
} from "./owner-leases.ts";
import { type HeldSources, offeredSources } from "./source-bindings.ts";
import {
  offerEvidenceMatches,
  pickupBlocked,
  readPending,
} from "./source-reads.ts";
import {
  type ClaimedTrackerFields,
  type SourcePosition,
  sourceEvidenceMatches,
  startedEvidenceMatches,
} from "./source.ts";
import { madeEffect } from "./publication.ts";
import { sourceItemOf } from "./work-id.ts";
import {
  configuredRepositoryId,
  offerRepositoryMatches,
  workRepositoryId,
} from "./offer-scope.ts";

export { blockingControls, controlInForce } from "./controls-in-force.ts";

export type ExclusiveTarget =
  | {
      readonly kind: "branch";
      readonly sourceInstanceId: string;
      readonly repositoryId: string;
      readonly ref: string;
    }
  | {
      readonly kind: "tracker-assignment";
      readonly sourceInstanceId: string;
      readonly workspaceId: string;
      readonly itemId: string;
    };

export interface WorkOffer {
  readonly workId: string;
  readonly target: string;
  readonly evidenceRevision: number;
  readonly evaluation: number;
  readonly remaining: number;
  readonly offerId: string;
  readonly hostId: string;
  readonly boot: string;
  readonly grantRevision: number;
  readonly expiresAtMs: number;
  readonly targets: readonly ExclusiveTarget[];
  readonly inputs: readonly SourcePosition[];
  readonly ownerDuty?: OwnerDuty;
}

export interface WorkClaim extends CheckedHost, OwnerProof {
  readonly offerId: string;
  readonly leaseId: string;
  readonly expiresAtMs: number;
}

export interface WorkControl {
  readonly requestId: string;
  readonly target: string;
  readonly action: "hold" | "stop";
  readonly actor: string;
  readonly revision: number;
}

interface StoredOffer {
  host_id: string;
  boot: string;
  work_id: string;
  grant_rev: bigint;
  evaluation: bigint;
  status: string;
  expires_ms: bigint;
  payload: string;
}

export interface ClaimEvidence {
  readonly workId: string;
  readonly expectedEvidenceRevision: number;
  readonly evaluationGeneration: number;
}

const TRACKER_PARTITION = "tracker:";

interface TargetKey {
  readonly kind: ExclusiveTarget["kind"];
  readonly id: string;
}

export function targetKey(target: ExclusiveTarget): TargetKey {
  switch (target.kind) {
    case "branch":
      if (!target.ref.startsWith("refs/heads/") || target.ref === "refs/heads/")
        throw new HubStorageError(
          "invalid-input",
          "expected a full source branch ref",
        );
      return {
        kind: target.kind,
        id: canonicalJson([
          identifier(target.sourceInstanceId),
          identifier(target.repositoryId),
          identifier(target.ref),
        ]),
      };
    case "tracker-assignment":
      return {
        kind: target.kind,
        id: canonicalJson([
          identifier(target.sourceInstanceId),
          identifier(target.workspaceId),
          identifier(target.itemId),
        ]),
      };
  }
}

/** A lease or offer stored before the source instance joined the key of a
 * tracker assignment names the workspace and the item only. Such a lease holds
 * the item until its attempt ends, whichever source asks. */
function earlierKey({ kind, id }: TargetKey): string | undefined {
  const parts = parseStoredJson(id);
  return kind === "tracker-assignment" &&
    Array.isArray(parts) &&
    parts.length === 3
    ? canonicalJson(parts.slice(1))
    : undefined;
}

function heldByEarlierKey(tx: Queries, target: TargetKey): boolean {
  const earlier = earlierKey(target);
  return (
    earlier !== undefined &&
    !!first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${target.kind} AND resource_id=${earlier}`,
    )
  );
}

/** Whether an attempt holds this target, under either form of its key. */
export function targetHeld(tx: Queries, target: TargetKey): boolean {
  const { kind, id } = target;
  return (
    !!first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`,
    ) || heldByEarlierKey(tx, target)
  );
}

/** The stored body of an offer: its exclusive targets and source evidence. */
export function offerBody(
  input: Pick<WorkOffer, "targets" | "inputs" | "ownerDuty"> & {
    readonly automatic?: true;
    /** The pickup label that a dispatch from the dashboard adds afterwards. */
    readonly addedLabel?: string;
    /** The merge that a follow-up is bound to. */
    readonly followup?: Followup;
    /** What a repair of a pull request is bound to. */
    readonly round?: DriveRound;
  },
) {
  if (!input.targets.length || !input.inputs.length)
    throw new HubStorageError(
      "invalid-input",
      "a work offer requires exclusive targets and source evidence",
    );
  if (
    input.ownerDuty !== undefined &&
    (!isOwnerDuty(input.ownerDuty) ||
      input.automatic ||
      input.addedLabel !== undefined ||
      input.followup !== undefined ||
      input.round !== undefined)
  )
    throw new HubStorageError("invalid-input", "invalid owner duty");
  const targets = input.targets
    .map(targetKey)
    .sort((a, b) => compareBytes(a.kind, b.kind) || compareBytes(a.id, b.id));
  const order = orderedPartitions(
    input.inputs.map((position) => position.partition),
  );
  const inputs = input.inputs
    .map(({ partition, target, watermark }) => {
      if (!isSourcePartition(partition))
        throw new HubStorageError(
          "invalid-input",
          "expected a Hub source partition",
        );
      return {
        partition,
        target: identifier(target),
        watermark: safeInteger(watermark, "source watermark", 1),
      };
    })
    .sort(
      (a, b) =>
        order.indexOf(a.partition) - order.indexOf(b.partition) ||
        compareBytes(a.target, b.target),
    );
  if (
    new Set(targets.map(({ kind, id }) => canonicalJson([kind, id]))).size !==
      targets.length ||
    new Set(
      inputs.map(({ partition, target }) => canonicalJson([partition, target])),
    ).size !== inputs.length
  )
    throw new HubStorageError(
      "invalid-input",
      "a work offer cannot repeat a target or source input",
    );
  return {
    version: 1,
    targets,
    inputs,
    ...(input.automatic ? { automatic: true } : {}),
    ...(input.addedLabel ? { addedLabel: input.addedLabel } : {}),
    ...(input.followup ? { followup: input.followup } : {}),
    ...(input.round ? { round: input.round } : {}),
    ...(input.ownerDuty ? { ownerDuty: input.ownerDuty } : {}),
  } as const;
}

function storedTargetId(kind: string, id: unknown): id is string {
  if (typeof id !== "string" || !id) return false;
  const parts = parseStoredJson(id);
  if (!Array.isArray(parts) || !parts.every(isIdentifier)) return false;
  if (kind === "branch") {
    if (parts.length !== 3) return false;
    const ref = parts[2];
    if (!ref?.startsWith("refs/heads/") || ref === "refs/heads/") return false;
  } else if (parts.length !== 3 && parts.length !== 2) return false;
  return canonicalJson(parts) === id;
}

/** Give a target stored under the earlier key its source instance, which the
 * offer names beside it: in the issue it follows up, or in the item it read. */
function withSourceInstance(
  { kind, id }: TargetKey,
  inputs: readonly { readonly partition: string; readonly target: string }[],
  issue: string | undefined,
): TargetKey {
  const parts = parseStoredJson(id) as string[];
  if (kind !== "tracker-assignment" || parts.length !== 2) return { kind, id };
  const partition = issue
    ? sourceItemOf(issue)?.partition
    : inputs.find(
        (input) =>
          input.target === id && input.partition.startsWith(TRACKER_PARTITION),
      )?.partition;
  return partition === undefined
    ? { kind, id }
    : {
        kind,
        id: canonicalJson([
          partition.slice(TRACKER_PARTITION.length),
          ...parts,
        ]),
      };
}

function validOfferFields(body: object): boolean {
  const kind = [
    "round",
    "followup",
    "automatic",
    "addedLabel",
    "ownerDuty",
  ].some((field) => field in body)
    ? 4
    : 3;
  return (
    Object.keys(body).length === kind &&
    (!("ownerDuty" in body) || isOwnerDuty(body.ownerDuty)) &&
    (!("automatic" in body) || body.automatic === true) &&
    (!("addedLabel" in body) || isIdentifier(body.addedLabel)) &&
    (!("round" in body) ||
      (typeof body.round === "object" && body.round !== null)) &&
    (!("followup" in body) ||
      (typeof body.followup === "object" && body.followup !== null))
  );
}

const offerOptions = (
  body: object,
): {
  readonly automatic?: true;
  readonly addedLabel?: string;
  readonly round?: DriveRound;
  readonly followup?: Followup;
  readonly ownerDuty?: OwnerDuty;
} => ({
  ...("automatic" in body ? { automatic: true } : {}),
  ...("addedLabel" in body ? { addedLabel: body.addedLabel as string } : {}),
  ...("round" in body ? { round: body.round as DriveRound } : {}),
  ...("followup" in body ? { followup: body.followup as Followup } : {}),
  ...("ownerDuty" in body ? { ownerDuty: body.ownerDuty as OwnerDuty } : {}),
});

export function decodeOffer(body: string): ReturnType<typeof offerBody> {
  const value = parseStoredJson(body);
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    !("targets" in value) ||
    !("inputs" in value) ||
    value.version !== 1 ||
    !validOfferFields(value) ||
    !Array.isArray(value.targets) ||
    !value.targets.length ||
    !value.targets.every(
      (item: unknown) =>
        typeof item === "object" &&
        item !== null &&
        "kind" in item &&
        "id" in item &&
        Object.keys(item).length === 2 &&
        (item.kind === "branch" || item.kind === "tracker-assignment") &&
        storedTargetId(item.kind, item.id),
    ) ||
    !Array.isArray(value.inputs) ||
    !value.inputs.length ||
    !value.inputs.every(
      (item: unknown) =>
        typeof item === "object" &&
        item !== null &&
        "partition" in item &&
        "target" in item &&
        "watermark" in item &&
        Object.keys(item).length === 3 &&
        typeof item.partition === "string" &&
        typeof item.target === "string" &&
        typeof item.watermark === "number" &&
        Number.isSafeInteger(item.watermark) &&
        item.watermark > 0,
    )
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub work offer",
    );
  const targets = value.targets as {
    kind: "branch" | "tracker-assignment";
    id: string;
  }[];
  if (
    new Set(targets.map(({ kind, id }) => canonicalJson([kind, id]))).size !==
    targets.length
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub work offer",
    );
  const inputs = value.inputs as {
    partition: string;
    target: string;
    watermark: number;
  }[];
  for (const { partition, target } of inputs) {
    if (!isSourcePartition(partition) || !isIdentifier(target))
      throw new HubStorageError(
        "invalid-database",
        "invalid stored Hub work offer",
      );
  }
  if (
    new Set(
      inputs.map(({ partition, target }) => canonicalJson([partition, target])),
    ).size !== inputs.length
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub work offer",
    );
  const options = offerOptions(value);
  return {
    version: 1,
    targets: targets.map((target) =>
      withSourceInstance(target, inputs, options.followup?.issue),
    ),
    inputs,
    ...options,
  };
}

function getOffer(tx: Queries, offerId: string) {
  return first<StoredOffer>(
    tx,
    sql`SELECT host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload
    FROM offer WHERE p='work' AND offer_id=${identifier(offerId)}`,
  );
}

/** Replays read the original offer even though it has left the feed. */
export function ownerDutyOfOffer(tx: Queries, offerId: string) {
  const row = first<{ duty: string | null }>(
    tx,
    sql`SELECT payload -> '$.ownerDuty' AS duty FROM offer WHERE p='work' AND offer_id=${offerId}`,
  );
  return readOwnerDuty(row?.duty);
}

export function ownerDutyOfAttempt(
  tx: Queries,
  workId: string,
  attempt: number,
) {
  const row = first<{ duty: string | null }>(
    tx,
    sql`SELECT o.payload -> '$.ownerDuty' AS duty FROM attempt_recovery AS r
      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  return readOwnerDuty(row?.duty);
}

function workBlocked(
  tx: Queries,
  workId: string,
  target: string,
  nowMs?: number,
): boolean {
  return blockingControls(tx, workId, target, nowMs).length > 0;
}

function matchingOffer(tx: Queries, input: WorkClaim, expectedPayload: string) {
  const offer = getOffer(tx, input.offerId);
  if (
    offer?.status !== "pending" ||
    offer.payload !== expectedPayload ||
    offer.host_id !== input.hostId ||
    offer.boot !== input.boot ||
    storedInteger(offer.grant_rev, "offer.grant_rev", 1) !==
      input.grantRevision ||
    storedInteger(offer.expires_ms, "offer.expires_ms") <= input.nowMs
  )
    return undefined;
  return offer;
}

function eligibleWork(
  tx: Queries,
  offer: StoredOffer,
  clock?: number,
): boolean {
  const work = first<{ target: string; evaluation: bigint; remaining: bigint }>(
    tx,
    sql`SELECT target,evaluation,remaining
    FROM work_order WHERE p='work' AND work_id=${offer.work_id}`,
  );
  return (
    work !== undefined &&
    work.evaluation === offer.evaluation &&
    storedInteger(work.remaining, "work_order.remaining") >= 1 &&
    !workBlocked(tx, offer.work_id, work.target, clock)
  );
}

/** The number the next claim of this work gives its attempt. */
export function nextAttempt(tx: Queries, workId: string): number {
  const previous = first<{ attempt_no: bigint }>(
    tx,
    sql`SELECT attempt_no FROM attempt WHERE p='work'
    AND work_id=${workId} ORDER BY attempt_no DESC LIMIT 1`,
  );
  return storedInteger(
    (previous ? storedInteger(previous.attempt_no, "attempt.attempt_no") : 0) +
      1,
    "next attempt",
    1,
  );
}

function recordClaim(
  tx: Queries,
  input: WorkClaim,
  workId: string,
  targets: readonly TargetKey[],
) {
  const attemptNo = nextAttempt(tx, workId);
  tx.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms)
    SELECT 'work',${workId},${attemptNo},${input.hostId},${input.boot},generation,
      ${input.leaseId},${input.expiresAtMs},${input.nowMs} FROM instance_root WHERE singleton=1`);
  for (const { kind, id } of targets)
    tx.run(sql`INSERT INTO exclusive_target(p,resource_kind,resource_id,work_id,attempt_no)
      VALUES ('work',${kind},${id},${workId},${attemptNo})`);
  tx.run(
    sql`UPDATE offer SET status='claimed' WHERE p='work' AND offer_id=${input.offerId}`,
  );
  tx.run(
    sql`UPDATE work_order SET remaining=remaining-1 WHERE p='work' AND work_id=${workId}`,
  );
  return attemptNo;
}

/** The feed records the target for both the first claim and claim replays. */
export function offeredEventRow(tx: Queries, offerId: string) {
  return first<{ delta: string; stream_seq: bigint; binding: string }>(
    tx,
    sql`SELECT delta,stream_seq,binding FROM stream_delta
    WHERE p='work' AND audience='dispatcher' AND json_extract(delta,'$.offerId')=${identifier(offerId)}`,
  );
}

/** Each locked resource must be part of the stored work. Tracker issues
 * can be worked in their source repository or in one bound by a trusted read. */
function targetsMatchWork(
  tx: Queries,
  workId: string,
  { inputs, targets, followup }: ReturnType<typeof decodeOffer>,
): boolean {
  const ref = sourceItemOf(workId);
  if (
    !ref ||
    !inputs.some(
      ({ partition, target }) =>
        partition === ref.partition && target === ref.item,
    )
  )
    return false;
  const pull = workId.startsWith("pull:");
  const [, source, namespace] = workId.split(":");
  const assignment = followup?.issue ?? (pull ? undefined : workId);
  const assignmentKey = assignment
    ? canonicalJson(assignment.split(":").slice(1))
    : undefined;
  const projectedRepo = pull ? undefined : workRepositoryId(tx, workId, ref);
  return targets.every(({ kind, id }) => {
    if (kind === "tracker-assignment") return id === assignmentKey;
    if (followup) return false;
    const [forge, repository] = parseStoredJson(id) as string[];
    if (pull || !projectedRepo || projectedRepo === namespace)
      return forge === source && repository === namespace;
    return repository === projectedRepo;
  });
}

function dutyMatchesEvent(
  duty: OwnerDuty | undefined,
  repo: string,
  ownerGeneration: number | undefined,
  dutyKind: string | undefined,
): boolean {
  return (
    dutyKind !== undefined &&
    duty?.repo === repo &&
    duty.ownerGeneration === ownerGeneration
  );
}

/** The feed records the repository for the offer's work and exclusive
 * resources together with the offer. Adapter-only offers have no feed entry. */
export function offeredScopeRefusal(
  tx: Queries,
  input: WorkClaim & Pick<ClaimEvidence, "workId">,
  repositories: readonly ConfiguredRepository[] = [],
) {
  const event = offeredEventRow(tx, input.offerId);
  if (!event) return undefined;
  if (event.binding !== input.hostId) return refuse("work-unavailable");
  const { repo, workId, dutyKind, ownerGeneration } = parseStoredJson(
    event.delta,
  ) as {
    repo?: string;
    workId?: string;
    dutyKind?: string;
    ownerGeneration?: number;
  };
  const offer = getOffer(tx, input.offerId);
  if (!offer || workId !== input.workId || offer.work_id !== workId)
    return refuse("stale-evidence");
  const enrollment = readEnrollment(tx, input.hostId);
  if (
    enrollment?.role !== "dispatcher" ||
    enrollment.boot !== input.boot ||
    enrollment.grantRevision !== input.grantRevision ||
    repo === undefined ||
    !enrollment.scope.repositories.includes(repo)
  )
    return refuse("outside-scope");
  const repositoryId = configuredRepositoryId(repositories, repo);
  if (repositoryId === undefined) return refuse("outside-scope");
  const body = decodeOffer(offer.payload);
  // A duty ID identifies an operation, so its offer pins the repository scope.
  if (dutyKind !== undefined || body.ownerDuty)
    return dutyMatchesEvent(body.ownerDuty, repo, ownerGeneration, dutyKind)
      ? undefined
      : refuse("outside-scope");
  if (
    !targetsMatchWork(tx, workId, body) ||
    !offerRepositoryMatches(tx, workId, repositoryId, body.targets)
  )
    return refuse("outside-scope");
  return undefined;
}

/** Whether an offer still says what its source does. One of a round is decided
 * again, so a newer read that changes nothing does not end it. One of a
 * follow-up rests on a merge, which no later read changes. */
export function offerStands(
  tx: Queries,
  workId: string,
  {
    inputs,
    targets,
    round,
    followup,
    addedLabel,
  }: ReturnType<typeof decodeOffer>,
  nowMs: number,
  feedOffer = true,
  offerId?: string,
): boolean {
  if (round) return roundStands(tx, workId, round, nowMs);
  if (followup) return followupStands(tx, workId, followup, nowMs);
  if (feedOffer) {
    const branch = targets.find(({ kind }) => kind === "branch");
    const target = parseStoredJson(branch?.id);
    const hold =
      Array.isArray(target) &&
      typeof target[0] === "string" &&
      typeof target[1] === "string" &&
      reviewerHold(tx, repoPartition(target[0], target[1]));
    if (hold) {
      const feed = offerId && offeredEventRow(tx, offerId);
      const event = feed
        ? (parseStoredJson(feed.delta) as
            | { target?: { baseBranch?: string } }
            | undefined)
        : undefined;
      if (
        event?.target?.baseBranch === undefined ||
        event.target.baseBranch === hold.base
      )
        return false;
    }
  }
  return (
    !coveredByTakeover(tx, workId) &&
    !linkedPullOpen(tx, workId) &&
    inputs.every((position) =>
      offerEvidenceMatches(tx, position, feedOffer, addedLabel),
    )
  );
}

function claim(
  tx: Queries,
  input: WorkClaim,
  expectedPayload: string,
  body: ReturnType<typeof offerBody>,
  evidence?: ClaimEvidence,
  clock?: number,
  repositories: readonly ConfiguredRepository[] = [],
) {
  const offer = matchingOffer(tx, input, expectedPayload);
  if (!offer) return refuse("work-unavailable");
  if (quarantined(tx, input.nowMs) || !hostGrantMatches(tx, "work", input))
    return refuse("grant-unavailable");
  const ownership = checkDutyLease(tx, input, body.ownerDuty, input);
  if (!ownership.ok) return ownership;
  if (!evidence) {
    const scope = offeredScopeRefusal(
      tx,
      { ...input, workId: offer.work_id },
      repositories,
    );
    if (scope) return scope;
  }
  const feedOffer = offeredEventRow(tx, input.offerId) !== undefined;
  if (
    !offerStands(tx, offer.work_id, body, input.nowMs, feedOffer, input.offerId)
  )
    return refuse("stale-evidence");
  if (!eligibleWork(tx, offer, clock)) return refuse("work-unavailable");
  if (
    evidence &&
    (offer.work_id !== evidence.workId ||
      Number(offer.evaluation) !== evidence.evaluationGeneration ||
      !first(
        tx,
        sql`SELECT 1 FROM work_order WHERE p='work' AND work_id=${evidence.workId}
      AND evidence_rev=${evidence.expectedEvidenceRevision}`,
      ))
  )
    return refuse("stale-evidence");
  if (
    body.targets.some(({ kind, id }) =>
      first(
        tx,
        sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`,
      ),
    )
  )
    return refuse("exclusive-target-conflict");
  if (body.targets.some((target) => heldByEarlierKey(tx, target)))
    return refuse("exclusive-target-conflict");
  if (
    first(
      tx,
      sql`SELECT 1 FROM attempt WHERE p='work' AND
    ((work_id=${offer.work_id} AND terminal IS NULL) OR lease_id=${input.leaseId}) LIMIT 1`,
    )
  )
    return refuse("work-unavailable");
  const attempt = recordClaim(tx, input, offer.work_id, body.targets);
  return { ...changed, attempt };
}

export function decideWorkClaim(
  tx: Queries,
  input: WorkClaim & ClaimEvidence,
  held: HeldSources,
) {
  const offer = getOffer(tx, input.offerId);
  if (!offer) return refuse("work-unavailable");
  const body = decodeOffer(offer.payload);
  // An offer outlives the quarantine of a restore, so one from before it waits
  // for the operator's confirmation, as a new one does.
  const { issue } = body.followup ?? {};
  const items = [offer.work_id, ...(issue ? [issue] : [])];
  if (held(tx, offeredSources(items, body.targets)))
    return refuse("work-unavailable");
  if (body.inputs.some(({ partition }) => !readHead(tx, partition)))
    return refuse("missing-partition");
  if (body.automatic && pickupBlocked(tx, body.inputs))
    return refuse("stale-evidence");
  // The pull request of an earlier attempt may have been merged since.
  if (retrySlotObstacle(tx, offer.work_id)) return refuse("stale-evidence");
  return claim(tx, input, offer.payload, body, input, input.nowMs);
}

/** Claim writes this attempt itself applied to an external tracker issue. */
export function appliedClaimFields(
  tx: Queries,
  workId: string,
  attempt: number,
): ClaimedTrackerFields | undefined {
  if (issueSourceKind(workId) !== "linear") return undefined;
  const rows = tx.all<{
    action: string | null;
    targetState: string | null;
    assignee: string | null;
    revision: bigint | null;
  }>(
    sql`SELECT json_extract(target_body,'$.action') AS action,
      json_extract(target_body,'$.targetState') AS targetState,
      json_extract(target_body,'$.assignee') AS assignee,
      json_extract(evidence,'$.appliedProof.trackerRevision') AS revision
      FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
        AND effect_kind='tracker.write' AND ${madeEffect}`,
  );
  if (!rows.length) return undefined;
  const written = (
    action: string,
    field: "targetState" | "assignee",
  ): ClaimedTrackerFields["stateMoved"] => {
    const row = rows.find((each) => each.action === action);
    const value = row?.[field];
    // An owner who settled the write by hand gave no time of it.
    return value
      ? {
          value,
          revision: storedInteger(row.revision ?? 0, "claim write revision"),
        }
      : undefined;
  };
  const stateMoved = written("state-transition", "targetState");
  const assignedTo = written("assign", "assignee");
  return {
    ...(stateMoved ? { stateMoved } : {}),
    ...(assignedTo ? { assignedTo } : {}),
  };
}

/** A settlement advances the work's evaluation while its attempt stays open,
 * so an attempt is held to its evidence revision and source inputs. They are
 * `unread` between the announcement of a change and the read of it: the change
 * may be the attempt's own write to its issue, or a person's. */
export function currentAttemptEvidence(
  tx: Queries,
  workId: string,
  attempt: number,
  expectedRevision: number,
  nowMs?: number,
): "current" | "stale" | "unread" {
  const record = first<{ payload: string; target: string }>(
    tx,
    sql`
    SELECT offer.payload, work_order.target FROM attempt_recovery AS r
    JOIN work_order ON work_order.p=r.p AND work_order.work_id=r.work_id
    JOIN offer ON offer.p=r.p AND offer.offer_id=r.offer_id
    WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}
      AND work_order.evidence_rev=${expectedRevision}`,
  );
  if (!record || workBlocked(tx, workId, record.target, nowMs)) return "stale";
  const { inputs, round, followup, addedLabel } = decodeOffer(record.payload);
  if (!inputs.every(({ partition }) => readHead(tx, partition) !== undefined))
    return "stale";
  if (round)
    return !roundHeld(tx, workId, nowMs) &&
      roundRuns(tx, { workId, attempt, round })
      ? "current"
      : "stale";
  if (followup)
    return issueControls(
      tx,
      followup,
      nowMs,
      repoHoldLabels(tx, pullRepositoryId(workId)),
    ).length
      ? "stale"
      : "current";
  const claimed = appliedClaimFields(tx, workId, attempt);
  const changed = inputs.filter(
    (position) =>
      !startedEvidenceMatches(tx, position, { claimed, addedLabel }),
  );
  if (!changed.length) return "current";
  return changed.every((position) => readPending(tx, position))
    ? "unread"
    : "stale";
}

function recordEvaluation(
  tx: Queries,
  input: WorkOffer,
  payload: string,
): boolean {
  const { workId, target, evidenceRevision, evaluation, remaining } = input;
  const work = first<{
    target: string;
    evidence_rev: bigint;
    evaluation: bigint;
  }>(
    tx,
    sql`SELECT target,evidence_rev,evaluation FROM work_order WHERE p='work' AND work_id=${workId}`,
  );
  if (!work) {
    tx.run(sql`INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',${workId},${target},${evidenceRevision},${evaluation},${remaining},'{}')`);
    return true;
  }
  const previousEvaluation = storedInteger(
    work.evaluation,
    "work_order.evaluation",
    1,
  );
  const previousEvidence = storedInteger(
    work.evidence_rev,
    "work_order.evidence_rev",
    1,
  );
  if (
    work.target !== target ||
    evaluation < previousEvaluation ||
    evidenceRevision < previousEvidence
  )
    return false;
  if (evaluation === previousEvaluation)
    return (
      evidenceRevision === previousEvidence &&
      !first(
        tx,
        sql`SELECT 1 FROM offer WHERE p='work' AND work_id=${workId}
          AND evaluation=${evaluation} AND payload<>${payload} LIMIT 1`,
      )
    );
  tx.run(sql`UPDATE work_order SET evaluation=${evaluation},evidence_rev=${evidenceRevision}
    WHERE p='work' AND work_id=${workId}`);
  tx.run(sql`UPDATE offer SET status='invalidated' WHERE p='work' AND work_id=${workId}
    AND evaluation<${evaluation} AND status='pending'`);
  return true;
}

/** Store a checked offer under its evaluation, in place of any earlier one. */
export function insertOffer(tx: Queries, input: WorkOffer, payload: string) {
  const { offerId, hostId, boot, workId, grantRevision } = input;
  if (!recordEvaluation(tx, input, payload)) return refuse("stale-evidence");
  tx.run(sql`INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
    VALUES ('work',${offerId},${hostId},${boot},${workId},${grantRevision},${input.evaluation},'pending',${input.expiresAtMs},${payload})`);
  return changed;
}

export function workOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
  now?: () => number,
  repositories: readonly ConfiguredRepository[] = [],
) {
  return {
    recordWorkOffer(input: WorkOffer) {
      const offer = offerBody(input);
      const payload = canonicalJson(offer);
      const {
        workId,
        target,
        offerId,
        hostId,
        boot,
        evidenceRevision,
        evaluation,
        grantRevision,
        expiresAtMs,
        remaining,
      } = input;
      [workId, target, offerId, hostId, boot].forEach(identifier);
      safeInteger(evidenceRevision, "work evidence revision", 1);
      safeInteger(evaluation, "work evaluation", 1);
      safeInteger(grantRevision, "grant revision", 1);
      safeInteger(remaining, "work budget");
      safeInteger(expiresAtMs, "offer expiry");
      return mutate(
        "work",
        offer.inputs.map((position) => position.partition),
        (tx) => {
          const existing = getOffer(tx, offerId);
          if (existing || workBlocked(tx, workId, target, now?.()))
            return refuse("work-unavailable");
          if (
            !offer.inputs.every((position) =>
              sourceEvidenceMatches(tx, position),
            )
          )
            return refuse("stale-evidence");
          return insertOffer(tx, input, payload);
        },
      );
    },

    claimWork(input: WorkClaim) {
      identifier(input.leaseId);
      safeInteger(input.nowMs, "claim time");
      if (safeInteger(input.expiresAtMs, "claim lease expiry") <= input.nowMs)
        return refuse("lease-unavailable");
      let offer: StoredOffer | undefined;
      try {
        offer = getOffer(db, input.offerId);
      } catch (error) {
        const refusal = contention(error);
        if (refusal) return refusal;
        throw storageFailure(error);
      }
      if (!offer) return refuse("work-unavailable");
      const found = offer;
      // The first read identifies which heads to lock. Re-read and compare
      // the immutable offer body under the writer lock before deciding.
      const body = decodeOffer(found.payload);
      const sources = body.inputs.map((position) => position.partition);
      return mutate("work", ["directory", ...sources], (tx) => {
        const result = claim(
          tx,
          input,
          found.payload,
          body,
          undefined,
          now?.(),
          repositories,
        );
        return result.ok ? changed : result;
      });
    },

    recordWorkControl(input: WorkControl) {
      const { requestId, revision, target, action, actor } = input;
      [requestId, target, actor].forEach(identifier);
      safeInteger(revision, "work control revision", 1);
      if (action !== "hold" && action !== "stop")
        throw new HubStorageError("invalid-input", "invalid work control");
      return mutate("work", ["directory"], (tx) => {
        const prior = first<{
          action: string;
          actor: string;
          revision: bigint;
          target: string;
        }>(
          tx,
          sql`
          SELECT action,actor,revision,target FROM control_request WHERE p='work' AND request_id=${requestId}`,
        );
        if (prior)
          return prior.action === action &&
            prior.actor === actor &&
            prior.target === target &&
            prior.revision === BigInt(revision)
            ? unchanged
            : refuse("revision-conflict");
        tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
          VALUES ('work',${requestId},${target},${action},${actor},${revision},'{}')`);
        endHeldWishes(tx, target, action);
        tx.run(sql`UPDATE offer SET status='invalidated' WHERE p='work' AND status='pending' AND work_id IN
          (SELECT work_id FROM work_order WHERE p='work' AND (work_id=${target} OR target=${target}))`);
        return changed;
      });
    },

    acquireOwnerLease(request: OwnerLease) {
      checkOwnerLease(request);
      return mutate("work", ["directory"], (tx) => {
        const input = decidedNow(request, now);
        const refusal = ownerLeaseRefusal(tx, input);
        if (refusal) return refusal;
        const taken = takeOwnerLease(tx, input);
        return taken.ok ? changed : taken;
      });
    },
  };
}
