---
release:
  harness: minor
---

### Added

- Run several agents at once on a host of the hosted Hub. List `runners` with
  their model and number of `slots` in the host's configuration instead of
  `execution`, and set a total `limit`. A configuration with `execution` stays
  valid and means one agent at a time. An attempt that waits for approval no
  longer keeps a slot. Stopping or losing one attempt, also by a crash of its
  harness, leaves the others at work. **Consumer action:** required at machine.
  Print and install the dispatcher's unit again (`main.js unit`), because each
  attempt now has a control group of its own.
