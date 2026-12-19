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
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import {
  canonicalJson,
  parseStoredJson,
  repoPartition,
  trackerPartition,
} from "./records.ts";

type SourceTrust = "connector" | "trusted";
type SourceCoverage = "complete" | "partial" | "unknown";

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
}

function sourceKeys(input: SourceObservation) {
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
        entity: canonicalJson([o.provider, o.runId, o.runAttempt, o.checkName]),
      };
    }
  }
}

function addInvalidation(
  tx: Queries,
  partition: string,
  target: string,
  delta: string,
) {
  const prior = first<{ latest: bigint }>(
    tx,
    sql`SELECT latest FROM source_fence WHERE p=${partition} AND target=${target}`,
  );
  const previous = prior ? safeInteger(prior.latest, "source_fence.latest") : 0;
  const watermark = safeInteger(previous + 1, "next source watermark", 1);
  tx.run(sql`INSERT INTO source_fence (p,target,latest) VALUES (${partition},${target},${watermark})
    ON CONFLICT(p,target) DO UPDATE SET latest=excluded.latest`);
  tx.run(
    sql`INSERT INTO invalidation (p,target,watermark,delta) VALUES (${partition},${target},${watermark},${delta})`,
  );
}

function checkSourcePartition(partition: string): string {
  if (!partition.startsWith("repo:") && !partition.startsWith("tracker:"))
    throw new HubStorageError(
      "invalid-input",
      "expected a Hub source partition",
    );
  return identifier(partition);
}

