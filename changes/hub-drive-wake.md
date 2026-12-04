---
release: minor
---

### Added

- A drive on a machine enrolled in a hub no longer polls GitHub every 30
  seconds while it waits for its reviewer or for GitHub to show its push.
  It waits on the hub's change feed with the machine's watch credential,
  reads GitHub only when the hub says its pull request moved — re-reading
  only what moved where its waiting cache can reuse the report it held —
  or once the wait reaches
  `review.reviewer_poll_max_seconds`. When the hub does not answer, the
  drive polls one interval later and goes on polling as without a hub for
  a minute. A machine with no `hub` in its machine file waits as before.
  Each machine counts the polls its drives did not make, per repository
  and the UTC day each would have happened in, against the drive's base
  poll interval (`--interval`), not
  what its backoff without a hub would have made, and its dispatcher reports the count to a hub that accepts it
  (`drive-polls-saved`, announced as `report-drive-polls-v1`). See
  [the hub](../plugin/hub/README.md#what-runs).
  **Consumer action:** none.
