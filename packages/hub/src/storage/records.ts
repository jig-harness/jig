import { sql } from "drizzle-orm/sql";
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

/** The operation and subject a durable decision binds, kept in its recovery
 * entry so replay can check a cross-partition change against that decision. */
export interface DecisionBinding {
  readonly operation: string;
  readonly subject: string;
}

/** Encode only JSON data, sorting object keys by code unit for a stable body. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "string" && value.isWellFormed())
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value))
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort((a, b) => (a < b ? -1 : Number(a > b)))
      .map((key) => `${canonicalJson(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new HubStorageError("invalid-input", "invalid Hub JSON value");
}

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

/** Effects that still hold a restored Hub in quarantine. */
export const outstandingEffect = sql.raw(
  `p='work' AND (status IN ('possibly-started','possibly-sent','running')
    OR (status='escalated' AND escalation_cause='host-revoked'))`,
);

export interface QuarantineState {
  readonly active: boolean;
  /** The deadline, or null once it has passed. An active quarantine without
   * one waits for the disposition of a restored effect. */
  readonly endsAtMs: number | null;
}

/** Admissions reopen when the deadline has passed and every restored effect
 * is settled or escalated by a host. Revocation keeps the hold until an
 * administrator resolves even an unconsumed reservation. Admission stops
 * during quarantine, so earlier effects can be identified by consumption
 * before the deadline or, for reservations, expiry by the deadline. */
export function quarantineState(db: Queries, nowMs: number): QuarantineState {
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
      WHERE ${outstandingEffect} AND (consumed_ms<${until} OR (consumed_ms IS NULL AND expires_ms<=${until})) LIMIT 1`,
  );
  return { active: restored !== undefined, endsAtMs: null };
}

export function quarantined(db: Queries, nowMs: number): boolean {
  return quarantineState(db, nowMs).active;
}
