---
release: patch
---

### Fixed

- The plugin's own lifecycle tests no longer fail on a loaded host with every assertion passed: each test removes the scratch machine it made as it ends, so the end of the file no longer has tens of thousands of files to remove within one teardown limit, and each `jig upgrade` and `jig doctor` test that runs several `jig` commands has a time limit that covers all of them. Nothing the plugin runs has changed. **Consumer action:** none.
