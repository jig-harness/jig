---
release:
  harness: patch
---

### Fixed

- `do-item tracker start` now builds the repository's tracker settings from the
  default branch and takes the Linear application from the host's user file.
  With `issue_tracker.linear.app` there, the reads the credential route
  map assigns to the application now use its token and are recorded under it,
  while writes, `TrackerViewer` and person look-ups stay on the personal key;
  without an application, or with `JIG_USER_LAYER=off`, every call stays on the
  personal key. Every other tracker setting still comes from the default
  branch alone. **Consumer action:** none.
