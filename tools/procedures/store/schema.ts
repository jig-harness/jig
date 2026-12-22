/**
 * The store's one database schema. Facts are immutable rows; nothing here
 * holds a derived state. Long text (claims, recommendations, judge reasons,
 * snapshots) lives only in `bundles.content`, which expiry clears.
 */
import type { Migration } from "../../../plugin/shared/records/db.ts";

export const MIGRATIONS: readonly Migration[] = [
  {
    additive: false,
    sql: `
CREATE TABLE store_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  repository TEXT NOT NULL,
  revision INTEGER NOT NULL,
  expired_through TEXT,
  expired_at TEXT
);
CREATE TABLE studies (
  id TEXT PRIMARY KEY,
  sealed_at TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE TABLE bundles (
  study TEXT NOT NULL,
  digest TEXT NOT NULL,
  at TEXT NOT NULL,
  first_at TEXT NOT NULL,
  size INTEGER NOT NULL,
  content TEXT,
  expired_at TEXT,
  PRIMARY KEY (study, digest)
);
CREATE TABLE reservations (
  study TEXT NOT NULL,
  instance TEXT NOT NULL,
  case_id TEXT NOT NULL,
  arm TEXT NOT NULL,
  number INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (study, instance, case_id, arm, number)
);
CREATE TABLE settlements (
  study TEXT NOT NULL,
  instance TEXT NOT NULL,
  case_id TEXT NOT NULL,
  arm TEXT NOT NULL,
  number INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (study, instance, case_id, arm, number)
);
CREATE TABLE reconciliations (
  study TEXT NOT NULL,
  instance TEXT NOT NULL,
  case_id TEXT NOT NULL,
  arm TEXT NOT NULL,
  number INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (study, instance, case_id, arm, number)
);
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  body TEXT NOT NULL
);`,
  },
  {
    additive: true,
    sql: `
CREATE TABLE study_tokens (
  token TEXT PRIMARY KEY,
  study TEXT NOT NULL
);`,
  },
  {
    additive: true,
    sql: `
ALTER TABLE bundles ADD COLUMN content_first_at TEXT;
UPDATE bundles SET content_first_at = first_at WHERE content IS NOT NULL;`,
  },
];
