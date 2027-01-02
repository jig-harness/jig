// Scope: versioned event_record entries of the source partitions, and of the
// outbound calls and answers to reviews in the work partition. Each family is
// registered in design/hub-storage/families.ts and keeps one counter per
// entity, so the highest revision is the current entry.
import { decoded, eventKey, itemFacts } from "./item-facts.ts";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type {
  SourceCoverage,
  SourceTarget,
  SourceTrust,
} from "./source-model.ts";

export type SourceEventFamily =
  | "base-move"
  | "mergeability-attempt"
  | "readiness-attempt"
  | "publisher-base-move"
  | "connector-hint"
  | "connector-dispute"
  | "trusted-confirmation"
  | "coverage-gap"
  | "closing-unread"
  | "pull-readiness"
  | "repair-place-wait"
  | "round-standing-wait"
  | "round-held-back"
  | "reviewer-health"
  | "pull-settlement"
  | "pull-takeover"
  | "awaited-issue"
  | "merge-author-policy"
  | "owner-priorities"
  | "inbox-message"
  | "link"
  | "inventory-scan"
  | "inventory-page"
  | "linear-listing"
  | "inventory-deletion"
  | "breaker"
  | "outbound-budget"
  | "topic-event"
  | typeof PLACE_WAIT
  | typeof ENDED_WAIT
  | typeof REVIEW_ANSWERS;

/** Since when work waits for a host with room. */
export const PLACE_WAIT = "place-wait";

/** What the Hub keeps for 180 days, beside what it keeps of claims and runs. */
export const ENDED_WAIT = "ended-wait";
export const REVIEW_ANSWERS = "review-answers";

export interface SourceEvent {
  readonly revision: number;
  readonly occurredAtMs: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface StoredEvent {
  readonly revision: bigint;
  readonly occurred_ms: bigint;
  readonly body: string;
}

/** Decode a body this module wrote. Anything else is a damaged record. */
export function eventBody(body: string): Readonly<Record<string, unknown>> {
  const value = parseStoredJson(body);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HubStorageError("invalid-database", "invalid stored Hub event");
  const record = value as Record<string, unknown>;
  if (record.version !== 1)
    throw new HubStorageError(
      "invalid-database",
      "unsupported stored Hub event version",
    );
  return record;
}

export function decodeEvent(row: StoredEvent): SourceEvent {
  return {
    revision: storedInteger(row.revision, "event_record.revision", 1),
    occurredAtMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
    body: eventBody(row.body),
  };
}

export function latestEvent(
  db: Queries,
  partition: string,
  family: SourceEventFamily,
  entity: string,
): SourceEvent | undefined {
  const known = itemFacts(db)?.events.get(eventKey(partition, family, entity));
  if (known !== undefined)
    return known ? decoded(known, decodeEvent) : undefined;
  const row = first<StoredEvent>(
    db,
    sql`SELECT revision,occurred_ms,body FROM event_record
      WHERE p=${partition} AND family=${family} AND entity=${entity}
      ORDER BY revision DESC LIMIT 1`,
  );
  return row && decodeEvent(row);
}

/** Append the next revision of one entity. */
export function appendEvent(
  db: Queries,
  event: {
    readonly partition: string;
    readonly family: SourceEventFamily;
    readonly entity: string;
    readonly binding: string;
    readonly occurredAtMs: number;
    readonly body: Readonly<Record<string, unknown>>;
  },
): void {
  const { partition, family, entity, binding, occurredAtMs } = event;
  const body = canonicalJson({ ...event.body, version: 1 });
  db.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
    VALUES (${partition},${family},${entity},
      (SELECT COALESCE(MAX(revision),0)+1 FROM event_record
        WHERE p=${partition} AND family=${family} AND entity=${entity}),
      ${binding},${occurredAtMs},${body})`);
}

/** The partition sequence the current decision will commit as. Every row it
 * writes carries it, so a scan baseline compares with every row. */
export function decidingRevision(db: Queries, partition: string): number {
  const head = first<{ applied_seq: bigint }>(
    db,
    sql`SELECT applied_seq FROM partition_head WHERE p=${partition}`,
  );
  return storedInteger(
    storedInteger(head?.applied_seq, "partition_head.applied_seq") + 1,
    "next evidence revision",
    1,
  );
}

/** Who stated which fact families of a target, at which source revision. */
export interface Provenance extends SourceTarget {
  readonly kind: "tracker" | "forge" | "ci";
  readonly trust: SourceTrust;
  readonly coverage: SourceCoverage;
  readonly sourceRevision: number;
  readonly observedAtMs: number;
  readonly factFamilies: readonly string[];
}

/** Unconfirmed hints and trusted confirmations never share a family. */
export function recordProvenance(
  tx: Queries,
  stated: Provenance,
  read?: {
    readonly sourceUpdatedAtMs: number;
    readonly capturedWatermark: number;
  },
): void {
  const { partition, target, kind, sourceRevision, coverage } = stated;
  appendEvent(tx, {
    partition,
    family:
      stated.trust === "trusted" ? "trusted-confirmation" : "connector-hint",
    entity: target,
    binding: target,
    occurredAtMs: stated.observedAtMs,
    body: {
      kind,
      sourceRevision,
      coverage,
      factFamilies: stated.factFamilies,
      evidenceRevision: decidingRevision(tx, partition),
      ...read,
    },
  });
}

/** The newest confirmation of a target that came from a read. A read is refused
 * when the source answered later before, and takes a revision above every one
 * given out, so this one holds the highest of both. An observation that came
 * without a read names no time of the source and has no part in this. */
export const newestRead = ({ partition, target }: SourceTarget, columns: SQL) =>
  sql`SELECT ${columns} FROM event_record
    WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}
      AND json_extract(body,'$.sourceUpdatedAtMs') IS NOT NULL
    ORDER BY revision DESC LIMIT 1`;

/** When the source last changed the target, as the newest read says. */
export function newestReadAt(db: Queries, target: SourceTarget): number {
  const at = sql`json_extract(body,'$.sourceUpdatedAtMs') AS at`;
  const row = first<{ at: bigint }>(db, newestRead(target, at));
  return row ? Number(row.at) : -Infinity;
}

/** The confirmation of a target that carries its highest source revision. It
 * also stands for an answer that left no observation, such as no checks. */
export function newestConfirmation(
  db: Queries,
  { partition, target }: SourceTarget,
): SourceEvent | undefined {
  const row = first<StoredEvent>(
    db,
    sql`SELECT revision,occurred_ms,body FROM event_record
      WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}
      ORDER BY json_extract(body,'$.sourceRevision') DESC,revision DESC LIMIT 1`,
  );
  return row && decodeEvent(row);
}
