---
unreleased: "internal tooling, CI, or website only (CONTRIBUTING.md, plugin, scripts)"
---

### Fixed

- Jig's own test runs no longer pick up the environment of the drive or pass
  that starts them. The suite runner (`bun run test`) and a dispatched
  targeted run remove the drive's `DRIVE_PR_*` variables, the pass's
  `JIG_DRIVE_PASS_*` variables, and launch, session, report, turn-budget and
  outbound-caller variables before Bun starts. The pass guard's command shims
  stay on `PATH`. When bare `bun test` loads the test preload, the preload
  clears those variables from `process.env`. Children
  spawned without an explicit `env` still inherit the startup values.
  **Consumer action:** none.
