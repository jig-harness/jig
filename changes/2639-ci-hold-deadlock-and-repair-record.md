---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `drive-pr` now names a `CI_HOLD_DEADLOCK` stall only when a required check
  failed on the head and every required check has completed (none is still
  queued, running, cancelled, or unobserved), keeping optional-check failures
  and waits while another required check is still running as ordinary
  re-drivable `CI_HOLD_WAIT` stalls. `finish-round.ts` also retries a failed
  unheld CI repair event atomically inside `stamp-held` and reports
  `ciRepairRecorded` so a missing repair record is never dropped silently.
  **Consumer action:** none.
