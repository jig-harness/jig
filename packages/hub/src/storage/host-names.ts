// Scope: settling and validating host display names without upkeep.
// Names are independent of host IDs and network addresses, unique across
// active enrollments and open approvals, and pool numbers are never reused.
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import {
  insertEvent,
  latestEvent,
  openJoins,
  readEnrollment,
  readEnrollments,
  type StoredEnrollment,
  type StoredJoin,
} from "./enrollment-records.ts";

// 32 unambiguous lowercase letters and digits so each random byte is uniform.
const NAME_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
const MAX_NAME_LENGTH = 128;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCALHOST = /^(?:localhost[46]?(?:\..+)?|ip6-localhost|ip6-loopback)$/;
const IPV4_LABEL =
  /^(?:[a-z][a-z0-9]{0,15}[-_.])?(\d{1,3})([-_.])(\d{1,3})\2(\d{1,3})\2(\d{1,3})(?:[-_.][a-z0-9._-]*)?$/;
const POOL_PATTERN = /^([^#]+)#$/;

export function cleanHostName(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}

function validOctets(parts: readonly string[]): boolean {
  return (
    parts.length === 4 &&
    parts.every((part) => {
      const value = Number(part);
      return Number.isInteger(value) && value >= 0 && value <= 255;
    })
  );
}

/** Whether a label is an IP address or derived from one (for example
 * `ip-10-0-1-2.ec2.internal` or `ec2-198-51-100-1.compute-1.amazonaws.com`). */
export function isAddressHostName(name: string): boolean {
  const lowered = name.toLowerCase().replace(/\.$/, "");
  const unbracketed = lowered.replace(/^\[|\]$/g, "");
  if (isIP(unbracketed) !== 0) return true;
  const segments = lowered.split(".");
  if (segments.length >= 4 && isIP(segments.slice(0, 4).join(".")) === 4)
    return true;
  const firstLabel = segments[0] ?? "";
  const v4 = IPV4_LABEL.exec(firstLabel);
  if (v4 && validOctets([v4[1] ?? "", v4[3] ?? "", v4[4] ?? "", v4[5] ?? ""]))
    return true;
  const v6Candidate = firstLabel
    .replace(/^(?:ipv?6|ip)-/, "")
    .replaceAll("-", ":");
  return v6Candidate.includes(":") && isIP(v6Candidate) === 6;
}

/** Whether a join suggestion carries no useful human name. */
function isMeaninglessHostName(name: string): boolean {
  const length = Array.from(name).length;
  if (length === 0 || length > MAX_NAME_LENGTH) return true;
  const lowered = name.toLowerCase().replace(/\.$/, "");
  return (
    LOCALHOST.test(lowered) ||
    CONTAINER_ID.test(lowered) ||
    UUID.test(lowered) ||
    isAddressHostName(lowered)
  );
}

/** A display label safe to show on a work record (never empty or an address). */
export function safeDisplayLabel(raw: string): string | undefined {
  const cleaned = cleanHostName(raw);
  if (
    !cleaned ||
    Array.from(cleaned).length > MAX_NAME_LENGTH ||
    isAddressHostName(cleaned)
  )
    return undefined;
  return cleaned;
}

function poolPrefixOf(name: string): string | undefined {
  const match = POOL_PATTERN.exec(name);
  const prefix = match?.[1];
  return prefix && /[a-z0-9]/i.test(prefix) ? prefix : undefined;
}

export function generatedHostName(
  random: (bytes: number) => Uint8Array = (bytes) => randomBytes(bytes),
): string {
  const suffix = Array.from(
    random(4),
    (byte) => NAME_CHARS[byte % NAME_CHARS.length],
  ).join("");
  return `host-${suffix}`;
}

export function currentHostLabel(
  tx: Queries,
  enrollment: Pick<StoredEnrollment, "hostId" | "label">,
): string {
  return (
    latestEvent<{ version: 1; label: string }>(
      tx,
      "host-label",
      enrollment.hostId,
    )?.record.label ?? enrollment.label
  );
}

/** Lowercased names held by active hosts or open approved joins. */
export function takenHostNames(
  tx: Queries,
  recoveryEpoch: number,
  nowMs: number,
  excludeHostId?: string,
): Set<string> {
  const taken = new Set<string>();
  for (const enrollment of readEnrollments(tx)) {
    if (enrollment.status !== "active" || enrollment.hostId === excludeHostId)
      continue;
    const name = cleanHostName(currentHostLabel(tx, enrollment));
    if (name) taken.add(name.toLowerCase());
  }
  for (const join of openJoins(tx, recoveryEpoch, nowMs)) {
    if (
      join.status !== "approved" ||
      !join.approval ||
      join.approval.hostId === excludeHostId
    )
      continue;
    const name = cleanHostName(join.approval.label ?? join.label);
    if (name) taken.add(name.toLowerCase());
  }
  return taken;
}

function priorByKey(
  tx: Queries,
  keyFingerprint: string,
): StoredEnrollment | undefined {
  const row = first<{ entity: string }>(
    tx,
    sql`SELECT e.entity FROM event_record AS e
      WHERE e.p='directory' AND e.family='enrollment'
        AND e.revision=(SELECT max(revision) FROM event_record
          WHERE p='directory' AND family='enrollment' AND entity=e.entity)
        AND json_extract(e.body,'$.keyFingerprint')=${keyFingerprint}
      ORDER BY e.occurred_ms DESC,e.revision DESC LIMIT 1`,
  );
  return row ? readEnrollment(tx, row.entity) : undefined;
}

function reusablePriorName(
  tx: Queries,
  join: StoredJoin,
  rejoinHostId: string | undefined,
  taken: ReadonlySet<string>,
): string | undefined {
  const prior = rejoinHostId
    ? readEnrollment(tx, rejoinHostId)
    : priorByKey(tx, join.keyFingerprint);
  if (!prior) return undefined;
  const candidate = cleanHostName(currentHostLabel(tx, prior));
  if (
    !candidate ||
    isMeaninglessHostName(candidate) ||
    poolPrefixOf(candidate) ||
    taken.has(candidate.toLowerCase())
  )
    return undefined;
  return candidate;
}

function nextPoolName(
  tx: Queries,
  prefix: string,
  taken: ReadonlySet<string>,
  nowMs: number,
): string | undefined {
  const poolKey = prefix.toLowerCase();
  const prior = latestEvent<{ version: 1; last: number }>(
    tx,
    "host-name-pool",
    poolKey,
  );
  let next = (prior?.record.last ?? 0) + 1;
  while (taken.has(`${prefix}${next}`.toLowerCase())) next += 1;
  const candidate = `${prefix}${next}`;
  if (
    Array.from(candidate).length > MAX_NAME_LENGTH ||
    isMeaninglessHostName(candidate)
  )
    return undefined;
  insertEvent(
    tx,
    "host-name-pool",
    poolKey,
    (prior?.revision ?? 0) + 1,
    poolKey,
    nowMs,
    { version: 1, last: next },
  );
  return candidate;
}

function nextGeneratedName(
  taken: ReadonlySet<string>,
  generateLabel?: () => string,
): string | undefined {
  for (let draw = 0; draw < 64; draw += 1) {
    const candidate = generateLabel ? generateLabel() : generatedHostName();
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  for (let draw = 0; draw < 64; draw += 1) {
    const fallback = `${generatedHostName()}${generatedHostName().slice(5)}`;
    if (!taken.has(fallback.toLowerCase())) return fallback;
  }
  return undefined;
}

export function settleApprovedHostName(
  tx: Queries,
  options: {
    readonly join: StoredJoin;
    readonly rejoinHostId?: string | undefined;
    readonly recoveryEpoch: number;
    readonly nowMs: number;
    readonly generateLabel?: (() => string) | undefined;
  },
): string | undefined {
  const { join, rejoinHostId, recoveryEpoch, nowMs, generateLabel } = options;
  const taken = takenHostNames(tx, recoveryEpoch, nowMs, rejoinHostId);
  const reused = reusablePriorName(tx, join, rejoinHostId, taken);
  if (reused) return reused;

  const requested = cleanHostName(join.label);
  const poolPrefix = poolPrefixOf(requested);
  if (poolPrefix) {
    const pooled = nextPoolName(tx, poolPrefix, taken, nowMs);
    if (pooled) return pooled;
  } else if (
    requested &&
    !isMeaninglessHostName(requested) &&
    !taken.has(requested.toLowerCase())
  ) {
    return requested;
  }
  return nextGeneratedName(taken, generateLabel);
}
