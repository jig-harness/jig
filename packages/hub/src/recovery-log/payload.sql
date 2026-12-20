CREATE TABLE recovery_payload (
  instance_id TEXT NOT NULL REFERENCES coordinator,
  digest TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  PRIMARY KEY (instance_id, digest)
);

-- Sensitive evidence is never part of decided_transition or recovery_payload.
CREATE TABLE recovery_evidence (
  instance_id TEXT NOT NULL REFERENCES coordinator,
  object_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  PRIMARY KEY (instance_id, object_id, revision)
);
-- The run of the hub that last served, kept outside its database and backups.
CREATE TABLE recovery_run (
  instance_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator,
  coordinator_fence_token BIGINT NOT NULL CHECK (coordinator_fence_token > 0),
  stopped_commits BIGINT CHECK (stopped_commits >= 0)
);