function decodeDelivery(body: string) {
  const value: unknown = JSON.parse(body);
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

function appliedSource(tx: Queries, p: string, target: string) {
  const work = first<{ applied: bigint; value_body: string }>(
    tx,
    sql`SELECT applied,value_body FROM work_input
    WHERE p='work' AND source_p=${p} AND target=${target}`,
  );
  return (
    work && {
      watermark: safeInteger(work.applied, "work_input.applied"),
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
function observationEntity(trust: SourceTrust, entity: string): string {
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
    case "ci":
      return (
        isCiObservation(value) &&
        fromRepositorySource(value.sourceInstanceId) &&
        matches(
          value.sourceRevision,
          ["commit", value.headSha],
          [value.provider, value.runId, value.runAttempt, value.checkName],
        )
      );
  }
}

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
    safeInteger(fence.latest, "source_fence.latest") === watermark &&
    !!work &&
    safeInteger(work.applied, "work_input.applied") === watermark &&
    body !== undefined &&
    body.trust === "trusted" &&
    backedByTrustedObservation(tx, p, target, body) &&
    !first(
      tx,
      sql`SELECT 1 FROM invalidation WHERE p=${p} AND target=${target} AND applied_ms IS NULL LIMIT 1`,
    )
  );
}

function latestRefreshHint(tx: Queries, partition: string, target: string) {
  const hint = first<{ watermark: bigint; kind: string; entity: string }>(
    tx,
    sql`SELECT i.watermark, json_extract(i.delta,'$.kind') AS kind,
      json_extract(i.delta,'$.entity') AS entity
    FROM source_fence AS f JOIN invalidation AS i
      ON i.p=f.p AND i.target=f.target AND i.watermark=f.latest
    WHERE f.p=${partition} AND f.target=${target}
      AND CASE WHEN json_valid(i.delta) THEN
        json_extract(i.delta,'$.kind')='delivery'
        OR json_extract(i.delta,'$.trust')='connector'
      END`,
  );
  return (
    hint && {
      watermark: safeInteger(hint.watermark, "refresh hint watermark", 1),
      kind: hint.kind,
      entity: hint.entity,
    }
  );
}

export function sourceOperations(db: Queries, mutate: Mutate) {
  const refreshCaptures = new WeakMap<SourcePosition, number>();
  function matchesRefresh(
    tx: Queries,
    refresh: SourcePosition,
    observation: Pick<SourcePosition, "partition" | "target"> & {
      entity: string;
      kind: SourceObservation["kind"];
      trust: string;
      observedAtMs: number;
    },
  ) {
    const { partition, target, kind, entity, trust, observedAtMs } =
      observation;
    const capturedAt = refreshCaptures.get(refresh);
    if (
      capturedAt === undefined ||
      observedAtMs <= capturedAt ||
      trust !== "trusted" ||
      refresh.partition !== partition ||
      refresh.target !== target
    )
      return false;
    const hint = latestRefreshHint(tx, partition, target);
    return (
      hint?.watermark === refresh.watermark &&
      (hint.kind === "delivery" ||
        (hint.kind === kind && hint.entity === entity))
    );
  }
  return {
    nextSourceInvalidation(partition: string): SourcePosition | undefined {
      const p = checkSourcePartition(partition);
      const next = first<{ target: string; watermark: bigint }>(
        db,
        sql`
        SELECT target,watermark FROM invalidation WHERE p=${p} AND applied_ms IS NULL
        ORDER BY target COLLATE BINARY,watermark LIMIT 1`,
      );
      return (
        next && {
          partition: p,
          target: identifier(next.target),
          watermark: safeInteger(next.watermark, "invalidation.watermark", 1),
        }
      );
    },

    // Capture before reading and pass the same object back to this adapter.
    pendingSourceRefresh(
      binding: Pick<SourcePosition, "partition" | "target">,
    ): SourcePosition | undefined {
      const partition = checkSourcePartition(binding.partition);
      const target = identifier(binding.target);
      const hint = latestRefreshHint(db, partition, target);
      if (!hint) return undefined;
      const position = Object.freeze({
        partition,
        target,
        watermark: hint.watermark,
      });
      refreshCaptures.set(position, Temporal.Now.instant().epochMilliseconds);
      return position;
    },

    recordSourceObservation(
      input: SourceObservation,
      refresh?: SourcePosition,
    ) {
      const { partition, target, entity } = sourceKeys(input);
      const trust = sourceTrust(input.trust);
      const coverage = sourceCoverage(input.coverage);
      const key = observationEntity(trust, entity);
      const { sourceRevision, observedAtMs } = input.observation;
      const body = canonicalJson({
        version: 1,
        trust,
        coverage,
        observation: input.observation,
      });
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
          coverage: approval.evidence.coverage,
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
          events: approval.evidence.events,
        });
      const delta = {
        version: 1,
        kind: input.kind,
        entity,
        sourceRevision,
        trust,
        coverage,
      };
      type PriorObservation = {
        revision: bigint;
        details: string;
        same_content: bigint;
        observed_ms: bigint;
      };
      function recordRepeat(tx: Queries, prior: PriorObservation) {
        if (
          safeInteger(prior.revision, "observation.revision", 1) !==
          sourceRevision
        )
          return unchanged;
        if (trust !== "trusted" || prior.same_content !== 1n)
          return prior.details === body
            ? unchanged
            : refuse("revision-conflict");
        if (!refresh) return unchanged;
        if (
          observedAtMs <=
          safeInteger(prior.observed_ms, "observation.observed_ms")
        )
          return refuse("stale-evidence");
        addInvalidation(
          tx,
          partition,
          target,
          canonicalJson({ ...delta, observedAtMs }),
        );
        return changed;
      }
      return mutate(partition, [], (tx) => {
        if (
          refresh &&
          !matchesRefresh(tx, refresh, {
            partition,
            target,
            ...delta,
            observedAtMs,
          })
        )
          return refuse("stale-evidence");
        const prior = first<PriorObservation>(
          tx,
          sql`SELECT revision,details,observed_ms,
            CASE WHEN json_valid(details) THEN
              json_remove(details,'$.observation.observedAtMs') =
              json_remove(${body},'$.observation.observedAtMs')
            ELSE 0 END AS same_content
          FROM observation
          WHERE p=${partition} AND source=${input.kind} AND revision>=${sourceRevision}
            AND (event_id=${key} OR (event_id=${entity}
              AND CASE WHEN json_valid(details) THEN json_extract(details,'$.trust') END=${trust}))
          ORDER BY revision,(event_id=${key}) DESC LIMIT 1`,
        );
        if (prior) return recordRepeat(tx, prior);
        tx.run(sql`INSERT INTO observation (p,source,event_id,revision,binding,observed_ms,coverage,details)
          VALUES (${partition},${input.kind},${key},${sourceRevision},${target},${observedAtMs},${coverage},${body})`);
        if (approvalBody)
          tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${partition},'approval',${key},${sourceRevision},${target},${observedAtMs},${approvalBody})`);
        addInvalidation(tx, partition, target, canonicalJson(delta));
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
        addInvalidation(
          tx,
          partition,
          target,
          canonicalJson({ version: 1, kind: "delivery", entity: identity }),
        );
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
          safeInteger(next.watermark, "invalidation.watermark", 1) !==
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
