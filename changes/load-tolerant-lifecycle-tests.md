---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The plugin's own lifecycle tests no longer fail on a loaded host with every assertion passed: each test removes the scratch machine it made as it ends, so the end of a file no longer has tens of thousands of files to remove within one teardown limit, and the `jig upgrade` and `jig doctor` tests updated here now give themselves a time limit that covers every command they run. Nothing the plugin runs has changed. **Consumer action:** none.
