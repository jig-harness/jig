import { closingNeverRead } from "./closing-unread.ts";
import { epicWorkDelivery } from "./source-epic-work.ts";
import { addInvalidation, trustedDelta } from "./source-fence.ts";
import {
  type CiObservation,
  type ForgeObservation,
  isCiObservation,
  isForgeObservation,
  isSha256Digest,
  isTrackerObservation,
  type TrackerObservation,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  canonicalJson,
  isSourcePartition,
  parseStoredJson,
  repoPartition,
  trackerPartition,
} from "./records.ts";
import { checkReported } from "./measurement/checks.ts";
import { reviewDigest } from "./approval-receipt.ts";
import { recordProvenance } from "./source-events.ts";
import { holds, readsClosed, reportedFamilies } from "./source-facts.ts";
import type { SourceCoverage, SourceTrust } from "./source-model.ts";
import { type BaseMove, invalidateBase } from "./base-mergeability.ts";
import { projectObservation, retireJudgments } from "./source-projection.ts";

interface SourceObservationFields {
  readonly trust: SourceTrust;
  readonly coverage: SourceCoverage;
}

export type SourceObservation =
  | (SourceObservationFields & {
      readonly kind: "tracker";
      readonly observation: TrackerObservation;
    })
  | (SourceObservationFields & {
      readonly kind: "forge";
      readonly repositoryId: string;
      readonly observation: ForgeObservation;
    })
  | (SourceObservationFields & {
      readonly kind: "ci";
      readonly repositoryId: string;
      readonly observation: CiObservation;
    });

function sourceTrust(trust: unknown): SourceTrust {
  if (trust !== "connector" && trust !== "trusted")
    throw new HubStorageError(
      "invalid-input",
      "invalid source observation trust",
    );
  return trust;
}

function sourceCoverage(coverage: unknown): SourceCoverage {
  if (
    coverage !== "complete" &&
    coverage !== "partial" &&
    coverage !== "unknown"
  )
    throw new HubStorageError(
      "invalid-input",
      "invalid source observation coverage",
    );
  return coverage;
}

/** One observation accepted at a new source revision. */
export { addInvalidation } from "./source-fence.ts";

export interface RecordedObservation {
  readonly partition: string;
  readonly target: string;
  readonly input: SourceObservation;
}

export interface SourcePosition {
  readonly partition: string;
  readonly target: string;
  readonly watermark: number;
}

export interface WebhookDelivery {
  readonly partition: string;
  readonly target: string;
  readonly authenticatedIdentity: string;
  readonly bodyDigest: string;
  readonly providerDeliveryId?: string;
  readonly receivedAtMs: number;
  readonly baseMove?: BaseMove;
  readonly baseOnly?: boolean;
}

function ciEntities(observation: CiObservation) {
  const { provider, runId, runAttempt, headSha, checkName } = observation;
  return {
    entity: canonicalJson([provider, runId, runAttempt, headSha, checkName]),
    legacyEntity: canonicalJson([provider, runId, runAttempt, checkName]),
  };
}

export function sourceKeys(input: SourceObservation): {
  partition: string;
  target: string;
  entity: string;
  legacyEntity?: string;
} {
  switch (input.kind) {
    case "tracker": {
      const o = input.observation;
      if (!isTrackerObservation(o))
        throw new HubStorageError(
          "invalid-input",
          "invalid tracker observation",
        );
      return {
        partition: trackerPartition(o.sourceInstanceId),
        target: canonicalJson([o.namespace ?? null, o.itemId]),
        entity: canonicalJson([o.namespace ?? null, o.itemId]),
      };
    }
    case "forge": {
      const o = input.observation;
      if (!isForgeObservation(o))
        throw new HubStorageError("invalid-input", "invalid forge observation");
      return {
        partition: repoPartition(o.sourceInstanceId, input.repositoryId),
        target: canonicalJson(["pull", o.prNumber]),
        entity: canonicalJson(["pull", o.prNumber]),
      };
    }
    case "ci": {
      const o = input.observation;
      if (!isCiObservation(o))
        throw new HubStorageError("invalid-input", "invalid CI observation");
      return {
        partition: repoPartition(o.sourceInstanceId, input.repositoryId),
        target: canonicalJson(["commit", o.headSha]),
        ...ciEntities(o),
      };
    }
  }
}

