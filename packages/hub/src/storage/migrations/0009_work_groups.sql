-- A grouped Work read counts open issues from this index without their records.
CREATE INDEX open_work_groups ON source_item(repo,source_kind,workflow,p,item,evidence_rev)
  WHERE closed_ms IS NULL AND source_state IS NOT 'closed' AND source_state IS NOT 'merged'
    AND workflow IS NOT 'done' AND workflow IS NOT 'cancelled';
