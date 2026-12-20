-- A revoked host's reservation can reach an administrator without ever
-- receiving an invocation. Rebuild the table with its dependent keys intact.
CREATE TEMP TABLE saved_exclusive_target AS SELECT * FROM exclusive_target;
DROP TABLE exclusive_target;
CREATE TEMP TABLE saved_effect_recovery AS SELECT * FROM effect_recovery;
DROP TABLE effect_recovery;
CREATE TEMP TABLE saved_effect_evidence AS SELECT * FROM effect_evidence;
DROP TABLE effect_evidence;
ALTER TABLE effect RENAME TO saved_effect;
CREATE TABLE effect (
  p TEXT NOT NULL, reservation TEXT NOT NULL, work_id TEXT NOT NULL, attempt_no BIGINT NOT NULL,
  invocation TEXT, effect_kind TEXT NOT NULL, target_body TEXT NOT NULL, digest TEXT NOT NULL,
  expires_ms BIGINT NOT NULL, status TEXT NOT NULL, evidence TEXT NOT NULL, consumed_ms BIGINT,
  escalation_cause TEXT,
  PRIMARY KEY(p,reservation), UNIQUE(p,invocation), UNIQUE(p,work_id,attempt_no,reservation),
  FOREIGN KEY(p,work_id,attempt_no) REFERENCES attempt,
  CHECK(effect_kind IN ('launch','git.push','forge.write','tracker.write','pr.merge')),
  CHECK(escalation_cause IS NULL OR escalation_cause='host-revoked'),
  CHECK(escalation_cause IS NULL OR status IN ('escalated','operator-resolved')),
  CHECK((invocation IS NULL) = (status IN ('reserved','abandoned'))
    OR (invocation IS NULL AND status IN ('escalated','operator-resolved')
        AND escalation_cause IS NOT NULL AND escalation_cause='host-revoked')),
  CHECK((consumed_ms IS NULL) = (invocation IS NULL)),
  CHECK(consumed_ms IS NULL OR consumed_ms>=0),
  CHECK(invocation IS NULL OR length(invocation)=32),
  CHECK(effect_kind='launch' OR status NOT IN ('possibly-started','running','settled')),
  CHECK(effect_kind<>'launch' OR status NOT IN ('possibly-sent','confirmed-applied')),
  CHECK(status IN ('reserved','abandoned','possibly-started','running','settled','possibly-sent',
    'confirmed-applied','confirmed-absent','definite-refusal','escalated','operator-resolved'))
);
INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
SELECT p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms FROM saved_effect;
DROP TABLE saved_effect;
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
CREATE TABLE effect_recovery (
  p TEXT NOT NULL CHECK (p='work'), reservation TEXT NOT NULL,
  evidence_rev BIGINT NOT NULL CHECK (evidence_rev>0),
  evidence_deadline_ms BIGINT NOT NULL CHECK (evidence_deadline_ms>=0),
  consume_anchor_seq BIGINT CHECK (consume_anchor_seq>=0),
  burn_retry_seq BIGINT CHECK (burn_retry_seq>=0), burn_retry_digest TEXT,
  CHECK ((burn_retry_seq IS NULL)=(burn_retry_digest IS NULL)),
  PRIMARY KEY(p,reservation), FOREIGN KEY(p,reservation) REFERENCES effect(p,reservation)
);
CREATE TABLE effect_evidence (
  p TEXT NOT NULL CHECK (p='work'), reservation TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision>0), digest TEXT NOT NULL,
  PRIMARY KEY(p,reservation,revision), FOREIGN KEY(p,reservation) REFERENCES effect(p,reservation)
);
INSERT INTO exclusive_target SELECT * FROM saved_exclusive_target;
DROP TABLE saved_exclusive_target;
INSERT INTO effect_recovery SELECT * FROM saved_effect_recovery;
DROP TABLE saved_effect_recovery;
INSERT INTO effect_evidence SELECT * FROM saved_effect_evidence;
DROP TABLE saved_effect_evidence;
