-- A grouped Work read counts open issues from this index without their records.
CREATE INDEX open_work_groups ON source_item(repo,source_kind,workflow,p,item,evidence_rev)
  WHERE closed_ms IS NULL AND source_state IS NOT 'closed' AND source_state IS NOT 'merged'
    AND workflow IS NOT 'done' AND workflow IS NOT 'cancelled';

ALTER TABLE source_item ADD COLUMN assignee_id TEXT;

-- Older projections recover the ID from the trusted observation of their current assignee.
CREATE INDEX work_legacy_assignee ON observation(p,CASE WHEN json_valid(details) THEN json_extract(details,'$.observation.assigneeId') END,binding,revision)
  WHERE source='tracker' AND event_id LIKE 'trusted:%';

CREATE INDEX work_tracker_assignee ON source_item(p,assignee_id,repo);
CREATE INDEX work_forge_assignee ON source_item(p,lower(assignee),repo);
CREATE INDEX work_pickup_labels ON item_facet(value_text,p,item) WHERE facet='issue-label';
