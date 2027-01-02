---
release:
  plugin: minor
  harness: minor
---

### Added

- `gates.single_file_test_cap` in `.config/jig.yaml` chooses what a test file over Jig's 90 s single-file cap does to a run that checks test durations (Linux CI outside the nightly run): `fail` (the default), or `warn`, which reports an unbaselined file as a warning and lets the run pass; failing tests still fail it. It lets an integration branch start with lighter rules than the default branch, and it is a repository-only field. **Consumer action:** none.
