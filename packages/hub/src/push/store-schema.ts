// Scope: SQLite DDL for the companion local Web Push database (`<databasePath>.push`).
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
