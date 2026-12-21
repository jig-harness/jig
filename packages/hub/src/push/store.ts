// Scope: ephemeral local SQLite store for Web Push device subscriptions,
// persisted bounded pending deliveries, transition first-seen serials,
// delivery deduplication receipts, incremental feed cursor, and per-viewer
// ready-PR counts. Kept in a dedicated mode-0600 database beside `hub.sqlite`,
// outside the main Hub store, recovery log, and backups so restores never
// resurrect revoked devices and push state never contends with Hub writes.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import {
  MAX_PUSH_DEVICES_PER_VIEWER,
  PUSH_EVENT_KINDS,
  type PushEventKind,
} from "@jig/protocol/web-push";

const MAX_CONSECUTIVE_FAILURES = 5;
const DELIVERED_RETENTION_MS = 30 * 24 * 3_600_000;
const MAX_DELIVERED_ROWS = 50_000;
const MAX_TRANSITION_ROWS = 100_000;
const PENDING_TTL_MS = 60 * 60_000;
const MAX_PENDING_PER_SUB = 256;
/** A device that asks more often than this is renewed once, so that reading
 * the settings again and again writes nothing. */
const RENEWAL_INTERVAL_MS = 3_600_000;

export interface StoredPushSubscription {
  readonly instanceId: string;
  readonly viewer: string;
  readonly subscriptionId: string;
  readonly version: number;
  readonly sessionHash: string | null;
  readonly grantRevision: number;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
  readonly eventKinds: readonly PushEventKind[];
  readonly createdAtMs: number;
  /** When the person last asked from this device, to within an hour. */
  readonly renewedAtMs: number;
  readonly subscribedSerial: number;
  readonly lastDeliveredAtMs: number | null;
  readonly failureCount: number;
  readonly nextRetryAtMs: number | null;
}

export interface StoredPendingPush {
  readonly subscriptionId: string;
  readonly dedupKey: string;
  readonly workId: string;
  readonly repoId: string;
  readonly kind: PushEventKind;
  readonly path: string;
  readonly serial: number;
  readonly requiresHostId?: string;
  readonly enqueuedAtMs: number;
}

export interface UpsertSubscriptionInput {
  readonly viewer: string;
  readonly sessionHash: string | null;
  readonly grantRevision: number;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
  readonly eventKinds: readonly PushEventKind[];
  readonly nowMs: number;
  readonly currentSerial: number;
}

export type UpsertSubscriptionResult =
  | {
      readonly ok: true;
      readonly subscriptionId: string;
      readonly eventKinds: readonly PushEventKind[];
      readonly activeCount: number;
    }
  | { readonly ok: false; readonly code: "device-limit-reached" };

interface RawSubscriptionRow {
  instance_id: string;
  viewer: string;
  subscription_id: string;
  version: number;
  session_hash: string | null;
  grant_revision: number;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
  event_kinds: string;
  created_at_ms: number;
  renewed_at_ms: number | null;
  subscribed_serial: number;
  last_delivered_at_ms: number | null;
  failure_count: number;
  next_retry_at_ms: number | null;
}

interface RawPendingRow {
  subscription_id: string;
  dedup_key: string;
  work_id: string;
  repo_id: string;
  kind: string;
  path: string;
  serial: number;
  requires_host_id: string | null;
  enqueued_at_ms: number;
}

const VALID_KINDS = new Set<string>(PUSH_EVENT_KINDS);

function parseKinds(raw: string): readonly PushEventKind[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is PushEventKind =>
      typeof item === "string" && VALID_KINDS.has(item),
  );
}

function sameKinds(
  a: readonly PushEventKind[],
  b: readonly PushEventKind[],
): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x.localeCompare(y));
  const sb = [...b].sort((x, y) => x.localeCompare(y));
  return sa.every((value, index) => value === sb[index]);
}

