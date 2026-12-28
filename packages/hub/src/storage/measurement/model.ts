// Scope: what counts as measured evidence. A stored row names its kind by its
// source and event, and this is the decoded row that every other step reads.
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "../connection.ts";
import { digestBytes } from "../../recovery-log/integrity.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";

export type Fields = Readonly<Record<string, unknown>>;

const SOURCE_KINDS = {
  "tracker-history": "delivery",
  "forge-history": "review",
  "forge-landed": "merge",
  "forge-finding": "finding",
  "forge-thread": "thread",
  ci: "check",
  // The whole report of an item or review page. Never counted into totals.
  "forge-review-page": "report",
  tracker: "report",
  forge: "report",
} as const;

/** What a host reports about its work, by the first part of the event. */
const WORK_KINDS = {
  result: "run",
  check: "receipt",
  charge: "claim",
  response: "response",
} as const;

export type EvidenceKind =
  | (typeof SOURCE_KINDS)[keyof typeof SOURCE_KINDS]
  | (typeof WORK_KINDS)[keyof typeof WORK_KINDS];

/** The kinds that have totals. A confirmed charge counts twice, on the day it
 * was made and on the day its work merged, and each has totals of its own. */
export type MeasuredKind =
  | Exclude<EvidenceKind, "report">
  | "charge"
  | "merged";

/** Every measure, with the kind of evidence it counts. */
export const MEASURES = {
  reports: "run",
  "attempt-duration-ms": "run",
  "input-tokens": "run",
  "output-tokens": "run",
  "cache-read-tokens": "run",
  "cache-write-tokens": "run",
  "reasoning-tokens": "run",
  "applied-bundles": "run",
  "learning-signals": "run",
  "verification-receipts": "receipt",
  "reported-spend": "claim",
  "response-proposals": "response",
  "workflow-transitions": "delivery",
  "required-pulls": "delivery",
  "review-events": "review",
  merges: "merge",
  "cycle-time-ms": "merge",
  "check-runs": "check",
  "summary-findings": "finding",
  "review-threads": "thread",
  "confirmed-spend": "charge",
  "merged-spend": "merged",
} as const satisfies Readonly<Record<string, MeasuredKind>>;
export type Measure = keyof typeof MEASURES;

function named<Kinds extends object>(kinds: Kinds, name: unknown) {
  return typeof name === "string" && Object.hasOwn(kinds, name)
    ? kinds[name as keyof Kinds]
    : undefined;
}

export function kindOf(
  source: string,
  eventId: string,
): EvidenceKind | undefined {
  const known = named(SOURCE_KINDS, source);
  if (known) return known;
  const event = parseStoredJson(eventId);
  return Array.isArray(event) ? named(WORK_KINDS, event[0]) : undefined;
}

export interface Evidence {
  readonly kind: EvidenceKind;
  readonly partition: string;
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
  readonly binding: string;
  /** When it happened, or null when the source does not say. */
  readonly occurredAtMs: number | null;
  /** When the Hub learned of it. */
  readonly observedAtMs: number;
  readonly coverage: string;
  readonly workId: string | null;
  readonly attempt: number | null;
  /** The lease generation that produced this evidence, when it has one. */
  readonly generation: number | null;
  readonly hostId: string | null;
  readonly runId: string | null;
  readonly parentRunId: string | null;
  readonly externalActorId: string | null;
  readonly principalId: string | null;
  /** The repositories it tells something about, as a fact about work had them
   * when it was recorded. Null when the row does not say. */
  readonly boundary: readonly string[] | null;
  readonly details: Fields;
}

/** The time that decides which day a fact is counted on. */
export const countedAt = ({
  occurredAtMs,
  observedAtMs,
}: Pick<Evidence, "occurredAtMs" | "observedAtMs">) =>
  occurredAtMs ?? observedAtMs;

/** The same time in SQL, for a row named `o`. The index is on this expression. */
export const countedSql = sql.raw("COALESCE(o.occurred_ms,o.observed_ms)");

/** The order in which evidence is counted, page by page. */
export const countedOrder = sql.raw(
  "ORDER BY COALESCE(o.occurred_ms,o.observed_ms),o.source,o.event_id,o.revision",
);

/** True for the newest row `o` of a fact. The reports of one attempt share an
 * event, and each run among them is a fact of its own. */
