import { canonicalText, NotCanonicalError } from "@jig/protocol/effect-journal";
import { type SQL, sql } from "drizzle-orm/sql";
import { addedPartitionKind } from "../recovery-log/integrity.ts";
import {
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { pastDamage, sharedRead } from "./past-damage.ts";

/** The stable text of JSON data. Anything else is the caller's mistake. */
export function canonicalJson(value: unknown): string {
  try {
    return canonicalText(value);
  } catch (error) {
    if (error instanceof NotCanonicalError)
      throw new HubStorageError("invalid-input", "invalid Hub JSON value");
    throw error;
  }
}

/** Whether a key starts with `prefix`, as the range that the key's index can
 * search. A function of the key would read every row. */
export const startsWith = (column: string, prefix: string) =>
  sql`(${sql.raw(column)}>=${prefix} AND ${sql.raw(column)}<${`${prefix}\u{10ffff}`})`;

/** A stored document for a question over the records of many items: none where
 * its text is no JSON, so one damaged record leads to nothing and ends no other
 * item's answer. What decides about an item reads the record itself. */
export const jsonOrNone = (body: SQL) =>
  sql`CASE WHEN json_valid(${body}) THEN ${body} END`;

export function parseStoredJson(body: string | undefined): unknown {
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function hostPartition(hostId: string): string {
  return `host:${identifier(hostId)}`;
}

export function repoPartition(
  sourceInstanceId: string,
  repository: string,
): string {
  return `repo:${canonicalJson([identifier(sourceInstanceId), identifier(repository)])}`;
}

export function trackerPartition(sourceInstanceId: string): string {
  return `tracker:${identifier(sourceInstanceId)}`;
}

export function isSourcePartition(value: unknown): value is string {
  if (!isIdentifier(value)) return false;
  const kind = addedPartitionKind(value);
  return kind === "repo" || kind === "tracker";
}

export interface CheckedHost {
  readonly hostId: string;
  readonly boot: string;
  readonly grantRevision: number;
  readonly nowMs: number;
}

/** A caller can wait for the writer, so its decision reads the Hub clock after
 * taking the lock. An adapter that never waits keeps its caller's time. */
export function decidedNow<Input extends { readonly nowMs: number }>(
  input: Input,
  now: (() => number) | undefined,
): Input {
  return now ? { ...input, nowMs: safeInteger(now(), "Hub clock") } : input;
}

export function hostGrantMatches(
  db: Queries,
  partition: string,
  host: CheckedHost,
): boolean {
  const { hostId, boot, grantRevision, nowMs } = host;
  const rows = db.all<{
    grant_rev: bigint;
    expires_ms: bigint;
    incarnation: string | null;
    scope_digest: string;
    enabled: bigint;
  }>(
    sql`SELECT grant_rev,expires_ms,incarnation,scope_digest,enabled FROM access_revision
      WHERE p IN ('directory',${partition}) AND subject=${identifier(hostId)}`,
  );
  identifier(boot);
  safeInteger(grantRevision, "grant revision", 1);
  safeInteger(nowMs, "nowMs");
  return (
    rows.length === 2 &&
    rows[0]?.scope_digest === rows[1]?.scope_digest &&
    rows.every(
      (row) =>
        row.enabled === 1n &&
        row.incarnation === boot &&
        storedInteger(row.grant_rev, "access_revision.grant_rev", 1) ===
          grantRevision &&
        storedInteger(row.expires_ms, "access_revision.expires_ms") > nowMs,
    )
  );
}

/** The payload of an offer `o`, for a condition that asks about one work
 * item. PostgreSQL may try such a condition on every offer before it joins them
 * to the work, and the damaged offer of another item isn't this one's. With
 * `isPast`, a damaged one holds nothing. */
export const offerPayloadOf = (workId: string | SQL, isPast = false) =>
  sql`CASE WHEN o.work_id=${workId}${isPast ? sql` AND json_valid(o.payload)` : sql``} THEN o.payload END`;

/** An effect that its host may still settle, or never began. */
export const OPEN_EFFECT = [
  "reserved",
  "possibly-started",
  "possibly-sent",
  "running",
] as const;

/** Why an effect waits for the owner when its host was revoked. A host states
 * none of its own reasons this way. */
const HOST_REVOKED = "host-revoked";

/** What the Hub keeps of an effect that a revocation escalates. */
export const revokedEvidence = (evidence: string) =>
  canonicalJson({
    ...(parseStoredJson(evidence) as Readonly<Record<string, unknown>>),
    reason: HOST_REVOKED,
  });

/** A consumed effect that nobody has settled or escalated, or whose host was
 * revoked and whose outcome the owner has not decided. The status constraint
 * lets SQLite seek by partition and status in `expiry_due`. */
export const outstandingEffect = sql.raw(
  `p='work' AND consumed_ms IS NOT NULL AND status IN ('possibly-started','possibly-sent','running','escalated')
    AND (status<>'escalated' OR json_extract(evidence,'$.reason')='${HOST_REVOKED}')`,
);

/** The same past damaged records, where evidence that can't be read decides
 * nothing: its effect is outstanding still. */
const outstandingPastDamage = sql.raw(
  `p='work' AND consumed_ms IS NOT NULL AND status IN ('possibly-started','possibly-sent','running','escalated')
    AND CASE WHEN status<>'escalated' OR NOT json_valid(evidence) THEN TRUE
      ELSE json_extract(evidence,'$.reason')='${HOST_REVOKED}' END`,
);

export interface QuarantineState {
  readonly active: boolean;
  /** The deadline, or null once it has passed. An active quarantine without
   * one waits for the disposition of a restored effect. */
  readonly endsAtMs: number | null;
}

/** Admissions reopen when the deadline has passed and every restored effect
 * is settled, escalated by its host or, after a revocation, decided by the
 * owner. Nothing is consumed during a quarantine, so the
 * consumption time tells a restored effect from one admitted after reopening.
 * A reservation left unconsumed has expired by the deadline.
 *
 * This is a question about the whole Hub, also where the read of one item asks
 * it, so no answer to it is the damage of that item. */
export const quarantineState = (db: Queries, nowMs: number): QuarantineState =>
  sharedRead(db, () => readQuarantine(db, nowMs));

function readQuarantine(db: Queries, nowMs: number): QuarantineState {
  const root = first<{ quarantine_until: bigint }>(
    db,
    sql`SELECT quarantine_until FROM instance_root WHERE singleton=1`,
  );
  if (!root) return { active: true, endsAtMs: null };
  const until = storedInteger(
    root.quarantine_until,
    "instance_root.quarantine_until",
  );
  if (until > nowMs) return { active: true, endsAtMs: until };
  const restored = first<{ found: bigint }>(
    db,
    sql`SELECT 1 AS found FROM effect
      WHERE ${pastDamage(db) ? outstandingPastDamage : outstandingEffect}
        AND consumed_ms<${until} LIMIT 1`,
  );
  return { active: restored !== undefined, endsAtMs: null };
}

export function quarantined(db: Queries, nowMs: number): boolean {
  return quarantineState(db, nowMs).active;
}
