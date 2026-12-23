import { endHeldWishes } from "./merge-wish-rows.ts";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  compareBytes,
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

/** An ordinary work offer. Owner-duty offers carry a duty marker and an
 * expected owner lease ID and generation (OP-HOST-10–OP-HOST-16); they are
 * not represented by this API and cannot be recorded or claimed through it. */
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
}

/** A claim for an ordinary work offer; owner-duty claims, which also carry
 * an owner lease ID and generation, are excluded from this API. */
export interface WorkClaim extends CheckedHost {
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

export interface OwnerLease extends CheckedHost {
  readonly repository: string;
  readonly leaseId: string;
  readonly expiresAtMs: number;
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
      // Separate source bindings can observe the same tracker assignment.
      return {
        kind: target.kind,
        id: canonicalJson([
          identifier(target.workspaceId),
          identifier(target.itemId),
        ]),
      };
  }
}

/** The stored body of an offer: its exclusive targets and source evidence. */
export interface IdleFillOffer {
  readonly assignee: string;
  readonly readyLabel: string;
  readonly assignmentRevision?: number;
}

export function offerBody(
  input: Pick<WorkOffer, "targets" | "inputs"> & {
    readonly automatic?: true;
    readonly idleFill?: IdleFillOffer;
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
    ...(input.idleFill ? { idleFill: input.idleFill } : {}),
    ...(input.addedLabel ? { addedLabel: input.addedLabel } : {}),
    ...(input.followup ? { followup: input.followup } : {}),
    ...(input.round ? { round: input.round } : {}),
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
  } else if (parts.length !== 2) return false;
  return canonicalJson(parts) === id;
}

function validOfferFields(body: object): boolean {
  const kind = ["round", "followup", "automatic", "addedLabel"].some(
    (field) => field in body,
  )
    ? 4
    : 3;
  return (
    Object.keys(body).length === kind + Number("idleFill" in body) &&
    (!("idleFill" in body) ||
      ("automatic" in body && validIdleFill(body.idleFill))) &&
    (!("automatic" in body) || body.automatic === true) &&
    (!("addedLabel" in body) || isIdentifier(body.addedLabel)) &&
    (!("round" in body) ||
      (typeof body.round === "object" && body.round !== null)) &&
    (!("followup" in body) ||
      (typeof body.followup === "object" && body.followup !== null))
  );
}

function validIdleFill(value: unknown): value is IdleFillOffer {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 2 + Number("assignmentRevision" in value) &&
    (!("assignmentRevision" in value) ||
      (typeof value.assignmentRevision === "number" &&
        Number.isSafeInteger(value.assignmentRevision) &&
        value.assignmentRevision > 0)) &&
    "assignee" in value &&
    typeof value.assignee === "string" &&
    /^[a-z0-9][a-z0-9_-]{0,38}$/.test(value.assignee) &&
    "readyLabel" in value &&
    typeof value.readyLabel === "string" &&
    value.readyLabel.length > 0 &&
    value.readyLabel.length <= 64
  );
}

