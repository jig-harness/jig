---
release: minor
---

### Added

- Operators can choose an account's stages and model and tune the host's
  wall backoff and load thresholds in `dispatch.local.yaml`. The
  dispatcher keeps running with the last valid local settings when an edit
  fails validation, and reports what needs fixing.