export const newestSql = sql.raw(`NOT EXISTS (SELECT 1 FROM observation AS n
  WHERE n.p=o.p AND n.source=o.source AND n.event_id=o.event_id
    AND n.run_id IS o.run_id AND n.revision>o.revision)`);

interface StoredRow {
  readonly p: string;
  readonly source: string;
  readonly event_id: string;
  readonly revision: bigint;
  readonly binding: string;
  readonly occurred_ms: bigint | null;
  readonly observed_ms: bigint;
  readonly coverage: string;
  readonly work_id: string | null;
  readonly attempt_no: bigint | null;
  readonly generation: bigint | null;
  readonly host_id: string | null;
  readonly run_id: string | null;
  readonly parent_id: string | null;
  readonly external_actor_id: string | null;
  readonly principal_id: string | null;
  readonly boundary: string | null;
  readonly details: string;
}

export function fields(value: unknown): Fields | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

export const whole = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

export const nonNegative = (value: unknown) => {
  const n = whole(value);
  return n !== null && n >= 0 ? n : null;
};

const optionalInteger = (value: bigint | null, field: string) =>
  value === null ? null : storedInteger(value, field);

/** The repositories a row was recorded for, or null when it names none. */
export function storedBoundary(value: string | null): readonly string[] | null {
  if (value === null) return null;
  const names = parseStoredJson(value);
  if (
    !Array.isArray(names) ||
    !names.every((name: unknown) => typeof name === "string")
  )
    throw new HubStorageError("invalid-database", "invalid stored boundary");
  return names;
}

function decode(row: StoredRow): Evidence[] {
  const kind = kindOf(row.source, row.event_id);
  if (!kind) return [];
  const details = fields(parseStoredJson(row.details));
  if (!details)
    throw new HubStorageError("invalid-database", "invalid stored evidence");
  return [
    {
      kind,
      partition: row.p,
      source: row.source,
      eventId: row.event_id,
      revision: storedInteger(row.revision, "observation.revision", 1),
      binding: row.binding,
      occurredAtMs: optionalInteger(row.occurred_ms, "observation.occurred_ms"),
      observedAtMs: storedInteger(row.observed_ms, "observation.observed_ms"),
      coverage: row.coverage,
      workId: row.work_id,
      attempt: optionalInteger(row.attempt_no, "observation.attempt_no"),
      generation: optionalInteger(row.generation, "observation.generation"),
      hostId: row.host_id,
      runId: row.run_id,
      parentRunId: row.parent_id,
      externalActorId: row.external_actor_id,
      principalId: row.principal_id,
      boundary: storedBoundary(row.boundary),
      details,
    },
  ];
}

/** Stored evidence that matches a condition on the row `o`. */
export function readEvidence(
  tx: Queries,
  where: SQL,
  from = sql`observation AS o`,
): Evidence[] {
  return tx
    .all<StoredRow>(
      sql`SELECT o.p,o.source,o.event_id,o.revision,o.binding,o.occurred_ms,o.observed_ms,o.coverage,
        o.work_id,o.attempt_no,o.generation,o.host_id,o.run_id,o.parent_id,o.external_actor_id,o.principal_id,o.boundary,o.details
      FROM ${from} WHERE ${where}`,
    )
    .flatMap(decode);
}

export const digestOf = (value: unknown) =>
  digestBytes(new TextEncoder().encode(canonicalJson(value)));

/** Who recorded a fact and what it says, without when the Hub learned of it.
 * Two statements with the same digest say the same thing. */
export function contentDigest(
  fact: Pick<
    Evidence,
    "binding" | "occurredAtMs" | "externalActorId" | "details"
  >,
): string {
  const { disputedBy: _other, ...said } = fact.details;
  return digestOf([
    fact.binding,
    fact.occurredAtMs,
    fact.externalActorId,
    said,
  ]);
}

const rowChanges = (tx: Queries) =>
  first<{ n: bigint }>(tx, sql`SELECT total_changes() AS n`)?.n ?? 0n;

/** Run a decision and say whether it wrote anything, which an empty redo entry
 * must not claim. */
export function wrote(tx: Queries, decide: () => void): boolean {
  const before = rowChanges(tx);
  decide();
  return rowChanges(tx) !== before;
}
