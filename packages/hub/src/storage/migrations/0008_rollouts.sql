-- What the Hub decides about a rolling upgrade. Every row belongs to the
-- directory partition, so each change is in the independent log before it is
-- committed here. A Hub that never starts a rollout keeps all of them empty.
CREATE TABLE rollout_state (
  p TEXT NOT NULL CHECK(p='directory'), singleton INTEGER NOT NULL CHECK(singleton=1),
  generation BIGINT NOT NULL CHECK(generation>=0),
  state TEXT NOT NULL CHECK(state IN ('idle','active','paused','halted')),
  transition_id TEXT, because TEXT, hub_digest TEXT NOT NULL,
  approved_by TEXT, approved_until_ms BIGINT, max_unavailable BIGINT NOT NULL CHECK(max_unavailable>=1),
  revocations_checked_ms BIGINT, revocations_due_ms BIGINT, revocation_floor BIGINT NOT NULL CHECK(revocation_floor>=0),
  PRIMARY KEY(p,singleton), CHECK((state='idle') = (transition_id IS NULL))
);
CREATE TABLE rollout_manifest (
  p TEXT NOT NULL CHECK(p='directory'), digest TEXT NOT NULL, sequence BIGINT NOT NULL,
  body TEXT NOT NULL, recorded_ms BIGINT NOT NULL, PRIMARY KEY(p,digest)
);
CREATE TABLE rollout_transition (
  p TEXT NOT NULL CHECK(p='directory'), transition_id TEXT NOT NULL, sequence BIGINT NOT NULL,
  body TEXT NOT NULL, recorded_ms BIGINT NOT NULL, PRIMARY KEY(p,transition_id), UNIQUE(p,sequence)
);
CREATE TABLE rollout_revocation (
  p TEXT NOT NULL CHECK(p='directory'), revocation_id TEXT NOT NULL, sequence BIGINT NOT NULL,
  body TEXT NOT NULL, recorded_ms BIGINT NOT NULL, PRIMARY KEY(p,revocation_id)
);
CREATE TABLE rollout_inventory (
  p TEXT NOT NULL CHECK(p='directory'), host_id TEXT NOT NULL, boot TEXT NOT NULL,
  packages TEXT NOT NULL, reported_ms BIGINT NOT NULL, PRIMARY KEY(p,host_id)
);
CREATE TABLE rollout_switch (
  p TEXT NOT NULL CHECK(p='directory'), reservation_id TEXT NOT NULL, host_id TEXT NOT NULL,
  generation BIGINT NOT NULL, transition_id TEXT NOT NULL, from_step TEXT NOT NULL, to_step TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('reserved','permitted','switched','unchanged','released')),
  boot TEXT NOT NULL, permission_id TEXT, expires_ms BIGINT NOT NULL, settled_ms BIGINT,
  PRIMARY KEY(p,reservation_id,host_id),
  CHECK((status IN ('reserved','permitted')) = (settled_ms IS NULL)),
  CHECK(status<>'permitted' OR permission_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_switch ON rollout_switch(p,host_id) WHERE settled_ms IS NULL;
CREATE TABLE rollout_handover (
  p TEXT NOT NULL CHECK(p='directory'), handover_id TEXT NOT NULL, generation BIGINT NOT NULL,
  transition_id TEXT NOT NULL, to_step TEXT NOT NULL, source_digest TEXT NOT NULL, target_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('prepared','completed','aborted')),
  prepared_ms BIGINT NOT NULL, expires_ms BIGINT NOT NULL, settled_ms BIGINT,
  PRIMARY KEY(p,handover_id), CHECK((status='prepared') = (settled_ms IS NULL))
);
CREATE UNIQUE INDEX one_handover ON rollout_handover(p) WHERE settled_ms IS NULL;
CREATE TABLE rollout_audit (
  p TEXT NOT NULL CHECK(p='directory'), op_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
  result TEXT NOT NULL, evidence TEXT NOT NULL, recorded_ms BIGINT NOT NULL, PRIMARY KEY(p,op_id)
);
CREATE INDEX rollout_audit_time ON rollout_audit(p,recorded_ms);
