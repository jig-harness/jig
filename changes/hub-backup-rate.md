### Changed

- The hub's `backup` command writes its copy of the database at no more than 100 MiB a second, so that a serving hub on the same disk no longer waits seconds for its own writes. `backupMiBPerSecond` in the hub's configuration sets another rate. It refuses with a clear message when the disk is short, and removes what an earlier backup left that was killed or crashed. Take the new setting out before you return to an earlier release, which refuses it. **Consumer action:** none.
