---
release: minor
---

### Added

- `gates.single_file_test_cap` in `.config/jig.yaml` chooses what a test file over Jig's 90 s single-file cap does to the run: `fail` (the default) or `warn`, which reports the file as a warning and passes. It lets an integration branch start with lighter rules than the default branch, and it is a repository-only field. **Consumer action:** none.
