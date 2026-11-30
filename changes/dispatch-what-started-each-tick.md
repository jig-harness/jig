---
release: minor
---

### Added

- The dispatcher records what started each tick and each launch.
  `startedBy` on a tick's receipt is now `sweep` (the timer; an earlier
  receipt's `timer` reads as `sweep`), `command`, `probe:forge` or
  `wake:send`. A wake carries its requester, and a tick that several
  requesters asked for within the wake's minute names them all. Each launch
  record keeps the `startedBy` of the tick that launched it, and the
  launch's ended row in the outcome log (`jig dispatch log --jsonl`) carries
  it, never the tick that saw the launch end.
- `jig dispatch sweeps [--days 7] [--threshold 7] [--json]` counts the
  launches the sweep started over the last week that no wake, probe or
  local-loop tick had already brought. It prints the sweep interval that
  count supports: 15 minutes at or under the threshold, the default 5 above
  it. It changes nothing: a person lengthens the interval in the machine
  file.
