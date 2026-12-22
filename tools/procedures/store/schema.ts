/**
 * The store's one database schema. Facts are immutable rows; nothing here
 * holds a derived state. Long text (claims, recommendations, judge reasons,
 * snapshots) lives only in `bundles.content`, which expiry clears.
 */
import type { Migration } from "../../../plugin/shared/records/db.ts";

/**
 * Conservative availability instant for a v2 bundle row whose content is
 * present. When expiry never ran or the bundle was first recorded after the
 * cutoff, its bytes have been live since `first_at`. When `first_at` is at or
 * before `expired_through`, v2 did not distinguish a row retained across
 * expiry from one expired and later restored, so use `at` (if post-cutoff) to
 * avoid exposing restored bytes in earlier views, or `NULL` otherwise.
 */
export const V2_CONTENT_FIRST_AT_SQL = `CASE
  WHEN (SELECT expired_through FROM store_meta WHERE id = 1) IS NULL
    OR first_at > (SELECT expired_through FROM store_meta WHERE id = 1)
  THEN first_at
  WHEN at > (SELECT expired_through FROM store_meta WHERE id = 1)
  THEN at
  ELSE NULL
END`;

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
    // Older connections that are already open must also stop reading or
    // restoring bundle bytes without the availability timestamp.
    additive: false,
    sql: `
ALTER TABLE bundles RENAME TO bundle_contents;
ALTER TABLE bundle_contents ADD COLUMN content_first_at TEXT;
UPDATE bundle_contents
SET content_first_at = ${V2_CONTENT_FIRST_AT_SQL}
WHERE content IS NOT NULL;`,
  },
];
