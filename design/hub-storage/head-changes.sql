-- When the head of a pull request changed, kept beside the reads that say so. A
-- pull has hundreds of reads and a few heads, and a page of Work rows asks for
-- the changes of every pull on it.
--
-- `forge_head` is what a trusted read said of the head. `head_change` holds each
-- one that names another head than the read before it, or that saw the pull
-- closed. The triggers keep it from the reads alone, so it is no decision's to
-- write: the recovery log leaves it out, and replaying the reads makes it again.
CREATE INDEX forge_read ON observation(p,binding,observed_ms,revision,event_id) WHERE source='forge';
CREATE VIEW forge_head AS
  SELECT p,binding,observed_ms,revision,event_id,head,state,
    CASE WHEN closed_ms BETWEEN -9007199254740991 AND 9007199254740991 THEN closed_ms END AS closed_ms FROM (
    SELECT p,binding,observed_ms,revision,event_id,
      CASE WHEN json_valid(details) AND json_type(details,'$.trust')='text'
        THEN json_extract(details,'$.trust') END AS trust,
      CASE WHEN json_valid(details) AND json_type(details,'$.observation.headSha')='text'
        THEN json_extract(details,'$.observation.headSha') END AS head,
      CASE WHEN json_valid(details) AND json_type(details,'$.observation.state')='text'
        THEN json_extract(details,'$.observation.state') END AS state,
      CASE WHEN json_valid(details) AND json_type(details,'$.observation.closedAtMs')='integer'
        THEN json_extract(details,'$.observation.closedAtMs') END AS closed_ms
    FROM observation WHERE source='forge') AS said
  WHERE trust='trusted' AND length(head)=40 AND head NOT GLOB '*[^0-9a-f]*';
CREATE TABLE head_change (
  p TEXT NOT NULL, binding TEXT NOT NULL, observed_ms BIGINT NOT NULL,
  revision BIGINT NOT NULL, event_id TEXT NOT NULL,
  head TEXT NOT NULL, state TEXT, closed_ms BIGINT,
  PRIMARY KEY(p,binding,observed_ms,revision,event_id)
);
INSERT INTO head_change
  SELECT p,binding,observed_ms,revision,event_id,head,state,closed_ms FROM (
    SELECT p,binding,observed_ms,revision,event_id,head,state,closed_ms,
      LAG(head) OVER (PARTITION BY p,binding ORDER BY observed_ms,revision,event_id) AS earlier
    FROM forge_head) AS reads
  WHERE earlier IS NULL OR head<>earlier OR state IN ('closed','merged');
-- A read may arrive after a later one. Then the later one is judged again.
CREATE TRIGGER head_change_read AFTER INSERT ON observation WHEN NEW.source='forge'
BEGIN
  INSERT INTO head_change
    SELECT r.* FROM forge_head AS r
    WHERE r.p=NEW.p AND r.binding=NEW.binding AND r.observed_ms=NEW.observed_ms
      AND r.revision=NEW.revision AND r.event_id=NEW.event_id
      AND (r.state IN ('closed','merged') OR r.head IS NOT (
        SELECT c.head FROM head_change AS c WHERE c.p=NEW.p AND c.binding=NEW.binding
          AND (c.observed_ms,c.revision,c.event_id)<(NEW.observed_ms,NEW.revision,NEW.event_id)
        ORDER BY c.observed_ms DESC,c.revision DESC,c.event_id DESC LIMIT 1));
  INSERT OR IGNORE INTO head_change
    SELECT n.* FROM (
      SELECT * FROM forge_head AS f WHERE f.p=NEW.p AND f.binding=NEW.binding
        AND (f.observed_ms,f.revision,f.event_id)>(NEW.observed_ms,NEW.revision,NEW.event_id)
      ORDER BY f.observed_ms,f.revision,f.event_id LIMIT 1) AS n
    WHERE n.head<>(SELECT r.head FROM forge_head AS r
      WHERE r.p=NEW.p AND r.binding=NEW.binding AND r.observed_ms=NEW.observed_ms
        AND r.revision=NEW.revision AND r.event_id=NEW.event_id);
  DELETE FROM head_change
    WHERE rowid=(SELECT c.rowid FROM head_change AS c WHERE c.p=NEW.p AND c.binding=NEW.binding
        AND (c.observed_ms,c.revision,c.event_id)>(NEW.observed_ms,NEW.revision,NEW.event_id)
      ORDER BY c.observed_ms,c.revision,c.event_id LIMIT 1)
    AND coalesce(state,'') NOT IN ('closed','merged')
    AND head=(SELECT r.head FROM forge_head AS r
      WHERE r.p=NEW.p AND r.binding=NEW.binding AND r.observed_ms=NEW.observed_ms
        AND r.revision=NEW.revision AND r.event_id=NEW.event_id);
END;
-- Without this read, the next one follows the change before it.
CREATE TRIGGER head_change_gone AFTER DELETE ON observation
WHEN OLD.source='forge' AND EXISTS (SELECT 1 FROM head_change AS c
  WHERE c.p=OLD.p AND c.binding=OLD.binding AND c.observed_ms=OLD.observed_ms
    AND c.revision=OLD.revision AND c.event_id=OLD.event_id)
BEGIN
  DELETE FROM head_change WHERE p=OLD.p AND binding=OLD.binding AND observed_ms=OLD.observed_ms
    AND revision=OLD.revision AND event_id=OLD.event_id;
  INSERT OR IGNORE INTO head_change
    SELECT n.* FROM (
      SELECT * FROM forge_head AS f WHERE f.p=OLD.p AND f.binding=OLD.binding
        AND (f.observed_ms,f.revision,f.event_id)>(OLD.observed_ms,OLD.revision,OLD.event_id)
      ORDER BY f.observed_ms,f.revision,f.event_id LIMIT 1) AS n
    WHERE n.head IS NOT (SELECT c.head FROM head_change AS c WHERE c.p=OLD.p AND c.binding=OLD.binding
        AND (c.observed_ms,c.revision,c.event_id)<(OLD.observed_ms,OLD.revision,OLD.event_id)
      ORDER BY c.observed_ms DESC,c.revision DESC,c.event_id DESC LIMIT 1);
  DELETE FROM head_change
    WHERE rowid=(SELECT c.rowid FROM head_change AS c WHERE c.p=OLD.p AND c.binding=OLD.binding
        AND (c.observed_ms,c.revision,c.event_id)>(OLD.observed_ms,OLD.revision,OLD.event_id)
      ORDER BY c.observed_ms,c.revision,c.event_id LIMIT 1)
    AND coalesce(state,'') NOT IN ('closed','merged')
    AND head=(SELECT c.head FROM head_change AS c WHERE c.p=OLD.p AND c.binding=OLD.binding
        AND (c.observed_ms,c.revision,c.event_id)<(OLD.observed_ms,OLD.revision,OLD.event_id)
      ORDER BY c.observed_ms DESC,c.revision DESC,c.event_id DESC LIMIT 1);
END;
-- A stored read is replaced by a newer one and never rewritten.
CREATE TRIGGER forge_read_stable
BEFORE UPDATE OF p,source,event_id,revision,binding,observed_ms,details ON observation
WHEN (OLD.source='forge' OR NEW.source='forge')
  AND (OLD.p,OLD.source,OLD.event_id,OLD.revision,OLD.binding,OLD.observed_ms,OLD.details)
    IS NOT (NEW.p,NEW.source,NEW.event_id,NEW.revision,NEW.binding,NEW.observed_ms,NEW.details)
BEGIN
  SELECT RAISE(ABORT, 'a stored read of a pull request is immutable');
END;
