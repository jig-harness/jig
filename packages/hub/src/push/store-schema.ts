// Scope: SQLite DDL for the companion local Web Push database (`<databasePath>.push`),
// and how long it keeps the receipts of what a device was told.
import type { Database } from "bun:sqlite";

export const DELIVERED_RETENTION_MS = 30 * 24 * 3_600_000;
const MAX_DELIVERED_ROWS = 50_000;
/** For this long a question, or the end of its time, is news. */
export const TOPIC_NEWS_MS = 24 * 3_600_000;

/** Drops old receipts, and the oldest of too many. The receipt of a question
 * that is still news always stays, or it would be told a second time. */
export function pruneReceipts(
  db: Database,
  instanceId: string,
  nowMs: number,
): void {
  db.run(
    "DELETE FROM push_delivered WHERE instance_id=? AND delivered_at_ms<?",
    [instanceId, nowMs - DELIVERED_RETENTION_MS],
  );
  db.run(
    `DELETE FROM push_delivered WHERE rowid IN (
       SELECT rowid FROM push_delivered WHERE instance_id=?
       ORDER BY delivered_at_ms DESC LIMIT -1 OFFSET ?
     ) AND (dedup_key NOT LIKE 'topic-%' OR delivered_at_ms<?)`,
    [instanceId, MAX_DELIVERED_ROWS, nowMs - TOPIC_NEWS_MS],
  );
}

export const PUSH_STORE_SCHEMA = `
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
CREATE TABLE IF NOT EXISTS push_reviewer_alarm (
  instance_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  incident_ms INTEGER NOT NULL,
  PRIMARY KEY (instance_id, repo_id)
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
CREATE TABLE IF NOT EXISTS push_seed (
  instance_id TEXT PRIMARY KEY,
  serial INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  clearing_ready INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS push_seed_pull (
  instance_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  expires_at_ms INTEGER,
  keys TEXT NOT NULL,
  PRIMARY KEY(instance_id, work_id)
);
`;
