---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- Targeted test runs started in `plugin/shared/__tests__` and
  `tools/drive-pr/__tests__` now load Jig's child-reaping preload
  (`lib/test-reap-children-bun-preload.ts`) first, matching the repository
  root configuration so idle runs still skip teardown process-table scans. At
  teardown, it reaps discovered surviving descendants whose identities can be
  read and reports on stderr what it killed, left alone as unreadable, or
  could not confirm stopped (or when the process table could not be read). It
  does not catch every leak: a grandchild orphaned between captures can go
  undiscovered unless the test process leads its own process group and an
  ancestor other than its parent adopted it, unreadable processes are never
  signalled, and teardown does not run if the test process is killed by a
  signal.
  **Consumer action:** none.
