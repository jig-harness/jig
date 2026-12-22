---
release: patch
---

### Fixed

- `drive-pr` now settles an active CI hold label (`ci.hold_label`) when a drive
  stops or parks before convergence instead of leaving it stranded until a
  re-arm. Parks (`HITL_PARKED`, `QUOTA_PARKED`), error stops, and person-facing
  stops release a drive-owned hold on the current head through the guarded
  `ci-hold.ts release`; stops that must keep the hold (such as an adopted or
  interrupted hold, a merge conflict, a spent forge rate limit, signal
  shutdown, retained locks, a short-horizon automatic re-arm, or a failed
  release) record the reason and the one guarded release command in the stop
  record and surface both in the drive ledger, handoff, `drives --doctor`, and
  `drive-status.ts`. **Consumer action:** none.
