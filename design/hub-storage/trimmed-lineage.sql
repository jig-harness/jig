-- What is left of trimmed evidence also names the run it was about, the run
-- above it, and whether its figures held those of the runs below: a JSON
-- object, `{}` for evidence that names no run. Without it a run or claim
-- reported after its relative was trimmed would count again. A row trimmed
-- before the Hub kept this has none: upkeep withdraws the run and claim totals
-- of its day once and then marks it `{"unknown":true}`.
ALTER TABLE trimmed_evidence ADD COLUMN lineage TEXT;
CREATE INDEX trimmed_run ON trimmed_evidence(p,json_extract(lineage,'$.run'))
  WHERE json_extract(lineage,'$.run') IS NOT NULL;
CREATE INDEX trimmed_parent ON trimmed_evidence(p,json_extract(lineage,'$.parent'))
  WHERE json_extract(lineage,'$.parent') IS NOT NULL;
CREATE INDEX trimmed_event ON trimmed_evidence(p,event_id);
CREATE INDEX trimmed_unlinked ON trimmed_evidence(p) WHERE lineage IS NULL;