export function checkSourcePartition(partition: string): string {
  if (!isSourcePartition(partition))
    throw new HubStorageError(
      "invalid-input",
      "expected a Hub source partition",
    );
  return partition;
}

function decodeDelivery(body: string) {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new HubStorageError(
        "invalid-database",
        "invalid stored Hub delivery event",
        { cause: error },
      );
    throw error;
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("authenticatedIdentity" in value) ||
    typeof value.authenticatedIdentity !== "string" ||
    !("bodyDigest" in value) ||
    !isSha256Digest(value.bodyDigest) ||
    !("pendingRefresh" in value) ||
    value.pendingRefresh !== true ||
    ("providerDeliveryId" in value &&
      typeof value.providerDeliveryId !== "string") ||
    Object.keys(value).some(
      (key) =>
        ![
          "version",
          "authenticatedIdentity",
          "bodyDigest",
          "pendingRefresh",
          "providerDeliveryId",
        ].includes(key),
    )
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub delivery event",
    );
  return value;
}

export function appliedSource(tx: Queries, p: string, target: string) {
  const work = first<{ applied: bigint; value_body: string }>(
    tx,
    sql`SELECT applied,value_body FROM work_input
    WHERE p='work' AND source_p=${p} AND target=${target}`,
  );
  return (
    work && {
      watermark: storedInteger(work.applied, "work_input.applied"),
      delta: work.value_body,
    }
  );
}

interface SourceDelta {
  readonly kind: "tracker" | "forge" | "ci";
  readonly entity: string;
  readonly sourceRevision: number;
  readonly trust: SourceTrust;
  readonly coverage: SourceCoverage;
}

function decodeSourceDelta(value: unknown): SourceDelta | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    (record.kind !== "tracker" &&
      record.kind !== "forge" &&
      record.kind !== "ci") ||
    typeof record.entity !== "string" ||
    !record.entity ||
    typeof record.sourceRevision !== "number" ||
    !Number.isSafeInteger(record.sourceRevision) ||
    record.sourceRevision < 1 ||
    (record.trust !== "connector" && record.trust !== "trusted") ||
    (record.coverage !== "complete" &&
      record.coverage !== "partial" &&
      record.coverage !== "unknown")
  )
    return undefined;
  return {
    kind: record.kind,
    entity: record.entity,
    sourceRevision: record.sourceRevision,
    trust: record.trust,
    coverage: record.coverage,
  };
}

// Legacy rows use the unprefixed entity. New rows order revisions per
// provenance while invalidations continue to order all writes by watermark.
export function observationEntity(trust: SourceTrust, entity: string): string {
  return `${trust}:${entity}`;
}

function backedByTrustedObservation(
  tx: Queries,
  p: string,
  target: string,
  delta: SourceDelta,
): boolean {
  const key = observationEntity("trusted", delta.entity);
  const observation = first<{ details: string }>(
    tx,
    sql`SELECT details FROM observation
    WHERE p=${p} AND source=${delta.kind} AND event_id IN (${key},${delta.entity})
      AND revision=${delta.sourceRevision} AND binding=${target} AND coverage=${delta.coverage}
    ORDER BY (event_id=${key}) DESC LIMIT 1`,
  );
  const details = parseStoredJson(observation?.details);
  if (!details || typeof details !== "object") return false;
  const record = details as Record<string, unknown>;
  if (
    record.version !== 1 ||
    record.trust !== "trusted" ||
    record.coverage !== delta.coverage
  )
    return false;
  return observationMatchesDelta(record.observation, p, target, delta);
}

