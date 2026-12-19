CREATE TABLE recovery_payload (
  instance_id TEXT NOT NULL REFERENCES coordinator,
  digest TEXT NOT NULL,
  bytes BYTEA NOT NULL,
  PRIMARY KEY (instance_id, digest)
);
