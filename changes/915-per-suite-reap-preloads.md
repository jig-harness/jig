---
release: patch
---

### Fixed

- Targeted test runs started in `plugin/shared/__tests__` and
  `tools/drive-pr/__tests__` now load Jig's child-reaping preload
  (`lib/test-reap-children-bun-preload.ts`) first, matching the repository
  root configuration so leaked child processes are reaped and reported while
  idle runs still skip teardown process-table scans.
  **Consumer action:** none.