function observationMatchesDelta(
  value: unknown,
  partition: string,
  target: string,
  delta: SourceDelta,
): boolean {
  const matches = (revision: number, binding: unknown[], entity = binding) =>
    revision === delta.sourceRevision &&
    JSON.stringify(binding) === target &&
    JSON.stringify(entity) === delta.entity;
  const fromRepositorySource = (sourceInstanceId: string) =>
    partition.startsWith(`repo:[${JSON.stringify(sourceInstanceId)},`);
  switch (delta.kind) {
    case "tracker":
      return (
        isTrackerObservation(value) &&
        `tracker:${value.sourceInstanceId}` === partition &&
        matches(value.sourceRevision, [value.namespace ?? null, value.itemId])
      );
    case "forge":
      return (
        isForgeObservation(value) &&
        fromRepositorySource(value.sourceInstanceId) &&
        matches(value.sourceRevision, ["pull", value.prNumber])
      );
    case "ci": {
      if (!isCiObservation(value)) return false;
      const { entity, legacyEntity } = ciEntities(value);
      return (
        fromRepositorySource(value.sourceInstanceId) &&
        value.sourceRevision === delta.sourceRevision &&
        JSON.stringify(["commit", value.headSha]) === target &&
        (delta.entity === entity || delta.entity === legacyEntity)
      );
    }
  }
}

/** One claim write, and the issue's update time that Linear gave it, or the
 * time of its entry in Jira's history. Jira may name a later time there than
 * the issue's `updated`. A read in between then counts as older than the write:
 * what it shows of the write is a change, which ends the claim. */
export interface ClaimedField {
  readonly value: string;
  readonly revision: number;
}

/** Claim changes an open attempt itself applied to an external tracker issue,
 * so a later poll observing those exact changes does not stale the attempt. */
export interface ClaimedTrackerFields {
  readonly stateMoved?: ClaimedField | undefined;
  readonly assignedTo?: ClaimedField | undefined;
  /** The second move, which the publication of a Jira issue makes. */
  readonly movedAgain?: ClaimedField | undefined;
}

/** The values a read of this revision must show for the claim to stand. A read
 * that is older than a write shows the field as it was before, and is held to
 * that. Between two writes the Hub often has only the first. */
export function claimShownAt(
  claims: ClaimedTrackerFields | undefined,
  readRevision: number,
) {
  const shown = (field?: ClaimedField) =>
    field && field.revision <= readRevision ? field.value : undefined;
  return {
    stateMoved: shown(claims?.movedAgain) ?? shown(claims?.stateMoved),
    assignedTo: shown(claims?.assignedTo),
  };
}

/** The facts of the trusted, complete read committed at this watermark,
 * without the time and revision at which it was read, and without one label. */
export function trackerFacts(
  tx: Queries,
  p: string,
  target: string,
  watermark: number,
  withoutLabel?: string,
): { readonly facts: string; readonly revision: number } | undefined {
  const obligation = first<{ delta: string }>(
    tx,
    sql`SELECT delta FROM invalidation
    WHERE p=${p} AND target=${target} AND watermark=${watermark}`,
  );
  const delta = decodeSourceDelta(parseStoredJson(obligation?.delta));
  if (
    delta?.kind !== "tracker" ||
    delta.trust !== "trusted" ||
    delta.coverage !== "complete" ||
    !backedByTrustedObservation(tx, p, target, delta)
  )
    return undefined;
  const from = sql`FROM observation WHERE p=${p} AND source='tracker' AND binding=${target}
      AND event_id IN (${observationEntity("trusted", delta.entity)},${delta.entity})
      AND revision=${delta.sourceRevision}
    ORDER BY (event_id=${delta.entity}) LIMIT 1`;
  let details = sql`details`;
  if (withoutLabel !== undefined) {
    // `holds` compares, not SQL: SQLite's lower() folds ASCII letters only.
    const stored = first<{ details: string }>(tx, sql`SELECT details ${from}`);
    const labels = stored && observed(stored.details)?.issueLabels;
    if (Array.isArray(labels))
      details = sql`json_replace(details,'$.observation.issueLabels',json(${JSON.stringify(
        labels.filter((one) => !holds([one], withoutLabel)),
      )}))`;
  }
  const read = first<{ facts: string }>(
    tx,
    sql`SELECT json_remove(${details},'$.observation.observedAtMs','$.observation.sourceRevision') AS facts
    ${from}`,
  );
  return read && { ...read, revision: delta.sourceRevision };
}