const offerOptions = (
  body: object,
): {
  readonly automatic?: true;
  readonly idleFill?: IdleFillOffer;
  readonly addedLabel?: string;
  readonly round?: DriveRound;
  readonly followup?: Followup;
} => ({
  ...("automatic" in body ? { automatic: true } : {}),
  ...("idleFill" in body && validIdleFill(body.idleFill)
    ? { idleFill: body.idleFill }
    : {}),
  ...("addedLabel" in body ? { addedLabel: body.addedLabel as string } : {}),
  ...("round" in body ? { round: body.round as DriveRound } : {}),
  ...("followup" in body ? { followup: body.followup as Followup } : {}),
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
  return {
    version: 1,
    targets,
    inputs,
    ...offerOptions(value),
  };
}

function getOffer(tx: Queries, offerId: string) {
  return first<StoredOffer>(
    tx,
    sql`SELECT host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload
    FROM offer WHERE p='work' AND offer_id=${identifier(offerId)}`,
  );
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
    ? canonicalJson(assignment.split(":").slice(2))
    : undefined;
  const projectedRepo = pull
    ? undefined
    : first<{ repo: string | null }>(
        tx,
        sql`SELECT repo FROM source_item WHERE p=${ref.partition} AND item=${ref.item}`,
      )?.repo;
  return targets.every(({ kind, id }) => {
    if (kind === "tracker-assignment") return id === assignmentKey;
    if (followup) return false;
    const [forge, repository] = parseStoredJson(id) as string[];
    if (pull || !projectedRepo || projectedRepo === namespace)
      return forge === source && repository === namespace;
    return repository === projectedRepo;
  });
}

/** The feed records the repository for the offer's work and exclusive
 * resources together with the offer. Adapter-only offers have no feed entry. */
export function offeredScopeRefusal(
  tx: Queries,
  input: WorkClaim & Pick<ClaimEvidence, "workId">,
) {
  const event = offeredEventRow(tx, input.offerId);
  if (!event) return undefined;
  if (event.binding !== input.hostId) return refuse("work-unavailable");
  const { repo, workId } = parseStoredJson(event.delta) as {
    repo?: string;
    workId?: string;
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
    !enrollment.scope.repositories.includes(repo) ||
    !targetsMatchWork(tx, workId, decodeOffer(offer.payload))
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
  { inputs, round, followup, addedLabel }: ReturnType<typeof decodeOffer>,
  nowMs: number,
  feedOffer = true,
): boolean {
  if (round) return roundStands(tx, workId, round, nowMs);
  if (followup) return followupStands(tx, workId, followup, nowMs);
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
) {
  const offer = matchingOffer(tx, input, expectedPayload);
  if (!offer) return refuse("work-unavailable");
  if (quarantined(tx, input.nowMs) || !hostGrantMatches(tx, "work", input))
    return refuse("grant-unavailable");
  if (!evidence) {
    const scope = offeredScopeRefusal(tx, { ...input, workId: offer.work_id });
    if (scope) return scope;
  }
  const feedOffer = offeredEventRow(tx, input.offerId) !== undefined;
  if (!offerStands(tx, offer.work_id, body, input.nowMs, feedOffer))
    return refuse("stale-evidence");
  if (!eligibleWork(tx, offer, clock)) return refuse("work-unavailable");
  if (
    body.idleFill &&
    tx
      .all<StoredOffer>(sql`SELECT * FROM offer WHERE p='work' AND host_id=${input.hostId}
      AND boot=${input.boot} AND grant_rev=${input.grantRevision} AND status='pending'
      AND expires_ms>${input.nowMs} AND json_type(payload,'$.idleFill') IS NULL`)
      .some(
        (prior) =>
          eligibleWork(tx, prior, clock) &&
          offerStands(
            tx,
            prior.work_id,
            decodeOffer(prior.payload),
            input.nowMs,
          ),
      )
  )
    return refuse("work-unavailable");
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
  if (!workId.startsWith("issue:")) return undefined;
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
    ...(workId.startsWith("issue:github.com:")
      ? { githubAssignment: true }
      : {}),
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
  const { inputs, round, followup, addedLabel, idleFill } = decodeOffer(
    record.payload,
  );
  if (idleFill && pickupBlocked(tx, inputs)) return "stale";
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

const ownerDrainMs = 60_000;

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
      const { repository, leaseId, hostId, boot, grantRevision, expiresAtMs } =
        request;
      identifier(repository);
      identifier(leaseId);
      safeInteger(request.nowMs, "owner lease time");
      safeInteger(expiresAtMs, "owner lease expiry");
      return mutate("work", ["directory"], (tx) => {
        const input = decidedNow(request, now);
        const { nowMs } = input;
        if (expiresAtMs <= nowMs) return refuse("lease-unavailable");
        if (quarantined(tx, nowMs) || !hostGrantMatches(tx, "work", input))
          return refuse("grant-unavailable");
        const enrollment = readEnrollment(tx, hostId);
        if (
          enrollment?.role !== "dispatcher" ||
          enrollment.boot !== boot ||
          enrollment.grantRevision !== grantRevision ||
          !enrollment.ownerEligible
        )
          return refuse("owner-ineligible");
        if (!enrollment.scope.repositories.includes(repository))
          return refuse("outside-scope");
        const prior = first<{
          generation: bigint;
          expires_ms: bigint;
          released_ms: bigint | null;
          host_id: string;
          boot: string;
        }>(
          tx,
          sql`SELECT generation,expires_ms,released_ms,host_id,boot FROM owner_lease WHERE p='work' AND repo=${repository}`,
        );
        if (
          prior &&
          (nowMs -
            storedInteger(
              prior.released_ms ?? prior.expires_ms,
              "owner lease drain start",
            ) <
            ownerDrainMs ||
            first(
              tx,
              sql`SELECT 1 FROM attempt AS a
                LEFT JOIN attempt_recovery AS r USING (p,work_id,attempt_no)
                LEFT JOIN stream_delta AS s ON s.p=r.p AND s.audience='dispatcher'
                  AND s.binding=a.host_id AND json_extract(s.delta,'$.offerId')=r.offer_id
                WHERE a.p='work' AND a.host_id=${prior.host_id} AND a.boot=${prior.boot}
                  AND a.terminal IS NULL
                  AND COALESCE(json_extract(s.delta,'$.repo'),${repository})=${repository}
                LIMIT 1`,
            ))
        )
          return refuse("lease-unavailable");
        if (
          first(
            tx,
            sql`SELECT 1 FROM owner_lease WHERE p='work' AND lease_id=${leaseId}`,
          )
        )
          return refuse("lease-unavailable");
        const generation = storedInteger(
          (prior
            ? storedInteger(prior.generation, "owner_lease.generation", 1)
            : 0) + 1,
          "next owner generation",
          1,
        );
        tx.run(sql`INSERT INTO owner_lease(p,repo,generation,lease_id,host_id,boot,grant_rev,expires_ms)
          VALUES ('work',${repository},${generation},${leaseId},${hostId},${boot},${grantRevision},${expiresAtMs})
          ON CONFLICT(p,repo) DO UPDATE SET generation=excluded.generation,lease_id=excluded.lease_id,
            host_id=excluded.host_id,boot=excluded.boot,grant_rev=excluded.grant_rev,expires_ms=excluded.expires_ms,released_ms=NULL`);
        return changed;
      });
    },
  };
}