function toSubscription(row: RawSubscriptionRow): StoredPushSubscription {
  return {
    instanceId: row.instance_id,
    viewer: row.viewer,
    subscriptionId: row.subscription_id,
    version: Number(row.version),
    sessionHash: row.session_hash,
    grantRevision: Number(row.grant_revision),
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    authSecret: row.auth_secret,
    eventKinds: parseKinds(row.event_kinds),
    createdAtMs: Number(row.created_at_ms),
    renewedAtMs: Number(row.renewed_at_ms ?? row.created_at_ms),
    subscribedSerial: Number(row.subscribed_serial),
    lastDeliveredAtMs:
      row.last_delivered_at_ms === null
        ? null
        : Number(row.last_delivered_at_ms),
    failureCount: Number(row.failure_count),
    nextRetryAtMs:
      row.next_retry_at_ms === null ? null : Number(row.next_retry_at_ms),
  };
}

function toPending(row: RawPendingRow): StoredPendingPush | undefined {
  if (!VALID_KINDS.has(row.kind)) return undefined;
  return {
    subscriptionId: row.subscription_id,
    dedupKey: row.dedup_key,
    workId: row.work_id,
    repoId: row.repo_id,
    kind: row.kind as PushEventKind,
    path: row.path,
    serial: Number(row.serial),
    ...(row.requires_host_id !== null
      ? { requiresHostId: row.requires_host_id }
      : {}),
    enqueuedAtMs: Number(row.enqueued_at_ms),
  };
}

/** Whether a device subscribed through a trusted front has not been seen for
 * the whole term. The front ends access without telling the Hub, so only a
 * request it lets through proves that the person still has any. A browser
 * session has an end of its own. A visit dated more than a term ahead came
 * from a clock that was later set back, and proves nothing. */
export function subscriptionLapsed(
  { sessionHash, renewedAtMs }: StoredPushSubscription,
  frontTermMs: number,
  nowMs: number,
): boolean {
  if (sessionHash !== null) return false;
  return (
    renewedAtMs + frontTermMs <= nowMs || renewedAtMs - nowMs > frontTermMs
  );
}

/** Companion local SQLite path beside the Hub database, never in backups. */
export const pushStorePath = (databasePath: string): string =>
  `${databasePath}.push`;

