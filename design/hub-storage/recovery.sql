-- The serial position orders decisions whose read/write sets cross partitions.
CREATE TABLE recovery_position (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  fence BIGINT NOT NULL CHECK (fence>0),
  epoch BIGINT NOT NULL CHECK (epoch>=0),
  serial BIGINT NOT NULL CHECK (serial>=0),
  op_id TEXT,
  CHECK ((serial=0)=(op_id IS NULL))
);
CREATE TABLE spent_admission (
  operation TEXT NOT NULL, identity TEXT NOT NULL,
  caller TEXT NOT NULL, request_id TEXT NOT NULL, invocation TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(operation,identity), UNIQUE(operation,caller,request_id), UNIQUE(operation,invocation)
);
CREATE TABLE attempt_recovery (
  p TEXT NOT NULL CHECK (p='work'), work_id TEXT NOT NULL, attempt_no BIGINT NOT NULL,
  offer_id TEXT NOT NULL, grant_rev BIGINT NOT NULL CHECK (grant_rev>0),
  PRIMARY KEY(p,work_id,attempt_no), FOREIGN KEY(p,work_id,attempt_no) REFERENCES attempt(p,work_id,attempt_no),
  FOREIGN KEY(p,offer_id) REFERENCES offer(p,offer_id)
);
CREATE TABLE effect_recovery (
  p TEXT NOT NULL CHECK (p='work'), reservation TEXT NOT NULL,
  evidence_rev BIGINT NOT NULL CHECK (evidence_rev>0),
  evidence_deadline_ms BIGINT NOT NULL CHECK (evidence_deadline_ms>=0),
  consume_anchor_seq BIGINT CHECK (consume_anchor_seq>=0),
  burn_retry_seq BIGINT CHECK (burn_retry_seq>=0), burn_retry_digest TEXT,
  CHECK ((burn_retry_seq IS NULL)=(burn_retry_digest IS NULL)),
  PRIMARY KEY(p,reservation), FOREIGN KEY(p,reservation) REFERENCES effect(p,reservation)
);
CREATE TABLE journal_invocation (
  p TEXT NOT NULL CHECK (p='work'), host_id TEXT NOT NULL, boot TEXT NOT NULL,
  invocation TEXT NOT NULL, reservation TEXT NOT NULL,
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('consume-pending','handoff-started','burned-unused')),
  PRIMARY KEY(p,host_id,boot,invocation)
);
CREATE TABLE effect_evidence (
  p TEXT NOT NULL CHECK (p='work'), reservation TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision>0), digest TEXT NOT NULL,
  PRIMARY KEY(p,reservation,revision), FOREIGN KEY(p,reservation) REFERENCES effect(p,reservation)
);
CREATE TABLE applied_purge (
  object_id TEXT PRIMARY KEY NOT NULL, through_rev BIGINT NOT NULL CHECK (through_rev>0)
);
