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
