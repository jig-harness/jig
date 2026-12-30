// Scope: Hub-local random person numbers for topics, decisions, tasks and the
// shelf (#5702). Each person is bound directly to a fresh `person:<32-hex>`,
// 128 random bits from the operating system, stored only in erasable
// `recovery_evidence` outside `recovery_entry` (zero permanent-log entries). No
// pool of numbers waits for reuse, and no list of given numbers is kept: that a
// number whose joining entry is missing is not drawn again rests on its 128
// random bits alone.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../core/source-bindings/checkpoint.ts";
import { digestBytes, failure, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFailureCode,
  RecoveryFence,
  RecoveryResult,
} from "../recovery-log/port.ts";
import {
  type Decision,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
} from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryEvidenceStore, RecoveryPurge } from "./recovered.ts";
import { BEFORE_TOPICS, migrations } from "./schema.ts";
import {
  generateTopicPersonId,
  isTopicPersonId,
  TOPIC_PERSON_OBJECT_PREFIX,
  topicPersonId,
  topicPersonObject,
  topicPersonReferenceColumns,
} from "./topic-person-schema.ts";

const REVISION = 1;
const MAX_COLLISION_DRAWS = 8;
const MAX_REPORTED_DAMAGED = 5;
const HYDRATE_CHUNK = 256;
/** Longer than the 5 s after which the PostgreSQL log gives up by itself, so
 * this ends only a read that its log never ends. */
const READ_DEADLINE_MS = 10_000;
const TOPIC_PERSON_OBJECT_UPPER = "topic-person;";
const HEX_32_RE = /^[0-9a-f]{32}$/;

const PERSON_COLUMN_REFS = topicPersonReferenceColumns(
  migrations.slice(BEFORE_TOPICS),
);

const USED_ONE_PERSON_SQL =
  PERSON_COLUMN_REFS.length === 0
    ? undefined
    : (personNumber: string) =>
        sql.join(
          PERSON_COLUMN_REFS.map(
            ({ table, column }) =>
              sql`EXISTS (SELECT 1 FROM ${sql.raw(table)} WHERE ${sql.raw(column)}=${personNumber})`,
          ),
          sql` OR `,
        );

export type TopicPersonDecision =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly personNumber: string;
    }
  | {
      readonly ok: false;
      readonly code: "damaged-joining-entry";
      readonly reason: string;
    }
  | Extract<Decision, { ok: false }>;

