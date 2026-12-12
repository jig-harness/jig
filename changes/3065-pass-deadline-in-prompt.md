---
release: minor
---

### Added

- Every headless session Jig starts now states its real deadline in its
  prompt, as a duration and an end time in UTC, and says it is a backstop
  against a stuck session, not a budget to pace the work against. Pickup,
  work-batch, follow-up and steward passes state the deadline their wrapper
  enforces; each drive pass, repair passes included, states the one its
  driver enforces on that spawn, after the wall-clock cap's cut. The line
  follows the skill's invocation, so the cached prefix is unchanged; a
  session with no deadline carries none.