export const OPEN_WORKFLOWS = new Set(["backlogged", "queued", "in-progress"]);

function sameAfterClaim(
  admittedRaw: string,
  currentRaw: string,
  claims: ClaimedTrackerFields,
  readRevision: number,
): boolean {
  const claimed = claimShownAt(claims, readRevision);
  const admitted = parseStoredJson(admittedRaw) as {
    observation?: Record<string, unknown>;
  };
  const current = parseStoredJson(currentRaw) as {
    observation?: Record<string, unknown>;
  };
  const aObs = admitted?.observation;
  const cObs = current?.observation;
  if (!aObs || !cObs) return false;
  if (
    cObs.closedAtMs !== null ||
    !OPEN_WORKFLOWS.has(String(cObs.workflowState ?? ""))
  )
    return false;
  if (claimed.stateMoved !== undefined && cObs.state !== claimed.stateMoved)
    return false;
  if (
    claimed.assignedTo !== undefined &&
    cObs.assigneeId !== claimed.assignedTo
  )
    return false;
  const strip = (obs: Record<string, unknown>) => {
    const copy = { ...obs };
    if (claimed.stateMoved !== undefined) {
      delete copy.state;
      delete copy.workflowState;
    }
    if (claimed.assignedTo !== undefined) {
      delete copy.assignee;
      delete copy.assigneeId;
    }
    return copy;
  };
  return (
    canonicalJson({ ...admitted, observation: strip(aObs) }) ===
    canonicalJson({ ...current, observation: strip(cObs) })
  );
}

/** The latest confirmed source position if it has passed this admission. */
export function newerTrustedWatermark(tx: Queries, input: SourcePosition) {
  const { partition, target, watermark } = input;
  const current = appliedSource(tx, partition, target)?.watermark ?? 0;
  return current > watermark &&
    sourceEvidenceMatches(tx, { partition, target, watermark: current })
    ? current
    : undefined;
}

/**
 * Whether the Hub read this Jira issue in another project during the read at
 * this position, or later. The issue's ID stays when a person moves it, and its
 * work belongs to the project. So the old project's copy no longer counts, also
 * for an attempt whose issue was moved back since. Each copy counts its
 * revisions by itself, so only the Hub's clock orders two. It keeps the start of
 * a read, whose answer can be later, so the other read is held to its end.
 * This seeks the key once per project of the site.
 */
function readInOtherProject(
  tx: Queries,
  { partition, target, watermark }: SourcePosition,
): boolean {
  if (!partition.startsWith(trackerPartition("jira."))) return false;
  return !!first(
    tx,
    sql`WITH RECURSIVE known(target) AS (
      SELECT min(target) FROM source_fence WHERE p=${partition}
      UNION ALL SELECT (SELECT min(target) FROM source_fence WHERE p=${partition}
        AND target>json_array(json_extract(known.target,'$[0]'))) FROM known
      WHERE known.target IS NOT NULL
    ) SELECT 1 FROM known JOIN invalidation AS other ON other.p=${partition}
      AND other.target=json_array(
        json_extract(known.target,'$[0]'),json_extract(${target},'$[1]'))
    WHERE known.target IS NOT NULL AND other.target<>${target}
      AND ${trustedDelta("other")}='trusted'
      AND (other.applied_ms IS NULL OR other.applied_ms>=(
        SELECT own.observed_ms FROM invalidation AS i
        JOIN observation AS own ON own.p=i.p AND own.source='tracker'
          AND own.event_id IN ('trusted:' || i.target,i.target)
          AND own.revision=CAST(json_extract(i.delta,'$.sourceRevision') AS INTEGER)
        WHERE i.p=${partition} AND i.target=${target} AND i.watermark=${watermark}
        ORDER BY own.event_id=i.target LIMIT 1)) LIMIT 1`,
  );
}

