-- Apply after anchor.sql and payload.sql in a recovery log that is a file. The
-- file records where it was created and which file it is, so a copy can be told
-- from it.
CREATE TABLE log_home (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  path TEXT NOT NULL,
  file TEXT NOT NULL,
  -- Counts every commit, so an older state never passes for a newer one.
  changes INTEGER NOT NULL DEFAULT 0
);

-- No server keeps the Hub's account from changing an entry. These prevent a
-- mistake in the Hub, not a hostile process under its account.
CREATE TRIGGER recovery_entry_unchanged BEFORE UPDATE ON recovery_entry
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
CREATE TRIGGER recovery_entry_kept BEFORE DELETE ON recovery_entry
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
CREATE TRIGGER recovery_payload_unchanged BEFORE UPDATE ON recovery_payload
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
CREATE TRIGGER recovery_payload_kept BEFORE DELETE ON recovery_payload
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
CREATE TRIGGER authority_advance_unchanged BEFORE UPDATE ON authority_advance
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
CREATE TRIGGER authority_advance_kept BEFORE DELETE ON authority_advance
BEGIN SELECT RAISE(ABORT, 'the recovery log is append-only'); END;
