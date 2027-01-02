---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `drive-pr` now settles an active CI hold label (`ci.hold_label`) when a drive
  stops or parks before convergence instead of leaving it stranded until a
  re-arm. Parks (`HITL_PARKED`, `QUOTA_PARKED`), error stops, and person-facing
  stops release a drive-owned hold on the current head through the guarded
  `ci-hold.ts release`; stops that must keep the hold (such as an adopted or
  interrupted hold, a merge conflict, a spent forge rate limit, signal
  shutdown, a person's `drives --stop`, retained locks, a short-horizon
  automatic re-arm, or a failed release) record the reason in the stop record.
  The drive ledger, handoff, and `drive-status.ts` show it with the one guarded
  release command; `drives --doctor` shows the reason, and recommends a release
  only when its own checks establish that one is safe. **Consumer action:**
  none.
