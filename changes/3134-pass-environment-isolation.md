---
release: patch
---

### Fixed

- Test processes no longer inherit the environment of the drive or pass that
  runs them: the test preload, the suite runner and a dispatched targeted run
  remove the drive's `DRIVE_PR_*` variables, the pass's `JIG_DRIVE_PASS_*`
  variables and its launch, turn-budget and outbound-caller variables from
  one shared list. A test that needs one sets it itself, and the plugin's
  agent instructions no longer tell a session to clear them by hand.
  **Consumer action:** none.
