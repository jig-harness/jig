---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- The hub's `backup` command writes its copy of the database at no more than 100 MiB a second, so that a serving hub on the same disk no longer waits seconds for its own writes. `backupMiBPerSecond` in the hub's configuration sets another rate. A backup takes longer: about 2.5 minutes instead of 1 for 5 GiB in a trial. It refuses with a clear message when the disk is short, and removes what an earlier backup left that was killed or crashed. The backup is now as large as the database file. The hub now overwrites the rows it deletes, also after a purge, so a later backup does not hold them; rows that an earlier release deleted can stay readable in the file and its backups until their space is used again, and the README says how to make a small copy without them. Take the new setting out before you return to an earlier release: with it, that release's `start` prints only `invalid-configuration`, while its `doctor` says that the settings are ok. **Consumer action:** none.