interface TopicPersonEvidencePayload {
  readonly v: 1;
  readonly personNumber: string;
  readonly principalId: string;
  readonly salt: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function validEvidenceFields(
  record: Record<string, unknown>,
  expectedNumber: string,
): boolean {
  return (
    Object.keys(record).length === 4 &&
    record.v === 1 &&
    record.personNumber === expectedNumber &&
    typeof record.principalId === "string" &&
    record.principalId.length > 0 &&
    typeof record.salt === "string" &&
    HEX_32_RE.test(record.salt)
  );
}

function parseEvidencePayload(
  bytes: Uint8Array,
  expectedNumber: string,
): TopicPersonEvidencePayload | undefined {
  const parsed = parseStoredJson(decoder.decode(bytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (!validEvidenceFields(record, expectedNumber)) return undefined;
  return {
    v: 1,
    personNumber: expectedNumber,
    principalId: record.principalId as string,
    salt: record.salt as string,
  };
}

function encodeEvidencePayload(
  personNumber: string,
  principalId: string,
  random: (size: number) => Uint8Array,
): { readonly bytes: Uint8Array; readonly digest: string } {
  const saltBytes = random(16);
  if (saltBytes.byteLength !== 16) {
    throw new HubStorageError("storage-error", "expected 16 salt bytes");
  }
  const payload: TopicPersonEvidencePayload = {
    v: 1,
    personNumber,
    principalId,
    salt: Buffer.from(saltBytes).toString("hex"),
  };
  const bytes = encoder.encode(canonicalJson(payload));
  return { bytes, digest: digestBytes(bytes) };
}

function purgedTopicPersonObjects(db: Queries): Set<string> {
  const rows = db.all<{ object_id: string }>(sql`
    SELECT object_id FROM applied_purge
    WHERE object_id>=${TOPIC_PERSON_OBJECT_PREFIX}
      AND object_id<${TOPIC_PERSON_OBJECT_UPPER}
      AND through_rev>=${REVISION}
  `);
  return new Set(rows.map((row) => row.object_id));
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface DamagedEntry {
  readonly code: RecoveryFailureCode;
  readonly removable: boolean;
}

function damagedLookupCode(
  damagedEntries: ReadonlyMap<string, DamagedEntry>,
): RecoveryFailureCode | undefined {
  if (damagedEntries.size === 0) return undefined;
  for (const entry of damagedEntries.values()) {
    if (entry.code === "payload-digest-mismatch") return entry.code;
  }
  return damagedEntries.values().next().value?.code;
}

function formatDamagedEntries(keys: readonly string[]): string {
  const sorted = [...keys].sort(byCodeUnit);
  const shown = sorted
    .slice(0, MAX_REPORTED_DAMAGED)
    .map((num) => `${TOPIC_PERSON_OBJECT_PREFIX}${num}`)
    .join(", ");
  const more =
    sorted.length > MAX_REPORTED_DAMAGED
      ? ` (+${sorted.length - MAX_REPORTED_DAMAGED} more)`
      : "";
  return `${shown}${more}`;
}

function doubledEntryRefusal(
  ownNumbers: ReadonlySet<string>,
): Extract<TopicPersonDecision, { code: "damaged-joining-entry" }> {
  const entries = formatDamagedEntries([...ownNumbers]);
  return {
    ok: false,
    code: "damaged-joining-entry",
    reason: `duplicate topic-person joining entries exist for this person (${entries}); keep one and remove the extra number with removeTopicPerson (removing a number permanently loses access to topics under that number)`,
  };
}

function damagedEntryRefusal(
  damagedEntries: ReadonlyMap<string, DamagedEntry>,
): Extract<TopicPersonDecision, { code: "damaged-joining-entry" }> {
  const keys = [...damagedEntries.keys()];
  const entries = formatDamagedEntries(keys);
  const noun = keys.length === 1 ? "entry exists" : "entries exist";
  let hasRemovable = false;
  let hasUnremovable = false;
  for (const entry of damagedEntries.values()) {
    if (entry.removable) hasRemovable = true;
    else hasUnremovable = true;
  }
  let action: string;
  if (hasUnremovable && !hasRemovable) {
    action =
      "a malformed key or non-1 revision cannot be removed with removeTopicPerson; repair or rebuild the entry from an intact copy and restart";
  } else if (hasUnremovable) {
    action =
      "repair any malformed-key or non-1 revision entry from an intact copy and restart, or remove a well-formed number with removeTopicPerson (removing a number permanently loses that person's topics)";
  } else {
    action =
      "repair the entry from an intact copy and restart, or remove its number with removeTopicPerson (removing a number permanently loses that person's topics)";
  }
  return {
    ok: false,
    code: "damaged-joining-entry",
    reason: `cannot assign a new topic person number while damaged joining ${noun} (${entries}); ${action}`,
  };
}

function isUsedInTopics(db: Queries, personNumber: string): boolean {
  if (!USED_ONE_PERSON_SQL) return false;
  const row = first<{ used: bigint | number | boolean }>(
    db,
    sql`SELECT (${USED_ONE_PERSON_SQL(personNumber)}) AS used`,
  );
  return Boolean(
    row && row.used !== 0n && row.used !== 0 && row.used !== false,
  );
}

export function topicPersonOperations(
  read: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  storeEvidence: RecoveryEvidenceStore,
  purge: RecoveryPurge,
  serving: () => boolean,
  random: (size: number) => Uint8Array = (size) => randomBytes(size),
  readDeadlineMs: number = READ_DEADLINE_MS,
) {
  const byPrincipal = new Map<string, string>();
  const byNumber = new Map<string, string>();
  const damagedNumbers = new Map<string, DamagedEntry>();
  const conflictedPrincipals = new Map<string, Set<string>>();
  let hydrated = false;
  let expiredReads = 0;
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs one task at a time. A task that already waited when a read ran out
   * of time shares that refusal, so a queue never waits once per caller. */
  function runQueued<T>(
    task: (load: () => Promise<RecoveryResult<void>>) => Promise<T>,
  ): Promise<T> {
    const expiredBefore = expiredReads;
    const run = () =>
      task(async () =>
        !hydrated && expiredReads !== expiredBefore
          ? failure("unavailable")
          : hydrate(),
      );
    const next = queue.then(run, run);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function markDamaged(
    key: string,
    code: RecoveryFailureCode,
    removable: boolean,
  ): void {
    const existing = damagedNumbers.get(key);
    damagedNumbers.set(key, {
      code: existing?.code === "payload-digest-mismatch" ? existing.code : code,
      removable: (existing?.removable ?? true) && removable,
    });
  }

  function evictNumber(personNumber: string): void {
    const existing = damagedNumbers.get(personNumber);
    const wasDamaged = Boolean(
      existing?.removable && damagedNumbers.delete(personNumber),
    );
    const principal = byNumber.get(personNumber);
    if (principal !== undefined) {
      byNumber.delete(personNumber);
      if (byPrincipal.get(principal) === personNumber) {
        byPrincipal.delete(principal);
      }
    }
    if (wasDamaged && conflictedPrincipals.size > 0) {
      // Removing one row of a doubled principal may resolve that person's conflict.
      hydrated = false;
    }
  }

  function recordVerifiedBinding(
    personNumber: string,
    objectId: string,
    evidence: RecoveryEvidence,
  ): void {
    const digestMatches =
      evidence.objectId === objectId &&
      evidence.revision === REVISION &&
      digestBytes(evidence.bytes) === evidence.digest;
    if (!digestMatches) {
      markDamaged(personNumber, "payload-digest-mismatch", true);
      return;
    }
    const payload = parseEvidencePayload(evidence.bytes, personNumber);
    if (!payload) {
      markDamaged(personNumber, "invalid-anchor-evidence", true);
      return;
    }
    if (
      conflictedPrincipals.has(payload.principalId) ||
      byPrincipal.has(payload.principalId)
    ) {
      let own = conflictedPrincipals.get(payload.principalId);
      if (!own) {
        own = new Set<string>();
        conflictedPrincipals.set(payload.principalId, own);
      }
      const prior = byPrincipal.get(payload.principalId);
      if (prior) {
        byPrincipal.delete(payload.principalId);
        byNumber.delete(prior);
        markDamaged(prior, "invalid-anchor-evidence", true);
        own.add(prior);
      }
      markDamaged(personNumber, "invalid-anchor-evidence", true);
      own.add(personNumber);
      return;
    }
    byPrincipal.set(payload.principalId, personNumber);
    byNumber.set(personNumber, payload.principalId);
  }

  function clearHydrated(): void {
    byPrincipal.clear();
    byNumber.clear();
    damagedNumbers.clear();
    conflictedPrincipals.clear();
  }

  function hydrateChunk(
    list: readonly RecoveryEvidence[],
    start: number,
    purged: ReadonlySet<string>,
  ): void {
    const end = Math.min(start + HYDRATE_CHUNK, list.length);
    for (let i = start; i < end; i += 1) {
      const row = list[i];
      if (!row?.objectId.startsWith(TOPIC_PERSON_OBJECT_PREFIX)) {
        continue;
      }
      if (row.revision === REVISION && purged.has(row.objectId)) {
        continue;
      }
      const personNumber = row.objectId.slice(
        TOPIC_PERSON_OBJECT_PREFIX.length,
      );
      if (isTopicPersonId(personNumber) && row.revision === REVISION) {
        recordVerifiedBinding(personNumber, row.objectId, row);
      } else {
        // A malformed key or non-1 revision under topic-person: may be a
        // corrupted joining entry; count it as damaged rather than skipping it.
        markDamaged(personNumber, "invalid-anchor-evidence", false);
      }
    }
  }

  /** The log's own limit is not part of its interface, and one read that never
   * ended would hold every later task. What arrives too late is dropped. */
  async function readJoiningEntries(): Promise<
    RecoveryResult<readonly RecoveryEvidence[]>
  > {
    const limit =
      Promise.withResolvers<RecoveryResult<readonly RecoveryEvidence[]>>();
    const timer = setTimeout(() => {
      expiredReads += 1;
      limit.resolve(failure("unavailable"));
    }, readDeadlineMs);
    try {
      return await Promise.race([
        log.readEvidencePrefix(fence, TOPIC_PERSON_OBJECT_PREFIX),
        limit.promise,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function hydrate(): Promise<RecoveryResult<void>> {
    if (hydrated) return success(undefined);
    clearHydrated();
    const rows = await readJoiningEntries();
    if (!rows.ok) return rows;
    if (!serving()) return failure("unavailable");
    const purged = readQuery(() => purgedTopicPersonObjects(read));
    for (let at = 0; at < rows.value.length; at += HYDRATE_CHUNK) {
      if (at > 0) {
        await yieldTurn();
        if (!serving()) {
          clearHydrated();
          return failure("unavailable");
        }
      }
      hydrateChunk(rows.value, at, purged);
    }
    hydrated = true;
    return success(undefined);
  }

  function activeNumberFor(principalId: string): string | undefined {
    const personNumber = byPrincipal.get(principalId);
    if (!personNumber) return undefined;
    if (
      readQuery(() => purgedThrough(read, topicPersonObject(personNumber))) >=
      REVISION
    ) {
      evictNumber(personNumber);
      return undefined;
    }
    return personNumber;
  }

  /** Skips a number that a live, damaged or erased entry still names. One whose
   * entry is missing is known to nobody here. Topic rows are not searched for
   * it: that would read whole tables to exclude a chance of 1 in 2^128 each. */
  function drawFreshCandidate(): string | undefined {
    for (let attempt = 0; attempt < MAX_COLLISION_DRAWS; attempt += 1) {
      const candidate = generateTopicPersonId(random);
      if (byNumber.has(candidate) || damagedNumbers.has(candidate)) continue;
      const objectId = topicPersonObject(candidate);
      const purged = readQuery(() => purgedThrough(read, objectId));
      if (purged < REVISION) return candidate;
    }
    return undefined;
  }

  async function bindFreshNumber(
    checked: string,
  ): Promise<TopicPersonDecision> {
    const candidate = drawFreshCandidate();
    if (!candidate) return refuse("host-conflict");
    const objectId = topicPersonObject(candidate);
    const { bytes, digest } = encodeEvidencePayload(candidate, checked, random);
    const stored = await storeEvidence(
      { objectId, revision: REVISION, digest, bytes },
      (tx) =>
        purgedThrough(tx, objectId) >= REVISION
          ? refuse("evidence-purged")
          : undefined,
    );
    if (!stored.ok) {
      // Unknown outcome on recovery-paused must re-hydrate before any retry.
      hydrated = false;
      return stored;
    }
    byPrincipal.set(checked, candidate);
    byNumber.set(candidate, checked);
    return { ok: true, changed: true, personNumber: candidate };
  }

  return {
    /** Return the Hub-local opaque person number for `principalId`, or
     * `undefined` when they have none or their joining entry was erased. Fails
     * instead of returning `undefined` whenever a damaged joining entry lies
     * in the store, so its owner is never silently told they have no topics. */
    findTopicPerson(
      principalId: string,
    ): Promise<RecoveryResult<string | undefined>> {
      const checked = identifier(principalId);
      return runQueued(async (load) => {
        if (!serving()) return failure("unavailable");
        const loaded = await load();
        if (!loaded.ok) return loaded;
        if (conflictedPrincipals.has(checked)) {
          return failure("invalid-anchor-evidence");
        }
        const existing = activeNumberFor(checked);
        if (existing) return success(existing);
        const damaged = damagedLookupCode(damagedNumbers);
        if (damaged) return failure(damaged);
        return success(undefined);
      });
    },

    /** Reverse lookup for an active opaque person number. Returns `undefined`
     * once the joining entry is gone so erased numbers lead to nobody. */
    findTopicPrincipal(
      personNumber: string,
    ): Promise<RecoveryResult<string | undefined>> {
      const checked = topicPersonId(personNumber);
      return runQueued(async (load) => {
        if (!serving()) return failure("unavailable");
        const loaded = await load();
        if (!loaded.ok) return loaded;
        const objectId = topicPersonObject(checked);
        if (readQuery(() => purgedThrough(read, objectId)) >= REVISION) {
          evictNumber(checked);
          const stillDamaged = damagedNumbers.get(checked);
          if (stillDamaged) return failure(stillDamaged.code);
          return success(undefined);
        }
        const damaged = damagedNumbers.get(checked);
        if (damaged) return failure(damaged.code);
        return success(byNumber.get(checked));
      });
    },

    /** Return `principalId`'s existing person number or bind a fresh random
     * 128-bit number ONLY in `recovery_evidence` (zero `recovery_entry` and
     * zero `event_record` rows appended). Never called at sign-in. */
    ensureTopicPerson(principalId: string): Promise<TopicPersonDecision> {
      const checked = identifier(principalId);
      return runQueued(async (load) => {
        if (!serving()) return refuse("recovery-paused");
        const loaded = await load();
        if (!loaded.ok) {
          if (
            loaded.code === "payload-digest-mismatch" ||
            loaded.code === "invalid-anchor-evidence"
          ) {
            return {
              ok: false,
              code: "damaged-joining-entry",
              reason:
                "cannot assign a new topic person number because recovery_evidence or its index failed integrity verification; repair or rebuild the recovery log from an intact copy and restart",
            };
          }
          return refuse("recovery-paused");
        }
        const ownDoubled = conflictedPrincipals.get(checked);
        if (ownDoubled) {
          return doubledEntryRefusal(ownDoubled);
        }
        const existing = activeNumberFor(checked);
        if (existing) {
          return { ok: true, changed: false, personNumber: existing };
        }
        if (damagedNumbers.size > 0) {
          return damagedEntryRefusal(damagedNumbers);
        }
        return bindFreshNumber(checked);
      });
    },

    /** Purge the joining entry for `personNumber` from `recovery_evidence`
     * while writing `purge_marker` / `applied_purge` so it stays with past
     * choices and can never be reused. */
    removeTopicPerson(personNumber: string): Promise<Decision> {
      const checked = topicPersonId(personNumber);
      return runQueued(async (load) => {
        if (!serving()) return refuse("recovery-paused");
        const loaded = await load();
        if (!loaded.ok) return refuse("recovery-paused");
        const objectId = topicPersonObject(checked);
        const result = await purge(
          { objectId, throughRevision: REVISION },
          (tx) => {
            if (
              byNumber.has(checked) ||
              damagedNumbers.get(checked)?.removable ||
              purgedThrough(tx, objectId) >= REVISION ||
              // The entry is lost but topics hold the number: the marker keeps
              // an entry that a repair brings back from joining it again. Only
              // this rare act of an operator reads whole topic tables.
              isUsedInTopics(tx, checked)
            ) {
              return undefined;
            }
            return refuse("not-found");
          },
        );
        if (result.ok) evictNumber(checked);
        return result;
      });
    },
  };
}
