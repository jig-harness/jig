-- Independent store only. Advance the instance token before consulting any tail.
CREATE TABLE coordinator (
  instance_id TEXT PRIMARY KEY NOT NULL, coordinator_fence_token BIGINT NOT NULL CHECK(coordinator_fence_token>0),
  recovery_epoch BIGINT NOT NULL CHECK(recovery_epoch>=0)
);
CREATE TABLE anchor_head (
  instance_id TEXT NOT NULL REFERENCES coordinator, p TEXT NOT NULL, seq BIGINT NOT NULL CHECK(seq>=0),
  digest TEXT NOT NULL, PRIMARY KEY(instance_id,p)
);
CREATE TABLE recovery_entry (
  instance_id TEXT NOT NULL, p TEXT NOT NULL, seq BIGINT NOT NULL, coordinator_fence_token BIGINT NOT NULL,
  prev_seq BIGINT NOT NULL CHECK(prev_seq=seq-1), prev_digest TEXT NOT NULL, entry_digest TEXT NOT NULL,
  version INTEGER NOT NULL, op_id TEXT NOT NULL, retry_key TEXT, payload_digest TEXT NOT NULL,
  decided_transition TEXT NOT NULL, PRIMARY KEY(instance_id,p,seq), UNIQUE(instance_id,p,op_id),
  FOREIGN KEY(instance_id,p) REFERENCES anchor_head
);
CREATE TABLE purge_marker (
  instance_id TEXT NOT NULL, object_id TEXT NOT NULL, through_rev BIGINT NOT NULL,
  recorded_ms BIGINT NOT NULL, PRIMARY KEY(instance_id,object_id)
);