/** Whether this read of the item is the latest, and in the item's own project. */
export const currentReadMatches = (tx: Queries, input: SourcePosition) =>
  sourceEvidenceMatches(tx, input) && !readInOtherProject(tx, input);

export function matchesTrackerEvidence(
  tx: Queries,
  input: SourcePosition,
  compare: (admitted: string, current: number) => boolean,
): boolean {
  if (readInOtherProject(tx, input)) return false;
  if (sourceEvidenceMatches(tx, input)) return true;
  const current = newerTrustedWatermark(tx, input);
  if (current === undefined) return false;
  const { partition, target, watermark } = input;
  const admitted = trackerFacts(tx, partition, target, watermark)?.facts;
  return admitted !== undefined && compare(admitted, current);
}

/**
 * Whether work that has started may go on. The source must be as fully read as
 * for an offer, but a newer read of the same tracker item that states the same
 * facts, as after a comment or this attempt's own claim write, changes nothing
 * the work was admitted on. Nor does `addedLabel`, the pickup label that follows
 * a dispatch from the dashboard.
 */
export function startedEvidenceMatches(
  tx: Queries,
  input: SourcePosition,
  {
    claimed,
    addedLabel,
  }: {
    readonly claimed?: ClaimedTrackerFields | undefined;
    readonly addedLabel?: string | undefined;
  } = {},
): boolean {
  const { partition, target } = input;
  return matchesTrackerEvidence(tx, input, (admitted, current) => {
    // After a claim write, the facts of the admission are a person's undoing of it.
    const same = (latest: ReturnType<typeof trackerFacts>) =>
      latest !== undefined &&
      (claimed === undefined
        ? admitted === latest.facts
        : sameAfterClaim(admitted, latest.facts, claimed, latest.revision));
    return (
      same(trackerFacts(tx, partition, target, current)) ||
      (addedLabel !== undefined &&
        same(trackerFacts(tx, partition, target, current, addedLabel)))
    );
  });
}

/** Whether a later read of the issue found it closed. Closing an issue ends
 * the dispatch that was offered on it, however it looks when a person reopens
 * it later. Without the trusted, complete read the dispatch was admitted on,
 * no later read counts and the dispatch goes on waiting; its offer then stands
 * or falls on the source evidence alone. */
export function closedSinceDispatch(
  tx: Queries,
  { partition, target, watermark }: SourcePosition,
): boolean {
  const admitted = trackerFacts(tx, partition, target, watermark);
  if (!admitted) return false;
  return !!first(
    tx,
    sql`SELECT 1 FROM observation AS o
    WHERE o.p=${partition} AND o.source='tracker' AND o.binding=${target}
      AND o.revision>${admitted.revision} AND substr(o.event_id,1,10)<>'connector:'
      AND ${readsClosed(sql`o.details`)} LIMIT 1`,
  );
}

export type Observed = Record<string, unknown>;

export const observed = (raw: string) =>
  (parseStoredJson(raw) as { observation?: Observed } | undefined)?.observation;

export function sourceEvidenceMatches(
  tx: Queries,
  input: SourcePosition,
): boolean {
  const p = checkSourcePartition(input.partition);
  const target = identifier(input.target);
  const watermark = safeInteger(input.watermark, "source watermark", 1);
  const fence = first<{ latest: bigint }>(
    tx,
    sql`SELECT latest FROM source_fence WHERE p=${p} AND target=${target}`,
  );
  const work = first<{ applied: bigint; value_body: string }>(
    tx,
    sql`SELECT w.applied,w.value_body FROM work_input AS w
    JOIN invalidation AS confirmed ON confirmed.p=w.source_p AND confirmed.target=w.target
      AND confirmed.watermark=w.applied AND confirmed.delta=w.value_body
      AND confirmed.applied_ms IS NOT NULL
    WHERE w.p='work' AND w.source_p=${p} AND w.target=${target}`,
  );
  const body = work && decodeSourceDelta(parseStoredJson(work.value_body));
  return (
    !!fence &&
    storedInteger(fence.latest, "source_fence.latest") === watermark &&
    !!work &&
    storedInteger(work.applied, "work_input.applied") === watermark &&
    body !== undefined &&
    body.trust === "trusted" &&
    backedByTrustedObservation(tx, p, target, body) &&
    !first(
      tx,
      sql`SELECT 1 FROM invalidation WHERE p=${p} AND target=${target} AND applied_ms IS NULL LIMIT 1`,
    )
  );
}

