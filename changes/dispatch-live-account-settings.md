---
release: minor
---

### Added

- Operators can choose an account's stages and model and tune the host's
  wall backoff and load thresholds in `dispatch.local.yaml`. The
  dispatcher keeps running with the last valid local settings when an edit
  fails validation, and reports what needs fixing. When it cannot save or
  read those settings, it stops new launches until a valid edit is saved.
