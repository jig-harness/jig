-- Design scratch schema for a fresh instance. Both engines run its tables
-- and indexes; the consumed-time trigger below is SQLite's spelling, and
-- PostgreSQL installs its own form in its place (trial/consumed-time.ts).
-- Run independently from anchor.sql.
CREATE TABLE instance_root (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1), instance_id TEXT UNIQUE NOT NULL,
  generation BIGINT NOT NULL CHECK (generation>0), manifest_digest TEXT NOT NULL,
  quarantine_until BIGINT NOT NULL
);
CREATE TABLE partition_head (
  p TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('directory','work','repo','tracker','host')),
  applied_seq BIGINT NOT NULL CHECK (applied_seq>=0), op_id TEXT, entry_digest TEXT,
  CHECK ((kind='work')=(p='work')), CHECK ((kind='directory')=(p='directory'))
);
CREATE TABLE replay (
  caller TEXT NOT NULL, operation TEXT NOT NULL, retry_key TEXT NOT NULL,
  p TEXT NOT NULL REFERENCES partition_head, payload_digest TEXT NOT NULL,
  op_id TEXT NOT NULL UNIQUE, outcome TEXT NOT NULL, retain_until BIGINT,
  message_id TEXT, received_ms BIGINT NOT NULL CHECK(received_ms>=0), PRIMARY KEY(caller,operation,retry_key),
  CHECK(operation NOT IN ('OP-SRC-05','OP-SRC-06','OP-SRC-07') OR message_id IS NOT NULL)
);
CREATE UNIQUE INDEX replay_message ON replay(caller,operation,message_id) WHERE message_id IS NOT NULL;
CREATE INDEX replay_expiry ON replay(p,retain_until) WHERE retain_until IS NOT NULL;
CREATE TABLE access_revision (
  p TEXT NOT NULL, subject TEXT NOT NULL, grant_rev BIGINT NOT NULL, incarnation TEXT,
  scope_digest TEXT NOT NULL, scope_body TEXT NOT NULL, expires_ms BIGINT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), PRIMARY KEY(p,subject)
);
CREATE TABLE scope_member (
  p TEXT NOT NULL, subject TEXT NOT NULL, grant_rev BIGINT NOT NULL, scope_digest TEXT NOT NULL,
  facet TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY(p,subject,grant_rev,scope_digest,facet,resource)
);
CREATE TABLE propagation (
  p TEXT NOT NULL, subject TEXT NOT NULL, revision BIGINT NOT NULL,
  destination TEXT NOT NULL, change_body TEXT NOT NULL, confirmed_ms BIGINT,
  PRIMARY KEY(p,subject,revision,destination)
);
CREATE INDEX unfinished ON propagation(p,revision) WHERE confirmed_ms IS NULL;
CREATE TABLE host_profile (
  p TEXT NOT NULL, host_id TEXT NOT NULL, host_kind TEXT NOT NULL CHECK(host_kind IN ('personal','shared')),
  owner_principal_id TEXT, slots INTEGER NOT NULL CHECK(slots BETWEEN 0 AND 200),
  revision BIGINT NOT NULL, config_rev BIGINT NOT NULL, profile TEXT NOT NULL,
  CHECK(host_kind<>'shared' OR owner_principal_id IS NULL), PRIMARY KEY(p,host_id)
);
CREATE INDEX host_owner ON host_profile(p,owner_principal_id,host_id);
CREATE TABLE credential (
  p TEXT NOT NULL, credential_id TEXT NOT NULL, subject TEXT NOT NULL, secret_hash TEXT NOT NULL,
  kind TEXT NOT NULL, predecessor TEXT, correlation TEXT, scope_body TEXT NOT NULL,
  expires_ms BIGINT NOT NULL, revoked_ms BIGINT, PRIMARY KEY(p,credential_id), UNIQUE(p,secret_hash)
);
CREATE INDEX token_list ON credential(p,subject,credential_id);
CREATE TABLE incarnation_history (
  p TEXT NOT NULL, host_id TEXT NOT NULL, boot TEXT NOT NULL, retired_ms BIGINT, PRIMARY KEY(p,host_id,boot)
);
CREATE UNIQUE INDEX one_boot ON incarnation_history(p,host_id) WHERE retired_ms IS NULL;
CREATE TABLE signature_nonce (
  p TEXT NOT NULL, key_id TEXT NOT NULL, nonce TEXT NOT NULL, expires_ms BIGINT NOT NULL,
  PRIMARY KEY(p,key_id,nonce)
);
CREATE INDEX nonce_trim ON signature_nonce(p,expires_ms);
CREATE TABLE burn_anchor (
  p TEXT NOT NULL CHECK(p='work'), host_id TEXT NOT NULL, boot TEXT NOT NULL,
  seq BIGINT NOT NULL CHECK(seq>=0), tip_digest TEXT NOT NULL, PRIMARY KEY(p,host_id,boot,seq)
);
CREATE TABLE source_fence (
  p TEXT NOT NULL, target TEXT NOT NULL, latest BIGINT NOT NULL, PRIMARY KEY(p,target)
);
CREATE TABLE invalidation (
  p TEXT NOT NULL, target TEXT NOT NULL, watermark BIGINT NOT NULL, delta TEXT NOT NULL,
  applied_ms BIGINT, PRIMARY KEY(p,target,watermark)
);
CREATE INDEX invalidation_due ON invalidation(p,target,watermark) WHERE applied_ms IS NULL;
CREATE TABLE work_input (
  p TEXT NOT NULL CHECK(p='work'), source_p TEXT NOT NULL, target TEXT NOT NULL,
  applied BIGINT NOT NULL, evidence_rev BIGINT NOT NULL, value_body TEXT NOT NULL,
  PRIMARY KEY(p,source_p,target)
);
CREATE TABLE work_order (
  p TEXT NOT NULL CHECK(p='work'), work_id TEXT NOT NULL, target TEXT NOT NULL, evidence_rev BIGINT NOT NULL,
  evaluation BIGINT NOT NULL, next_due BIGINT, remaining BIGINT NOT NULL CHECK(remaining>=0),
  eligibility TEXT NOT NULL, PRIMARY KEY(p,work_id)
);
CREATE INDEX next_order ON work_order(p,next_due,work_id) WHERE next_due IS NOT NULL;
CREATE INDEX target_orders ON work_order(p,target,work_id);
CREATE TABLE owner_lease (
  p TEXT NOT NULL CHECK(p='work') REFERENCES partition_head, repo TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK(generation>0), lease_id TEXT NOT NULL,
  host_id TEXT NOT NULL, boot TEXT NOT NULL, grant_rev BIGINT NOT NULL,
  expires_ms BIGINT NOT NULL, released_ms BIGINT,
  PRIMARY KEY(p,repo), UNIQUE(p,lease_id)
);
CREATE TABLE offer (
  p TEXT NOT NULL, offer_id TEXT NOT NULL, host_id TEXT NOT NULL, boot TEXT NOT NULL,
  work_id TEXT NOT NULL, grant_rev BIGINT NOT NULL, evaluation BIGINT NOT NULL, status TEXT NOT NULL,
  expires_ms BIGINT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(p,offer_id),
  FOREIGN KEY(p,work_id) REFERENCES work_order
);
CREATE INDEX offers_due ON offer(p,host_id,status,expires_ms,offer_id);
CREATE INDEX work_offers ON offer(p,work_id,status,offer_id);
CREATE TABLE attempt (
  p TEXT NOT NULL, work_id TEXT NOT NULL, attempt_no BIGINT NOT NULL, host_id TEXT NOT NULL, boot TEXT NOT NULL,
  generation BIGINT NOT NULL, lease_id TEXT NOT NULL, expires_ms BIGINT NOT NULL,
  patch_digest TEXT, proposal TEXT, terminal TEXT, granted_ms BIGINT NOT NULL CHECK(granted_ms>=0),
  PRIMARY KEY(p,work_id,attempt_no), UNIQUE(p,lease_id),
  FOREIGN KEY(p,work_id) REFERENCES work_order
);
CREATE UNIQUE INDEX one_attempt ON attempt(p,work_id) WHERE terminal IS NULL;
CREATE INDEX host_attempts ON attempt(p,host_id,boot,work_id,attempt_no);
CREATE TABLE control_request (
  p TEXT NOT NULL CHECK(p='work'), request_id TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL,
  actor TEXT NOT NULL, revision BIGINT NOT NULL, arguments TEXT NOT NULL, disposition TEXT,
  PRIMARY KEY(p,request_id)
);
CREATE INDEX active_controls ON control_request(p,target,action) WHERE disposition IS NULL;
CREATE TABLE effect (
  p TEXT NOT NULL, reservation TEXT NOT NULL, work_id TEXT NOT NULL, attempt_no BIGINT NOT NULL,
  invocation TEXT, effect_kind TEXT NOT NULL, target_body TEXT NOT NULL, digest TEXT NOT NULL,
  expires_ms BIGINT NOT NULL, status TEXT NOT NULL, evidence TEXT NOT NULL, consumed_ms BIGINT,
  PRIMARY KEY(p,reservation), UNIQUE(p,invocation), UNIQUE(p,work_id,attempt_no,reservation),
  FOREIGN KEY(p,work_id,attempt_no) REFERENCES attempt,
  CHECK(effect_kind IN ('launch','git.push','forge.write','tracker.write','pr.merge')),
  CHECK(CASE WHEN invocation IS NULL THEN status IN ('reserved','abandoned','escalated','operator-resolved')
    ELSE status NOT IN ('reserved','abandoned') END),
  CHECK((consumed_ms IS NULL) = (invocation IS NULL)),
  CHECK(consumed_ms IS NULL OR consumed_ms>=0),
  CHECK(invocation IS NULL OR length(invocation)=32),
  CHECK(effect_kind='launch' OR status NOT IN ('possibly-started','running','settled')),
  CHECK(effect_kind<>'launch' OR status NOT IN ('possibly-sent','confirmed-applied')),
  CHECK(status IN ('reserved','abandoned','possibly-started','running','settled','possibly-sent',
    'confirmed-applied','confirmed-absent','definite-refusal','escalated','operator-resolved'))
);
-- SQLite's spelling; PostgreSQL installs a native trigger in its place
-- (trial/consumed-time.ts).
CREATE TRIGGER effect_consumed_ms_stable
BEFORE UPDATE OF consumed_ms ON effect
WHEN OLD.consumed_ms IS NOT NULL AND NEW.consumed_ms IS NOT OLD.consumed_ms
BEGIN
  SELECT RAISE(ABORT, 'effect consumed time is immutable');