function observationBody(input: SourceObservation): string {
  return canonicalJson({
    version: 1,
    trust: sourceTrust(input.trust),
    coverage: sourceCoverage(input.coverage),
    observation: input.observation,
  });
}

type PriorObservation = {
  revision: bigint;
  same_content: bigint;
};

/**
 * Compare an observation with the stored one at its revision. A later re-read
 * of an unchanged revision differs only in `observedAtMs`, so that field never
 * counts. For connector trust the top-level `coverage` is also left out: the
 * Hub lowers it after a dispute, while the connector's own coverage claims stay
 * inside the observation and are still compared.
 */
export function comparePriorObservation(
  tx: Queries,
  input: SourceObservation,
): "none" | "stale" | "repeat" | "conflict" {
  const {
    partition,
    target,
    entity,
    legacyEntity = entity,
  } = sourceKeys(input);
  const trust = sourceTrust(input.trust);
  const key = observationEntity(trust, entity);
  const legacyKey = observationEntity(trust, legacyEntity);
  const { sourceRevision } = input.observation;
  const body = observationBody(input);
  const leftOut =
    trust === "connector"
      ? sql`'$.observation.observedAtMs','$.coverage'`
      : sql`'$.observation.observedAtMs'`;
  const prior = first<PriorObservation>(
    tx,
    sql`SELECT revision,
      CASE WHEN json_valid(details) THEN
        json_remove(details,${leftOut}) = json_remove(${body},${leftOut})
      ELSE 0 END AS same_content
    FROM observation
    WHERE p=${partition} AND source=${input.kind} AND revision>=${sourceRevision}
      AND event_id IN (${key},${legacyKey},${entity},${legacyEntity})
      AND (event_id=${key} OR (binding=${target} AND (
        event_id=${legacyKey} OR ((event_id=${entity} OR event_id=${legacyEntity})
          AND CASE WHEN json_valid(details) THEN json_extract(details,'$.trust') END=${trust}))))
    ORDER BY revision,(event_id=${key}) DESC LIMIT 1`,
  );
  if (!prior) return "none";
  if (
    storedInteger(prior.revision, "observation.revision", 1) !== sourceRevision
  )
    return "stale";
  return prior.same_content === 1n ? "repeat" : "conflict";
}

/** Commit one observation by itself: its item, its provenance and the
 * obligation to tell the work partition. */
function commitObservation(
  tx: Queries,
  recorded: RecordedObservation,
  delta: string,
) {
  const { partition, target, input } = recorded;
  const { sourceRevision, observedAtMs } = input.observation;
  recordProvenance(tx, {
    partition,
    target,
    kind: input.kind,
    trust: input.trust,
    coverage: input.coverage,
    sourceRevision,
    observedAtMs,
    factFamilies: reportedFamilies(input),
  });
  projectObservation(tx, recorded);
  addInvalidation(tx, partition, target, delta);
}

/** `commit` settles a recorded observation in the same decision, and `count`
 * its check run. A trusted read replaces both, to commit and count several
 * answers at once. */
