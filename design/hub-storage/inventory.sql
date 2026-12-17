-- Source-native identities, then grant-scoped, immutable query results.
CREATE TABLE source_item (
  p TEXT NOT NULL, item TEXT NOT NULL, source_kind TEXT NOT NULL CHECK(source_kind IN ('issue','pull')),
  source_state TEXT, repo TEXT, issue_key TEXT, pr_number BIGINT,
  family_revision TEXT NOT NULL, evidence_rev BIGINT NOT NULL, title TEXT,
  workflow TEXT, closed_ms BIGINT, priority INTEGER CHECK(priority BETWEEN 0 AND 4),
  epic_id TEXT, parent_id TEXT, assignee TEXT, author TEXT, draft INTEGER CHECK(draft IN (0,1)),
  comments BIGINT, unresolved BIGINT, mergeable_state TEXT, ci_status TEXT,
  additions BIGINT, deletions BIGINT, changed_files BIGINT,
  head_sha TEXT, base_sha TEXT, presence TEXT NOT NULL, readiness_expires BIGINT,
  -- Only a confirmed comparison can have a live approval deadline.
  approval_base_ref TEXT, approval_rev BIGINT, approval_observed_ms BIGINT, approval_expires BIGINT,
  approval_coverage TEXT CHECK(approval_coverage IN ('complete','partial','unknown')),
  forge_decision TEXT CHECK(forge_decision IN ('approved','changes-requested','review-required','none','unavailable')),
  CHECK(approval_expires IS NULL OR (source_kind='pull' AND head_sha IS NOT NULL AND base_sha IS NOT NULL
    AND approval_base_ref IS NOT NULL AND approval_rev IS NOT NULL AND approval_observed_ms IS NOT NULL
    AND forge_decision IS NOT NULL AND forge_decision<>'unavailable'
    AND approval_coverage IS NOT NULL
    AND approval_expires BETWEEN approval_observed_ms AND approval_observed_ms+600000)),
  PRIMARY KEY(p,item), UNIQUE(p,repo,pr_number), CHECK((source_kind='issue' AND source_state IS NOT NULL AND pr_number IS NULL)
    OR (source_kind='pull' AND repo IS NOT NULL AND pr_number IS NOT NULL))
);
CREATE INDEX issue_lookup ON source_item(p,issue_key,item);
CREATE INDEX epic_children ON source_item(p,epic_id,workflow,closed_ms,item);
CREATE INDEX recent_done ON source_item(p,closed_ms,item);
CREATE TABLE item_edge (
  p TEXT NOT NULL, item TEXT NOT NULL, relation TEXT NOT NULL, peer_p TEXT NOT NULL,
  peer TEXT NOT NULL, assertion_source TEXT NOT NULL, source_rev TEXT NOT NULL,
  PRIMARY KEY(p,item,relation,peer_p,peer,assertion_source)
);
CREATE INDEX incoming ON item_edge(peer_p,peer,relation,p,item);
CREATE TABLE item_facet (
  p TEXT NOT NULL, item TEXT NOT NULL, facet TEXT NOT NULL, value_text TEXT NOT NULL,
  PRIMARY KEY(p,item,facet,value_text)
);
CREATE INDEX by_value ON item_facet(p,facet,value_text,item);
CREATE TABLE query_snapshot (
  p TEXT NOT NULL, principal TEXT NOT NULL, grant_rev BIGINT NOT NULL, scope_digest TEXT NOT NULL,
  audience TEXT NOT NULL, operation TEXT NOT NULL, query_digest TEXT NOT NULL, watermark BIGINT NOT NULL,
  stream_heads TEXT NOT NULL, valid_until BIGINT NOT NULL,
  PRIMARY KEY(p,principal,grant_rev,scope_digest,audience,operation,query_digest,watermark),
  UNIQUE(p,watermark)
);
CREATE INDEX trim_pages ON query_snapshot(p,valid_until);
CREATE TABLE query_row (
  p TEXT NOT NULL, watermark BIGINT NOT NULL, sort_tuple TEXT NOT NULL, stable_id TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(p,watermark,sort_tuple,stable_id),
  FOREIGN KEY(p,watermark) REFERENCES query_snapshot(p,watermark) ON DELETE CASCADE
);
CREATE TABLE stream_delta (
  p TEXT NOT NULL, audience TEXT NOT NULL, stream_seq BIGINT NOT NULL, part INTEGER NOT NULL,
  revision BIGINT NOT NULL, binding TEXT NOT NULL, delta TEXT NOT NULL,
  PRIMARY KEY(p,audience,stream_seq,part,binding)
);
CREATE TABLE observation (
  p TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL, revision BIGINT NOT NULL,
  binding TEXT NOT NULL, occurred_ms BIGINT, observed_ms BIGINT NOT NULL, coverage TEXT NOT NULL,
  work_id TEXT, attempt_no BIGINT, generation BIGINT, host_id TEXT, run_id TEXT, parent_id TEXT,
  external_actor_id TEXT, principal_id TEXT, details TEXT NOT NULL, PRIMARY KEY(p,source,event_id,revision)
);
CREATE INDEX host_window ON observation(p,binding,host_id,occurred_ms,event_id);
CREATE INDEX work_history ON observation(p,work_id,attempt_no,generation,occurred_ms);
CREATE TABLE token_line (
  p TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL, revision BIGINT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 127), provider TEXT NOT NULL, model TEXT NOT NULL,
  stage TEXT, source_event_id TEXT, started_ms BIGINT NOT NULL, ended_ms BIGINT NOT NULL,
  input_tokens BIGINT NOT NULL, output_tokens BIGINT NOT NULL, cache_read BIGINT, cache_write BIGINT,
  reasoning BIGINT, CHECK(ended_ms>=started_ms AND input_tokens>=0 AND output_tokens>=0),
  PRIMARY KEY(p,source,event_id,revision,ordinal),
  FOREIGN KEY(p,source,event_id,revision) REFERENCES observation ON DELETE CASCADE
);
CREATE TABLE applied_bundle (
  p TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL, revision BIGINT NOT NULL,
  ordinal INTEGER NOT NULL, bundle_id TEXT NOT NULL, repo TEXT NOT NULL, commit_sha TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(p,source,event_id,revision,ordinal),
  FOREIGN KEY(p,source,event_id,revision) REFERENCES observation ON DELETE CASCADE
);
CREATE TABLE learning_signal (
  p TEXT NOT NULL, source TEXT NOT NULL, event_id TEXT NOT NULL, revision BIGINT NOT NULL,
  signal_id TEXT NOT NULL, category TEXT NOT NULL, target_ref TEXT NOT NULL, summary_digest TEXT NOT NULL,
  PRIMARY KEY(p,source,event_id,revision,signal_id),
  FOREIGN KEY(p,source,event_id,revision) REFERENCES observation ON DELETE CASCADE
);
CREATE TABLE charge (
  p TEXT NOT NULL CHECK(p='work'), provider TEXT NOT NULL, account_id TEXT NOT NULL, charge_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK(revision>0), binding TEXT NOT NULL, work_id TEXT,
  occurred_ms BIGINT NOT NULL, merge_ms BIGINT, amount_micro BIGINT NOT NULL CHECK(amount_micro>=0),
  currency TEXT NOT NULL CHECK(length(currency)=3),
  conflicted INTEGER NOT NULL DEFAULT 0 CHECK(conflicted IN (0,1)), PRIMARY KEY(p,provider,account_id,charge_id)
);
CREATE TABLE period_summary (
  p TEXT NOT NULL, binding TEXT NOT NULL, resolution TEXT NOT NULL, start_ms BIGINT NOT NULL,
  measure TEXT NOT NULL, definition TEXT NOT NULL, dimensions TEXT NOT NULL, revision BIGINT NOT NULL,
  stats TEXT NOT NULL, withdrawn_ms BIGINT,
  PRIMARY KEY(p,binding,resolution,start_ms,measure,definition,dimensions)
);
