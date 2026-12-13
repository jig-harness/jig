---
release: minor
---

### Added

- `jig dispatch capacity` and `/jig:capacity` report what `jig worker`
  briefs spent over the window: a `workers` section in the
  `capacity-snapshot/v1` report, read from the worker telemetry file, with
  each role's and each account, provider and model's briefs, outcomes
  (ok, blocked, failed, timeout, refused), tokens and cost. It stands beside
  the stages and accounts and is never added to them; a count no brief
  reported is `null`, never zero. A host with no worker briefs in the window
  gets the report it got before, and the simulator page shows the section
  only when the report has one. A reader of an earlier release refuses a
  report that carries the section, so render it with this release or later.