END;
CREATE INDEX attempt_effects ON effect(p,work_id,attempt_no,status,reservation);
CREATE INDEX expiry_due ON effect(p,status,expires_ms,reservation);
CREATE TABLE exclusive_target (
  p TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL,
  work_id TEXT NOT NULL, attempt_no BIGINT NOT NULL, reservation TEXT,
  PRIMARY KEY(p,resource_kind,resource_id), FOREIGN KEY(p,work_id,attempt_no) REFERENCES attempt,
  FOREIGN KEY(p,work_id,attempt_no,reservation) REFERENCES effect(p,work_id,attempt_no,reservation)
);
CREATE INDEX held_targets ON exclusive_target(p,work_id,attempt_no,reservation);
CREATE TABLE event_record (
  p TEXT NOT NULL, family TEXT NOT NULL, entity TEXT NOT NULL, revision BIGINT NOT NULL,
  binding TEXT NOT NULL, occurred_ms BIGINT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(p,family,entity,revision)
);
CREATE INDEX by_binding ON event_record(p,family,binding,occurred_ms,entity);
CREATE TABLE pending_delivery (
  p TEXT NOT NULL, delivery_id TEXT NOT NULL, occurrence TEXT NOT NULL, destination TEXT NOT NULL,
  first_send BIGINT, due_ms BIGINT, arguments TEXT NOT NULL, receipt TEXT,
  PRIMARY KEY(p,delivery_id), UNIQUE(p,destination,occurrence)
);
CREATE INDEX next_delivery ON pending_delivery(p,due_ms,delivery_id) WHERE due_ms IS NOT NULL;
