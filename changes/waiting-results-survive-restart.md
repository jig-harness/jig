### Changed

- The result of an issue that waits for approval survives a restart of the
  dispatcher. The new process keeps the attempt's lease, waits for the same
  approval and makes the one push and draft. Repair rounds and follow-ups that
  wait for approval still end with a restart.
