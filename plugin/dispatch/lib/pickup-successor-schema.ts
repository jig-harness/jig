/**
 * Index ordinary pickups and materialize batch membership when a launch is written.
 * Records that do not read as launch records stay in launches so backfilling the index can proceed.
 */
/**
 * A pickup whose record is not known to read as a launch record. `record_reads`
 * is written by `writeRecord` from the reader's own validator, so a row nothing
 * has verified counts as unreadable (a trigger clears the marker whenever the
 * stored record changes, whoever writes it, and another clears it when an
 * indexed identity column changes) and the successor lookup checks it with the
 * reader.
 */
export const UNREADABLE_PICKUP = `action = 'pickup' AND record_reads = 0`;

export const PICKUP_SUCCESSOR_SCHEMA = `
  ALTER TABLE launches ADD COLUMN record_reads INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX launches_pickup_successors ON launches (repo, action, item, created_at);
  CREATE INDEX launches_unreadable_pickups ON launches (repo, created_at)
    WHERE ${UNREADABLE_PICKUP};
  CREATE TABLE pickup_batch_members (
    repo TEXT NOT NULL,
    item TEXT NOT NULL,
    created_at TEXT NOT NULL,
    launch TEXT NOT NULL,
    PRIMARY KEY (repo, item, created_at, launch)
  ) WITHOUT ROWID;
  CREATE INDEX pickup_batch_members_launch ON pickup_batch_members (launch);

  INSERT OR IGNORE INTO pickup_batch_members
    SELECT launches.repo, json_extract(member.value, '$.key'), launches.created_at, launches.id
    FROM launches, json_each(
      CASE WHEN json_valid(launches.record) THEN launches.record ELSE '{}' END,
      '$.batchItems'
    ) AS member
    WHERE launches.action = 'pickup'
      AND CASE WHEN member.type = 'object' THEN json_type(member.value, '$.key') = 'text' END;

  CREATE TRIGGER pickup_batch_members_insert AFTER INSERT ON launches
    WHEN NEW.action = 'pickup'
    BEGIN
      INSERT OR IGNORE INTO pickup_batch_members
        SELECT NEW.repo, json_extract(member.value, '$.key'), NEW.created_at, NEW.id
        FROM json_each(
          CASE WHEN json_valid(NEW.record) THEN NEW.record ELSE '{}' END,
          '$.batchItems'
        ) AS member
        WHERE CASE WHEN member.type = 'object' THEN json_type(member.value, '$.key') = 'text' END;
    END;

  CREATE TRIGGER launches_record_reads_reset AFTER UPDATE OF record ON launches
    WHEN NEW.record IS NOT OLD.record
    BEGIN
      UPDATE launches SET record_reads = 0 WHERE id = NEW.id;
      DELETE FROM pickup_batch_members WHERE launch = NEW.id;
      INSERT OR IGNORE INTO pickup_batch_members
        SELECT NEW.repo, json_extract(member.value, '$.key'), NEW.created_at, NEW.id
        FROM json_each(
          CASE WHEN json_valid(NEW.record) THEN NEW.record ELSE '{}' END,
          '$.batchItems'
        ) AS member
        WHERE NEW.action = 'pickup'
          AND CASE WHEN member.type = 'object' THEN json_type(member.value, '$.key') = 'text' END;
    END;

  CREATE TRIGGER pickup_batch_members_delete AFTER DELETE ON launches
    BEGIN
      DELETE FROM pickup_batch_members WHERE launch = OLD.id;
    END;
`;

/**
 * A pickup record whose indexed repository or action no longer names it. Both
 * columns select the successor lookup's candidates, so such a row is found
 * through what its record still says.
 */
export const MOVED_PICKUP = `CASE WHEN json_valid(record) THEN
    json_extract(record, '$.action') = 'pickup'
    AND (action IS NOT 'pickup' OR repo IS NOT json_extract(record, '$.repo'))
  END`;

/** Whether `row`'s stored record names the identity its indexed columns do, as `matchesLaunchIdentity` asks. */
const identityAgrees = (
  row: string,
) => `CASE WHEN json_valid(${row}.record) THEN
    json_extract(${row}.record, '$.id') IS ${row}.id
    AND json_extract(${row}.record, '$.repo') IS ${row}.repo
    AND json_extract(${row}.record, '$.action') IS ${row}.action
    AND json_extract(${row}.record, '$.pr') IS ${row}.pr
    AND json_extract(${row}.record, '$.item') IS ${row}.item
    AND json_extract(${row}.record, '$.createdAt') IS ${row}.created_at
  ELSE 0 END`;

/**
 * Keep a pickup in the successor lookup after an edit to an indexed identity
 * column, which leaves the row naming a launch neither copy can vouch for.
 * Clearing the marker makes the lookup check it with the reader, as
 * `launches_record_reads_reset` does for a rewritten record. The marker stays
 * clear while the two copies disagree: markers already set are checked once
 * here, and any writer that sets one later, an older plugin included, is held
 * to the same comparison.
 */
export const LAUNCH_IDENTITY_SCHEMA = `
  CREATE TRIGGER launches_identity_edit_unreads
    AFTER UPDATE OF id, repo, action, pr, item, created_at ON launches
    WHEN NEW.id IS NOT OLD.id OR NEW.repo IS NOT OLD.repo
      OR NEW.action IS NOT OLD.action OR NEW.pr IS NOT OLD.pr
      OR NEW.item IS NOT OLD.item OR NEW.created_at IS NOT OLD.created_at
    BEGIN
      UPDATE launches SET record_reads = 0 WHERE id = NEW.id;
    END;
  CREATE TRIGGER launches_record_reads_agrees
    AFTER UPDATE OF record_reads ON launches
    WHEN NEW.record_reads = 1 AND NOT ${identityAgrees("NEW")}
    BEGIN
      UPDATE launches SET record_reads = 0 WHERE id = NEW.id;
    END;
  UPDATE launches SET record_reads = 0
    WHERE record_reads = 1 AND NOT ${identityAgrees("launches")};
  CREATE INDEX launches_moved_pickups
    ON launches (json_extract(record, '$.repo'))
    WHERE ${MOVED_PICKUP};
`;
