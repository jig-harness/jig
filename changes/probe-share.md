---
release: minor
---

### Added

- The dispatcher's change probes keep to a share of their own: `probe_share`
  in the machine file (default `0.1`) is the part of each limit's hourly
  allowance the probes together may spend. Every probe request is recorded
  in the cost ledger under the caller `probe` (the forge's search as
  `ChangeProbe`) and admitted after the forge's hold and the dispatcher's
  `outbound_share`, which the probe now keeps to as the tick does; a request
  that would pass the share is refused until the next clock hour with
  nothing sent. A refused or rate-limited probe wakes nothing, says why and
  when it clears, and exits `0`
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md)).
- `change_probe` also takes a map of service to interval (`forge`,
  `linear`, `jira`, each a duration or `true`/`false`); `true` and `false`
  read as before, and an unknown service is refused by name. Each probe's
  interval has a floor, its cost per run times an hour over its share of
  the allowance: a configured interval under it is raised to it, in whole
  minutes and on a cron host to an interval a crontab line expresses.
  `jig dispatch install` prints each probe's configured interval, floor and
  installed interval, and the tick's report prints the same line whenever
  the floor raised one. The dashboard shows a `probe-floor` host need only
  where the machine file names that service's interval (the map form) and
  the floor from the estimate of a run's cost, not the last run's observed
  cost, is above it. A host re-runs `jig dispatch install --yes` to write
  the new probe interval: until then its probe keeps the timer an earlier
  install wrote, and the report says the probe runs at most every so often.
  A probe request whose hour of spending the ledger cannot give is refused
  until the next hour, never admitted as unspent.

### Changed

- The forge's change probe keeps what its last applied run cost, and while
  that cost puts its floor above the configured interval, an applying probe
  that starts sooner than three quarters of the floor after the last run
  asks nothing, so a run that grows slows the next one.
