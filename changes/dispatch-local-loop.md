---
release: minor
---

### Added

- The dispatcher's local loop: `jig dispatch local --apply`, run by a timer of its own every 30 seconds, reads this host alone (each gauge's fill and the gauge that binds, whether each recorded run's processes are alive or gone, each session's state) and writes it as the local view, every value stamped with when it was read. The dashboard's Running view shows it beside the last tick's record, each with its age, and the runs it found gone. The loop wakes a repository's tick once, its receipt naming `local` as what started it, when a recorded run's processes are gone with no end recorded, a session ended while its launch record is open, or a launch held for load could now start. It calls nothing outside the host, writes no launch record, receipt or ledger row, and decides no launch: a tick still reads the gauges itself under its act lock. `jig install dispatch --yes` writes its timer beside the tick's (an installed dispatcher gets it at its next install); `local_loop` in the machine file sets its interval or, with `false`, removes the timer, and `jig dispatch install --local-interval` sets the interval at install ([CONFIGURATION.md](../plugin/CONFIGURATION.md)).
- A scheduled job's interval can be in seconds: launchd and systemd run it as written, and cron, which has whole minutes only, rounds it up to the next minute step that divides an hour, which the install prints beside the configured one; `jig status` says such a schedule in seconds.
