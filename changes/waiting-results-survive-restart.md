### Changed

- The result of an issue that waits for approval survives a restart of the
  dispatcher. The new process keeps the attempt's lease, waits for the same
  approval, given on the host or in Work, and makes the one push and draft.
  Repair rounds and follow-ups that wait for approval still end with a restart.
- Stopping an issue whose finished result waits on a host that never returns
  ends the attempt, so the issue can be tried again.
