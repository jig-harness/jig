---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The drive-pr attach tests no longer fail when they run inside a drive pass: the test fixture drops every `JIG_DRIVE_PASS_` variable (the pass guard, shim directory, shim depth and token) from the environment of the processes it spawns, so a leaked pass shim directory cannot make a fixture merge refuse as unverifiable.
