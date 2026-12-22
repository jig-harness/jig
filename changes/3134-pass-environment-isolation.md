---
release: patch
---

### Fixed

- Jig's own test runs no longer pick up the environment of the drive or pass
  that starts them. The suite runner (`bun run test`) and a dispatched
  targeted run remove the drive's `DRIVE_PR_*` variables, the pass's
  `JIG_DRIVE_PASS_*` variables, its launch, turn-budget and outbound-caller
  variables before Bun starts, so neither a test nor a process it spawns sees
  them. The pass guard's command shims stay on `PATH`. With bare `bun test`,
  the test preload clears those variables from `process.env`. Children
  spawned without an explicit `env` still inherit the startup values.
  **Consumer action:** none.
