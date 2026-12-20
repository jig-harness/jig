-- The repositories a fact about work tells something about, as they were known
-- when it was recorded. A row without them counts for every input of its work.
ALTER TABLE observation ADD COLUMN boundary TEXT;
ALTER TABLE charge ADD COLUMN boundary TEXT;
-- What is left of measured evidence once its 28 days are over: enough to know
-- it again, and nothing that could be read from it. It lives as long as the
-- daily total it was counted in.
CREATE TABLE trimmed_evidence (
  p TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL, revision BIGINT NOT NULL CHECK(revision>0),
  kind TEXT NOT NULL, boundary TEXT NOT NULL, digest TEXT NOT NULL, counted_ms BIGINT NOT NULL,
  disputed INTEGER NOT NULL CHECK(disputed IN (0,1)),
  PRIMARY KEY(p,source,event_id,revision)
);
CREATE INDEX trimmed_day ON trimmed_evidence(p,kind,counted_ms);
-- Every day before `day_ms` and month before `month_ms` has its totals stored.
CREATE TABLE measurement_progress (
  p TEXT PRIMARY KEY, day_ms BIGINT NOT NULL, month_ms BIGINT NOT NULL
);
-- How far the rows of a purge are removed: up to `position`, or all of them
-- when that is null.
CREATE TABLE measurement_erasure (
  p TEXT NOT NULL, object_id TEXT NOT NULL, through_ms BIGINT NOT NULL, position TEXT,
  PRIMARY KEY(p,object_id)
);
-- Only the identity digest survives an erased tracker history event, so a
-- trusted read cannot restore the event after its issue changes repositories.
CREATE TABLE erased_tracker_event (
  p TEXT NOT NULL, event_digest TEXT NOT NULL,
  PRIMARY KEY(p,event_digest)
);
-- An event is counted when it occurred, or when it was seen if nobody said.
CREATE INDEX observation_counted ON observation(p,COALESCE(occurred_ms,observed_ms),source,event_id);
CREATE INDEX observation_event ON observation(p,event_id);
CREATE INDEX observation_run ON observation(p,run_id) WHERE run_id IS NOT NULL;
CREATE INDEX observation_parent ON observation(p,parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX charge_pending_work ON charge(p,work_id) WHERE merge_ms IS NULL;
CREATE INDEX summary_period ON period_summary(p,resolution,start_ms);
