// Scope: ephemeral local SQLite store for Web Push device subscriptions,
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

export interface StoredPushSubscription {
  readonly instanceId: string;
  readonly viewer: string;
  readonly subscriptionId: string;
  readonly sessionHash: string | null;
  readonly grantRevision: number;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
  readonly eventKinds: readonly PushEventKind[];
  readonly createdAtMs: number;
  readonly subscribedSerial: number;
  readonly lastDeliveredAtMs: number | null;
  readonly failureCount: number;
  readonly nextRetryAtMs: number | null;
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
  session_hash: string | null;
  grant_revision: number;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
  event_kinds: string;
  created_at_ms: number;
  subscribed_serial: number;
  last_delivered_at_ms: number | null;
  failure_count: number;
  next_retry_at_ms: number | null;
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

function toSubscription(row: RawSubscriptionRow): StoredPushSubscription {
  return {
    instanceId: row.instance_id,
    viewer: row.viewer,
    subscriptionId: row.subscription_id,
    sessionHash: row.session_hash,
    grantRevision: Number(row.grant_revision),
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    authSecret: row.auth_secret,
    eventKinds: parseKinds(row.event_kinds),
    createdAtMs: Number(row.created_at_ms),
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
  UNIQUE(instance_id, viewer, endpoint)
);
CREATE INDEX IF NOT EXISTS push_sub_by_id
  ON push_subscription(instance_id, subscription_id);
CREATE TABLE IF NOT EXISTS push_delivered (
  instance_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  delivered_at_ms INTEGER NOT NULL,
  PRIMARY KEY(instance_id, subscription_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS push_delivered_age
  ON push_delivered(instance_id, delivered_at_ms);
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
    if (path !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(SCHEMA);
  }

  countForViewer(viewer: string): number {
    const row = this.#db
      .query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM push_subscription WHERE instance_id=? AND viewer=?",
      )
      .get(this.#instanceId, viewer);
    return Number(row?.count ?? 0);
  }

  hasSubscriptions(): boolean {
    const row = this.#db
      .query<{ one: number }, [string]>(
        "SELECT 1 AS one FROM push_subscription WHERE instance_id=? LIMIT 1",
      )
      .get(this.#instanceId);
    return row !== null;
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

  upsertSubscription(input: UpsertSubscriptionInput): UpsertSubscriptionResult {
    const kindsJson = JSON.stringify(input.eventKinds);
    return this.#db
      .transaction((): UpsertSubscriptionResult => {
        const existing = this.#db
          .query<{ subscription_id: string }, [string, string, string]>(
            "SELECT subscription_id FROM push_subscription WHERE instance_id=? AND viewer=? AND endpoint=?",
          )
          .get(this.#instanceId, input.viewer, input.endpoint);
        if (existing) {
          this.#db.run(
            `UPDATE push_subscription
             SET session_hash=?, grant_revision=?, p256dh=?, auth_secret=?,
                 event_kinds=?, failure_count=0, next_retry_at_ms=NULL
             WHERE instance_id=? AND viewer=? AND subscription_id=?`,
            [
              input.sessionHash,
              input.grantRevision,
              input.p256dh,
              input.authSecret,
              kindsJson,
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
        const current = this.countForViewer(input.viewer);
        if (current >= MAX_PUSH_DEVICES_PER_VIEWER)
          return { ok: false, code: "device-limit-reached" };
        const subscriptionId = `ps-${randomUUID().replaceAll("-", "")}`;
        this.#db.run(
          `INSERT INTO push_subscription(
             instance_id, viewer, subscription_id, session_hash, grant_revision,
             endpoint, p256dh, auth_secret, event_kinds, created_at_ms,
             subscribed_serial, last_delivered_at_ms, failure_count, next_retry_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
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
      "DELETE FROM push_delivered WHERE instance_id=? AND subscription_id=?",
      [this.#instanceId, subscriptionId],
    );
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

  recordSuccess(
    subscriptionId: string,
    dedupKeys: readonly string[],
    nowMs: number,
  ): void {
    this.#db
      .transaction(() => {
        for (const key of dedupKeys) {
          this.#db.run(
            `INSERT OR IGNORE INTO push_delivered(instance_id, subscription_id, dedup_key, delivered_at_ms)
             VALUES (?, ?, ?, ?)`,
            [this.#instanceId, subscriptionId, key, nowMs],
          );
        }
        this.#db.run(
          `UPDATE push_subscription
           SET last_delivered_at_ms=?, failure_count=0, next_retry_at_ms=NULL
           WHERE instance_id=? AND subscription_id=?`,
          [nowMs, this.#instanceId, subscriptionId],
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
      })
      .immediate();
  }

  recordRateLimit(subscriptionId: string, retryAtMs: number): void {
    this.#db.run(
      `UPDATE push_subscription SET next_retry_at_ms=?
       WHERE instance_id=? AND subscription_id=?`,
      [retryAtMs, this.#instanceId, subscriptionId],
    );
  }

  recordFailure(
    subscriptionId: string,
    retryAtMs: number | null,
  ): { readonly deleted: boolean; readonly failureCount: number } {
    return this.#db
      .transaction(() => {
        const row = this.#db
          .query<{ failure_count: number }, [string, string]>(
            "SELECT failure_count FROM push_subscription WHERE instance_id=? AND subscription_id=?",
          )
          .get(this.#instanceId, subscriptionId);
        if (!row) return { deleted: true, failureCount: 0 };
        const next = Number(row.failure_count) + 1;
        if (next >= MAX_CONSECUTIVE_FAILURES) {
          this.#deleteOne(subscriptionId);
          return { deleted: true, failureCount: next };
        }
        this.#db.run(
          `UPDATE push_subscription SET failure_count=?, next_retry_at_ms=?
           WHERE instance_id=? AND subscription_id=?`,
          [next, retryAtMs, this.#instanceId, subscriptionId],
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