export function sourceOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
  commit = commitObservation,
  count = checkReported,
) {
  return {
    /** Every repository and tracker this Hub keeps, whoever reports it now. */
    sourcePartitions(): readonly string[] {
      return readQuery(() =>
        db
          .all<{ p: string }>(
            sql`SELECT p FROM partition_head WHERE kind IN ('repo','tracker') ORDER BY p`,
          )
          .map(({ p }) => storedIdentifier(p)),
      );
    },

    nextSourceInvalidation(partition: string): SourcePosition | undefined {
      const p = checkSourcePartition(partition);
      return readQuery(() => {
        const next = first<{ target: string; watermark: bigint }>(
          db,
          sql`
          SELECT target,watermark FROM invalidation WHERE p=${p} AND applied_ms IS NULL
          ORDER BY target COLLATE BINARY,watermark LIMIT 1`,
        );
        return (
          next && {
            partition: p,
            target: storedIdentifier(next.target),
            watermark: storedInteger(
              next.watermark,
              "invalidation.watermark",
              1,
            ),
          }
        );
      });
    },

    // A connector hint or webhook delivery keeps work ineligible until a
    // trusted read bound to the current watermark is committed.
    // `captureSourceTarget` takes that watermark and `recordTrustedRead`
    // refuses the read once it moved; this write alone checks no watermark.
    recordSourceObservation(input: SourceObservation) {
      const { partition, target, entity } = sourceKeys(input);
      const trust = sourceTrust(input.trust);
      const coverage = sourceCoverage(input.coverage);
      const key = observationEntity(trust, entity);
      const { sourceRevision, observedAtMs } = input.observation;
      const body = observationBody(input);
      const approval =
        input.kind === "forge" && input.observation.approvalEvidence
          ? {
              headSha: input.observation.headSha,
              baseSha: input.observation.baseSha,
              evidence: input.observation.approvalEvidence,
            }
          : undefined;
      const approvalBody =
        approval &&
        canonicalJson({
          version: 1,
          decision: approval.evidence.forgeDecision,
          coverage:
            trust === "connector" ? coverage : approval.evidence.coverage,
          baseRef: approval.evidence.baseRef,
          headSha: approval.headSha,
          baseSha: approval.baseSha,
          ...(approval.evidence.decisionChangedAtMs === undefined
            ? {}
            : {
                decisionChangedAtMs: approval.evidence.decisionChangedAtMs,
              }),
          ...(approval.evidence.requirementsDigest === undefined
            ? {}
            : {
                requirementsDigest: approval.evidence.requirementsDigest,
              }),
          reviewDigest: reviewDigest(approval.evidence.events),
        });
      const delta = {
        version: 1,
        kind: input.kind,
        entity,
        sourceRevision,
        trust,
        coverage,
      };
      return mutate(partition, [], (tx) => {
        const prior = comparePriorObservation(tx, input);
        if (prior === "conflict") return refuse("revision-conflict");
        if (prior !== "none") return unchanged;
        tx.run(sql`INSERT INTO observation (p,source,event_id,revision,binding,observed_ms,coverage,details)
          VALUES (${partition},${input.kind},${key},${sourceRevision},${target},${observedAtMs},${coverage},${body})`);
        if (input.kind === "ci") count(tx, partition, key, observedAtMs);
        if (approvalBody)
          tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${partition},'approval',${key},${sourceRevision},${target},${observedAtMs},${approvalBody})`);
        commit(tx, { partition, target, input }, canonicalJson(delta));
        return changed;
      });
    },

    recordWebhookDelivery(input: WebhookDelivery) {
      const partition = checkSourcePartition(input.partition);
      const target = identifier(input.target);
      const identity = identifier(input.authenticatedIdentity);
      if (!isSha256Digest(input.bodyDigest))
        throw new HubStorageError("invalid-input", "invalid delivery digest");
      safeInteger(input.receivedAtMs, "delivery receipt time");
      const providerDeliveryId =
        input.providerDeliveryId === undefined
          ? undefined
          : identifier(input.providerDeliveryId);
      const body = canonicalJson({
        version: 1,
        authenticatedIdentity: identity,
        bodyDigest: input.bodyDigest,
        pendingRefresh: true,
        ...(providerDeliveryId === undefined ? {} : { providerDeliveryId }),
      });
      return mutate(partition, [], (tx) => {
        const prior = first<{ binding: string; body: string }>(
          tx,
          sql`SELECT binding,body FROM event_record
          WHERE p=${partition} AND family='delivery' AND entity=${identity} AND revision=1`,
        );
        if (prior) {
          const event = decodeDelivery(prior.body);
          return prior.binding === target &&
            event.authenticatedIdentity === identity &&
            event.bodyDigest === input.bodyDigest
            ? unchanged
            : refuse("revision-conflict");
        }
        tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES (${partition},'delivery',${identity},1,${target},${input.receivedAtMs},${body})`);
        if (input.baseMove)
          invalidateBase(tx, partition, input.baseMove, input.receivedAtMs);
        if (!input.baseOnly) {
          const delta = canonicalJson({
            version: 1,
            kind: "delivery",
            entity: identity,
            ...epicWorkDelivery(tx, { partition, target }),
          });
          for (const due of [target, ...retireJudgments(tx, partition, target)])
            addInvalidation(tx, partition, due, delta);
          closingNeverRead(tx, { partition, target }, input.receivedAtMs);
        }
        return changed;
      });
    },

    applySourceInvalidation(input: SourcePosition) {
      const p = checkSourcePartition(input.partition);
      const target = identifier(input.target);
      const watermark = safeInteger(input.watermark, "source watermark", 1);
      return mutate("work", [p], (tx) => {
        const applied = appliedSource(tx, p, target)?.watermark ?? 0;
        if (applied >= watermark) return unchanged;
        if (applied > 0) {
          const confirmed = first<{ applied_ms: bigint | null }>(
            tx,
            sql`SELECT applied_ms FROM invalidation
            WHERE p=${p} AND target=${target} AND watermark=${applied}`,
          );
          // The work row holds only the latest delta, so the previous
          // watermark must be confirmed before a later one replaces it.
          if (!confirmed || confirmed.applied_ms === null)
            return refuse("stale-evidence");
        }
        const next = first<{ watermark: bigint; delta: string }>(
          tx,
          sql`SELECT watermark,delta FROM invalidation
          WHERE p=${p} AND target=${target} AND applied_ms IS NULL AND watermark>${applied}
          ORDER BY watermark LIMIT 1`,
        );
        if (
          !next ||
          storedInteger(next.watermark, "invalidation.watermark", 1) !==
            watermark ||
          watermark !== applied + 1
        )
          return refuse("stale-evidence");
        tx.run(sql`INSERT INTO work_input (p,source_p,target,applied,evidence_rev,value_body)
          VALUES ('work',${p},${target},${watermark},${watermark},${next.delta})
          ON CONFLICT(p,source_p,target) DO UPDATE SET applied=excluded.applied,evidence_rev=excluded.evidence_rev,value_body=excluded.value_body`);
        return changed;
      });
    },

    confirmSourceInvalidation(input: SourcePosition, appliedAtMs: number) {
      const p = checkSourcePartition(input.partition);
      const target = identifier(input.target);
      const watermark = safeInteger(input.watermark, "source watermark", 1);
      safeInteger(appliedAtMs, "invalidation applied time");
      return mutate(p, ["work"], (tx) => {
        const obligation = first<{ delta: string; applied_ms: bigint | null }>(
          tx,
          sql`SELECT delta,applied_ms FROM invalidation
          WHERE p=${p} AND target=${target} AND watermark=${watermark}`,
        );
        const applied = appliedSource(tx, p, target);
        if (
          obligation?.applied_ms != null &&
          applied &&
          applied.watermark > watermark
        )
          return unchanged;
        if (
          !obligation ||
          applied?.watermark !== watermark ||
          applied.delta !== obligation.delta
        )
          return refuse("stale-evidence");
        if (obligation.applied_ms !== null) return unchanged;
        tx.run(sql`UPDATE invalidation SET applied_ms=${appliedAtMs}
          WHERE p=${p} AND target=${target} AND watermark=${watermark}`);
        return changed;
      });
    },
  };
}
