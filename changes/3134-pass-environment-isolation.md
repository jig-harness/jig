---
release: patch
---

### Fixed

- Jig's own test runs no longer pick up the environment of the drive or pass
  that starts them. The suite runner (`bun run test`) and a dispatched
  targeted run remove the drive's `DRIVE_PR_*` variables, the pass's
  `JIG_DRIVE_PASS_*` variables, its launch, turn-budget and outbound-caller
  variables, and its command shims on `PATH` before Bun starts, so neither a
  test nor a process it spawns sees them. A bare `bun test` that loads the
  test preload removes them from `process.env` only: a child spawned without
  an explicit `env` still inherits them, so the plugin's agent instructions
  name the runner for a test run inside a drive.
  **Consumer action:** none.