function ensurePrivateFile(path: string): void {
  if (path === ":memory:") return;
  if (!existsSync(path)) {
    closeSync(openSync(path, "wx", 0o600));
  } else {
    chmodSync(path, 0o600);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS push_subscription (
  instance_id TEXT NOT NULL,
  viewer TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  session_hash TEXT,
  grant_revision INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  event_kinds TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  subscribed_serial INTEGER NOT NULL,
  last_delivered_at_ms INTEGER,
  failure_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER,
  PRIMARY KEY(instance_id, viewer, subscription_id),
  UNIQUE(instance_id, subscription_id),
  UNIQUE(instance_id, viewer, endpoint)
);
CREATE TABLE IF NOT EXISTS push_delivered (
  instance_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  delivered_at_ms INTEGER NOT NULL,
  PRIMARY KEY(instance_id, subscription_id, dedup_key),
  FOREIGN KEY(instance_id, subscription_id)
    REFERENCES push_subscription(instance_id, subscription_id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS push_delivered_age
  ON push_delivered(instance_id, delivered_at_ms);
CREATE TABLE IF NOT EXISTS push_pending (
  instance_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  work_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  serial INTEGER NOT NULL,
  requires_host_id TEXT,
  enqueued_at_ms INTEGER NOT NULL,
  PRIMARY KEY(instance_id, subscription_id, dedup_key),
  FOREIGN KEY(instance_id, subscription_id)
    REFERENCES push_subscription(instance_id, subscription_id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS push_pending_sub_age
  ON push_pending(instance_id, subscription_id, enqueued_at_ms);
CREATE TABLE IF NOT EXISTS push_transition (
  instance_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  first_serial INTEGER NOT NULL,
  seen_at_ms INTEGER NOT NULL,
  PRIMARY KEY(instance_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS push_transition_age
  ON push_transition(instance_id, seen_at_ms);
CREATE TABLE IF NOT EXISTS push_state (
  instance_id TEXT PRIMARY KEY,
  last_serial INTEGER NOT NULL,
  seeded_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_ready_pull (
  instance_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY(instance_id, work_id)
);
CREATE INDEX IF NOT EXISTS push_ready_repo
  ON push_ready_pull(instance_id, repo_id, expires_at_ms);
`;

export class PushStore implements Disposable {
  readonly #db: Database;
  readonly #instanceId: string;
  #closed = false;

  constructor(path: string, instanceId: string) {
    ensurePrivateFile(path);
    this.#db = new Database(path);
    this.#instanceId = instanceId;
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(SCHEMA);
    this.#addRenewal();
  }

  /** An earlier Hub made the table without this column. It names the columns
   * it writes, so it also runs on the table with it. */
  #addRenewal(): void {
    const columns = this.#db
      .query<{ name: string }, []>("PRAGMA table_info(push_subscription)")
      .all();
    if (!columns.some(({ name }) => name === "renewed_at_ms"))
      this.#db.exec(
        "ALTER TABLE push_subscription ADD COLUMN renewed_at_ms INTEGER",
      );
  }

  countForViewer(viewer: string): number {
    const row = this.#db
      .query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM push_subscription WHERE instance_id=? AND viewer=?",
      )
      .get(this.#instanceId, viewer);
    return Number(row?.count ?? 0);
  }

  findById(subscriptionId: string): StoredPushSubscription | null {
    const row = this.#db
      .query<RawSubscriptionRow, [string, string]>(
        "SELECT * FROM push_subscription WHERE instance_id=? AND subscription_id=?",
      )
      .get(this.#instanceId, subscriptionId);
    return row ? toSubscription(row) : null;
  }

  findForViewerEndpoint(
    viewer: string,
    endpoint: string,
  ): { subscriptionId: string; eventKinds: readonly PushEventKind[] } | null {
    const row = this.#db
      .query<
        { subscription_id: string; event_kinds: string },
        [string, string, string]
      >(
        "SELECT subscription_id, event_kinds FROM push_subscription WHERE instance_id=? AND viewer=? AND endpoint=?",
      )
      .get(this.#instanceId, viewer, endpoint);
    if (!row) return null;
    return {
      subscriptionId: row.subscription_id,
      eventKinds: parseKinds(row.event_kinds),
    };
  }

  /** The viewer's own subscription for this device, which a request through the
   * trusted front renews. One whose term has passed is deleted instead. */
  visitDevice(input: {
    readonly viewer: string;
    readonly endpoint: string;
    readonly throughFront: boolean;
    readonly frontTermMs: number;
    readonly nowMs: number;
  }): { subscriptionId: string; eventKinds: readonly PushEventKind[] } | null {
    const { viewer, endpoint, throughFront, frontTermMs, nowMs } = input;
    const row = this.#db
      .query<RawSubscriptionRow, [string, string, string]>(
        "SELECT * FROM push_subscription WHERE instance_id=? AND viewer=? AND endpoint=?",
      )
      .get(this.#instanceId, viewer, endpoint);
    if (!row) return null;
    const found = toSubscription(row);
    const { subscriptionId, eventKinds } = found;
    if (subscriptionLapsed(found, frontTermMs, nowMs)) {
      this.deleteById(subscriptionId);
      return null;
    }
    if (
      throughFront &&
      found.sessionHash === null &&
      (nowMs - found.renewedAtMs >= RENEWAL_INTERVAL_MS ||
        found.renewedAtMs > nowMs)
    )
      this.#db.run(
        "UPDATE push_subscription SET renewed_at_ms=? WHERE instance_id=? AND subscription_id=?",
        [nowMs, this.#instanceId, subscriptionId],
      );
    return { subscriptionId, eventKinds };
  }

  /** The keys never leave the browser, so whoever sends them holds the device:
   * what another person subscribed on it ends. */
  #endOthersOnDevice(input: UpsertSubscriptionInput): void {
    this.#db.run(
      `DELETE FROM push_subscription
       WHERE instance_id=? AND viewer<>? AND endpoint=? AND p256dh=? AND auth_secret=?`,
      [
        this.#instanceId,
        input.viewer,
        input.endpoint,
        input.p256dh,
        input.authSecret,
      ],
    );
  }

  #updateExistingSubscription(
    existing: RawSubscriptionRow,
    input: UpsertSubscriptionInput,
    kindsJson: string,
  ): UpsertSubscriptionResult {
    const prevKinds = parseKinds(existing.event_kinds);
    const sameIdentity =
      existing.session_hash === input.sessionHash &&
      existing.p256dh === input.p256dh &&
      existing.auth_secret === input.authSecret;
    if (sameIdentity && sameKinds(prevKinds, input.eventKinds)) {
      // Idempotent repeat: preserve version, cursor, receipts, and backoff.
      this.#db.run(
        `UPDATE push_subscription SET grant_revision=?, renewed_at_ms=?
         WHERE instance_id=? AND viewer=? AND subscription_id=?`,
        [
          input.grantRevision,
          input.nowMs,
          this.#instanceId,
          input.viewer,
          existing.subscription_id,
        ],
      );
      return {
        ok: true,
        subscriptionId: existing.subscription_id,
        eventKinds: [...input.eventKinds],
        activeCount: this.countForViewer(input.viewer),
      };
    }
    const nextVersion = Number(existing.version) + 1;
    if (!sameIdentity) {
      // Replaced session or keys: advance cursor and clear old receipts & pending queue.
      this.#db.run(
        "DELETE FROM push_delivered WHERE instance_id=? AND subscription_id=?",
        [this.#instanceId, existing.subscription_id],
      );
      this.#db.run(
        "DELETE FROM push_pending WHERE instance_id=? AND subscription_id=?",
        [this.#instanceId, existing.subscription_id],
      );
      this.#db.run(
        `UPDATE push_subscription
         SET version=?, session_hash=?, grant_revision=?, p256dh=?, auth_secret=?,
             event_kinds=?, subscribed_serial=?, renewed_at_ms=?,
             failure_count=0, next_retry_at_ms=NULL
         WHERE instance_id=? AND viewer=? AND subscription_id=?`,
        [
          nextVersion,
          input.sessionHash,
          input.grantRevision,
          input.p256dh,
          input.authSecret,
          kindsJson,
          input.currentSerial,
          input.nowMs,
          this.#instanceId,
          input.viewer,
          existing.subscription_id,
        ],
      );
    } else {
      // Preferences changed on the same device: bump version, advance cursor
      // for newly added kinds, drop pending rows for deselected kinds.
      this.#db.run(
        `DELETE FROM push_pending
         WHERE instance_id=? AND subscription_id=?
           AND kind NOT IN (SELECT value FROM json_each(?))`,
        [this.#instanceId, existing.subscription_id, kindsJson],
      );
      this.#db.run(
        `UPDATE push_subscription
         SET version=?, grant_revision=?, event_kinds=?, subscribed_serial=?,
             renewed_at_ms=?
         WHERE instance_id=? AND viewer=? AND subscription_id=?`,
        [
          nextVersion,
          input.grantRevision,
          kindsJson,
          input.currentSerial,
          input.nowMs,
          this.#instanceId,
          input.viewer,
          existing.subscription_id,
        ],
      );
    }
    return {
      ok: true,
      subscriptionId: existing.subscription_id,
      eventKinds: [...input.eventKinds],
      activeCount: this.countForViewer(input.viewer),
    };
  }

  upsertSubscription(input: UpsertSubscriptionInput): UpsertSubscriptionResult {
    const kindsJson = JSON.stringify(input.eventKinds);
    return this.#db
      .transaction((): UpsertSubscriptionResult => {
        this.#endOthersOnDevice(input);
        const existing = this.#db
          .query<RawSubscriptionRow, [string, string, string]>(
            "SELECT * FROM push_subscription WHERE instance_id=? AND viewer=? AND endpoint=?",
          )
          .get(this.#instanceId, input.viewer, input.endpoint);
        if (existing) {
          return this.#updateExistingSubscription(existing, input, kindsJson);
        }
        const current = this.countForViewer(input.viewer);
        if (current >= MAX_PUSH_DEVICES_PER_VIEWER)
          return { ok: false, code: "device-limit-reached" };
        const subscriptionId = `ps-${randomUUID().replaceAll("-", "")}`;
        this.#db.run(
          `INSERT INTO push_subscription(
             instance_id, viewer, subscription_id, version, session_hash, grant_revision,
             endpoint, p256dh, auth_secret, event_kinds, created_at_ms,
             renewed_at_ms, subscribed_serial, last_delivered_at_ms, failure_count, next_retry_at_ms
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
          [
            this.#instanceId,
            input.viewer,
            subscriptionId,
            input.sessionHash,
            input.grantRevision,
            input.endpoint,
            input.p256dh,
            input.authSecret,
            kindsJson,
            input.nowMs,
            input.nowMs,
            input.currentSerial,
          ],
        );
        return {
          ok: true,
          subscriptionId,
          eventKinds: [...input.eventKinds],
          activeCount: current + 1,
        };
      })
      .immediate();
  }

  deleteForViewer(
    viewer: string,
    selector: {
      readonly endpoint?: string;
      readonly subscriptionId?: string;
    },
  ): { readonly removed: boolean; readonly activeCount: number } {
    return this.#db
      .transaction(() => {
        const matching =
          selector.endpoint && selector.subscriptionId
            ? this.#db
                .query<
                  { subscription_id: string },
                  [string, string, string, string]
                >(
                  `SELECT subscription_id FROM push_subscription
                   WHERE instance_id=? AND viewer=? AND endpoint=? AND subscription_id=?`,
                )
                .all(
                  this.#instanceId,
                  viewer,
                  selector.endpoint,
                  selector.subscriptionId,
                )
            : selector.endpoint
              ? this.#db
                  .query<{ subscription_id: string }, [string, string, string]>(
                    `SELECT subscription_id FROM push_subscription
                     WHERE instance_id=? AND viewer=? AND endpoint=?`,
                  )
                  .all(this.#instanceId, viewer, selector.endpoint)
              : selector.subscriptionId
                ? this.#db
                    .query<
                      { subscription_id: string },
                      [string, string, string]
                    >(
                      `SELECT subscription_id FROM push_subscription
                       WHERE instance_id=? AND viewer=? AND subscription_id=?`,
                    )
                    .all(this.#instanceId, viewer, selector.subscriptionId)
                : [];
        for (const { subscription_id } of matching) {
          this.#deleteOne(subscription_id);
        }
        return {
          removed: matching.length > 0,
          activeCount: this.countForViewer(viewer),
        };
      })
      .immediate();
  }

  deleteViewer(viewer: string): number {
    return this.#db
      .transaction(() => {
        const ids = this.#db
          .query<{ subscription_id: string }, [string, string]>(
            "SELECT subscription_id FROM push_subscription WHERE instance_id=? AND viewer=?",
          )
          .all(this.#instanceId, viewer);
        for (const { subscription_id } of ids) this.#deleteOne(subscription_id);
        return ids.length;
      })
      .immediate();
  }

  deleteSessions(viewer: string, sessionHash: string, all: boolean): number {
    return this.#db
      .transaction(() => {
        const ids = all
          ? this.#db
              .query<{ subscription_id: string }, [string, string]>(
                "SELECT subscription_id FROM push_subscription WHERE instance_id=? AND viewer=? AND session_hash IS NOT NULL",
              )
              .all(this.#instanceId, viewer)
          : this.#db
              .query<{ subscription_id: string }, [string, string, string]>(
                "SELECT subscription_id FROM push_subscription WHERE instance_id=? AND viewer=? AND session_hash=?",
              )
              .all(this.#instanceId, viewer, sessionHash);
        for (const { subscription_id } of ids) this.#deleteOne(subscription_id);
        return ids.length;
      })
      .immediate();
  }

  deleteById(subscriptionId: string): void {
    this.#db.transaction(() => this.#deleteOne(subscriptionId)).immediate();
  }

  #deleteOne(subscriptionId: string): void {
    this.#db.run(
      "DELETE FROM push_subscription WHERE instance_id=? AND subscription_id=?",
      [this.#instanceId, subscriptionId],
    );
  }

  listSubscriptions(): readonly StoredPushSubscription[] {
    return this.#db
      .query<RawSubscriptionRow, [string]>(
        "SELECT * FROM push_subscription WHERE instance_id=? ORDER BY created_at_ms, subscription_id",
      )
      .all(this.#instanceId)
      .map(toSubscription);
  }

  /** Records the first serial at which each transition key was observed so
   * later unrelated edits to an already-active state keep the original serial. */
  recordTransitionSerials(
    entries: readonly { readonly dedupKey: string; readonly serial: number }[],
    nowMs: number,
  ): ReadonlyMap<string, number> {
    if (entries.length === 0) return new Map();
    return this.#db
      .transaction(() => {
        const result = new Map<string, number>();
        for (const { dedupKey, serial } of entries) {
          this.#db.run(
            `INSERT OR IGNORE INTO push_transition(instance_id, dedup_key, first_serial, seen_at_ms)
             VALUES (?, ?, ?, ?)`,
            [this.#instanceId, dedupKey, serial, nowMs],
          );
          const row = this.#db
            .query<{ first_serial: number }, [string, string]>(
              "SELECT first_serial FROM push_transition WHERE instance_id=? AND dedup_key=?",
            )
            .get(this.#instanceId, dedupKey);
          result.set(dedupKey, row ? Number(row.first_serial) : serial);
        }
        return result;
      })
      .immediate();
  }

  /** Persists bounded pending deliveries AND advances `last_serial` in ONE
   * atomic transaction so restarts after 429 or before send never drop events. */
  commitPendingAndCursor(
    nextSerial: number,
    entries: readonly StoredPendingPush[],
    nowMs: number,
  ): void {
    this.#db
      .transaction(() => {
        const touchedSubs = new Set<string>();
        for (const entry of entries) {
          const exists = this.#db
            .query<{ one: number }, [string, string]>(
              "SELECT 1 AS one FROM push_subscription WHERE instance_id=? AND subscription_id=?",
            )
            .get(this.#instanceId, entry.subscriptionId);
          if (!exists) continue;
          touchedSubs.add(entry.subscriptionId);
          this.#db.run(
            `INSERT OR IGNORE INTO push_pending(
               instance_id, subscription_id, dedup_key, work_id, repo_id,
               kind, path, serial, requires_host_id, enqueued_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              this.#instanceId,
              entry.subscriptionId,
              entry.dedupKey,
              entry.workId,
              entry.repoId,
              entry.kind,
              entry.path,
              entry.serial,
              entry.requiresHostId ?? null,
              nowMs,
            ],
          );
        }
        for (const subId of touchedSubs) {
          this.#db.run(
            `DELETE FROM push_pending WHERE rowid IN (
               SELECT rowid FROM push_pending
               WHERE instance_id=? AND subscription_id=?
               ORDER BY enqueued_at_ms DESC, rowid DESC LIMIT -1 OFFSET ?
             )`,
            [this.#instanceId, subId, MAX_PENDING_PER_SUB],
          );
        }
        this.#db.run(
          "UPDATE push_state SET last_serial=? WHERE instance_id=? AND last_serial<?",
          [nextSerial, this.#instanceId, nextSerial],
        );
      })
      .immediate();
  }

  listPendingForSubscription(
    subscriptionId: string,
    nowMs: number,
  ): readonly StoredPendingPush[] {
    const cutoff = nowMs - PENDING_TTL_MS;
    return this.#db
      .query<RawPendingRow, [string, string, number]>(
        `SELECT subscription_id, dedup_key, work_id, repo_id, kind, path,
                serial, requires_host_id, enqueued_at_ms
         FROM push_pending
         WHERE instance_id=? AND subscription_id=? AND enqueued_at_ms>=?
         ORDER BY enqueued_at_ms, dedup_key`,
      )
      .all(this.#instanceId, subscriptionId, cutoff)
      .map(toPending)
      .filter((entry): entry is StoredPendingPush => entry !== undefined);
  }

  deletePendingKeys(
    subscriptionId: string,
    dedupKeys: readonly string[],
  ): void {
    if (dedupKeys.length === 0) return;
    this.#db.run(
      `DELETE FROM push_pending
       WHERE instance_id=? AND subscription_id=?
         AND dedup_key IN (SELECT value FROM json_each(?))`,
      [this.#instanceId, subscriptionId, JSON.stringify(dedupKeys)],
    );
  }

  filterUndelivered(
    subscriptionId: string,
    dedupKeys: readonly string[],
  ): readonly string[] {
    if (dedupKeys.length === 0) return [];
    const seen = new Set(
      this.#db
        .query<{ dedup_key: string }, [string, string, string]>(
          `SELECT dedup_key FROM push_delivered
           WHERE instance_id=? AND subscription_id=?
             AND dedup_key IN (SELECT value FROM json_each(?))`,
        )
        .all(this.#instanceId, subscriptionId, JSON.stringify(dedupKeys))
        .map((row) => row.dedup_key),
    );
    return dedupKeys.filter((key) => !seen.has(key));
  }

  /** Version-guarded delivery completion: refuses to recreate receipts if the
   * subscription was deleted or replaced while the outbound POST was in flight. */
  recordSuccess(
    subscriptionId: string,
    expectedVersion: number,
    dedupKeys: readonly string[],
    nowMs: number,
  ): boolean {
    return this.#db
      .transaction(() => {
        const current = this.#db
          .query<{ version: number }, [string, string]>(
            "SELECT version FROM push_subscription WHERE instance_id=? AND subscription_id=?",
          )
          .get(this.#instanceId, subscriptionId);
        if (!current || Number(current.version) !== expectedVersion)
          return false;
        for (const key of dedupKeys) {
          this.#db.run(
            `INSERT OR IGNORE INTO push_delivered(instance_id, subscription_id, dedup_key, delivered_at_ms)
             VALUES (?, ?, ?, ?)`,
            [this.#instanceId, subscriptionId, key, nowMs],
          );
        }
        if (dedupKeys.length > 0) {
          this.#db.run(
            `DELETE FROM push_pending
             WHERE instance_id=? AND subscription_id=?
               AND dedup_key IN (SELECT value FROM json_each(?))`,
            [this.#instanceId, subscriptionId, JSON.stringify(dedupKeys)],
          );
        }
        this.#db.run(
          `UPDATE push_subscription
           SET last_delivered_at_ms=?, failure_count=0, next_retry_at_ms=NULL
           WHERE instance_id=? AND subscription_id=? AND version=?`,
          [nowMs, this.#instanceId, subscriptionId, expectedVersion],
        );
        return true;
      })
      .immediate();
  }

  /** Independent expiry maintenance runnable even when no sends succeed. */
  pruneExpired(nowMs: number): void {
    this.#db
      .transaction(() => {
        this.#db.run(
          "DELETE FROM push_pending WHERE instance_id=? AND enqueued_at_ms<?",
          [this.#instanceId, nowMs - PENDING_TTL_MS],
        );
        this.#db.run(
          "DELETE FROM push_delivered WHERE instance_id=? AND delivered_at_ms<?",
          [this.#instanceId, nowMs - DELIVERED_RETENTION_MS],
        );
        this.#db.run(
          `DELETE FROM push_delivered WHERE rowid IN (
             SELECT rowid FROM push_delivered WHERE instance_id=?
             ORDER BY delivered_at_ms DESC LIMIT -1 OFFSET ?
           )`,
          [this.#instanceId, MAX_DELIVERED_ROWS],
        );
        this.#db.run(
          "DELETE FROM push_transition WHERE instance_id=? AND seen_at_ms<?",
          [this.#instanceId, nowMs - DELIVERED_RETENTION_MS],
        );
        this.#db.run(
          `DELETE FROM push_transition WHERE rowid IN (
             SELECT rowid FROM push_transition WHERE instance_id=?
             ORDER BY seen_at_ms DESC LIMIT -1 OFFSET ?
           )`,
          [this.#instanceId, MAX_TRANSITION_ROWS],
        );
        this.#db.run(
          "DELETE FROM push_ready_pull WHERE instance_id=? AND expires_at_ms<=?",
          [this.#instanceId, nowMs],
        );
      })
      .immediate();
  }

  recordRateLimit(
    subscriptionId: string,
    expectedVersion: number,
    retryAtMs: number,
  ): void {
    this.#db.run(
      `UPDATE push_subscription SET next_retry_at_ms=?
       WHERE instance_id=? AND subscription_id=? AND version=?`,
      [retryAtMs, this.#instanceId, subscriptionId, expectedVersion],
    );
  }

  recordFailure(
    subscriptionId: string,
    expectedVersion: number,
    retryAtMs: number | null,
  ): { readonly deleted: boolean; readonly failureCount: number } {
    return this.#db
      .transaction(() => {
        const row = this.#db
          .query<{ failure_count: number; version: number }, [string, string]>(
            "SELECT failure_count, version FROM push_subscription WHERE instance_id=? AND subscription_id=?",
          )
          .get(this.#instanceId, subscriptionId);
        if (!row) return { deleted: true, failureCount: 0 };
        if (Number(row.version) !== expectedVersion)
          return { deleted: false, failureCount: Number(row.failure_count) };
        const next = Number(row.failure_count) + 1;
        if (next >= MAX_CONSECUTIVE_FAILURES) {
          this.#deleteOne(subscriptionId);
          return { deleted: true, failureCount: next };
        }
        this.#db.run(
          `UPDATE push_subscription SET failure_count=?, next_retry_at_ms=?
           WHERE instance_id=? AND subscription_id=? AND version=?`,
          [next, retryAtMs, this.#instanceId, subscriptionId, expectedVersion],
        );
        return { deleted: false, failureCount: next };
      })
      .immediate();
  }

  /** Initializes `last_serial` on first switch-on so pre-existing backlog sends nothing. */
  getOrInitSerial(
    currentSerial: number,
    nowMs: number,
  ): { readonly lastSerial: number; readonly initialized: boolean } {
    return this.#db
      .transaction(() => {
        const existing = this.#db
          .query<{ last_serial: number }, [string]>(
            "SELECT last_serial FROM push_state WHERE instance_id=?",
          )
          .get(this.#instanceId);
        if (existing) {
          return {
            lastSerial: Number(existing.last_serial),
            initialized: false,
          };
        }
        this.#db.run(
          "INSERT INTO push_state(instance_id, last_serial, seeded_at_ms) VALUES (?, ?, ?)",
          [this.#instanceId, currentSerial, nowMs],
        );
        return { lastSerial: currentSerial, initialized: true };
      })
      .immediate();
  }

  setLastSerial(serial: number): void {
    this.#db.run(
      "UPDATE push_state SET last_serial=? WHERE instance_id=? AND last_serial<?",
      [serial, this.#instanceId, serial],
    );
  }

  setReadyPull(workId: string, repoId: string, expiresAtMs: number): void {
    this.#db.run(
      `INSERT INTO push_ready_pull(instance_id, work_id, repo_id, expires_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(instance_id, work_id) DO UPDATE
       SET repo_id=excluded.repo_id, expires_at_ms=excluded.expires_at_ms`,
      [this.#instanceId, workId, repoId, expiresAtMs],
    );
  }

  clearReadyPull(workId: string): void {
    this.#db.run(
      "DELETE FROM push_ready_pull WHERE instance_id=? AND work_id=?",
      [this.#instanceId, workId],
    );
  }

  replaceReadyPulls(
    entries: readonly {
      readonly workId: string;
      readonly repoId: string;
      readonly expiresAtMs: number;
    }[],
  ): void {
    this.#db
      .transaction(() => {
        this.#db.run("DELETE FROM push_ready_pull WHERE instance_id=?", [
          this.#instanceId,
        ]);
        for (const entry of entries) {
          this.#db.run(
            `INSERT INTO push_ready_pull(instance_id, work_id, repo_id, expires_at_ms)
             VALUES (?, ?, ?, ?)`,
            [this.#instanceId, entry.workId, entry.repoId, entry.expiresAtMs],
          );
        }
      })
      .immediate();
  }

  countReadyPulls(repoIds: readonly string[], nowMs: number): number {
    if (repoIds.length === 0) return 0;
    const row = this.#db
      .query<{ count: number }, [string, number, string]>(
        `SELECT COUNT(*) AS count FROM push_ready_pull
         WHERE instance_id=? AND expires_at_ms>?
           AND repo_id IN (SELECT value FROM json_each(?))`,
      )
      .get(this.#instanceId, nowMs, JSON.stringify(repoIds));
    return Number(row?.count ?? 0);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
