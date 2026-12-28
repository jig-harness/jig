-- The Push seed boundary that the companion store has not sealed yet. A
-- restart resumes this capture at the same serial instead of taking a later
-- boundary and counting the decisions in between as backlog.
CREATE TABLE push_seed_boundary (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  serial BIGINT NOT NULL CHECK (serial>=0),
  at_ms BIGINT NOT NULL CHECK (at_ms>=0)
);
CREATE TABLE push_seed_capture (
  work_id TEXT PRIMARY KEY NOT NULL,
  repo_id TEXT NOT NULL,
  expires_at_ms BIGINT CHECK (expires_at_ms IS NULL OR expires_at_ms>=0),
  keys TEXT NOT NULL CHECK (json_valid(keys))
);
