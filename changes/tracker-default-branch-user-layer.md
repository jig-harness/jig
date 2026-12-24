---
release: patch
---

### Fixed

- `do-item tracker start` now builds the repository's tracker settings from the
  default branch with the host's user file laid under them. With
  `issue_tracker.linear.app` in the user file, the reads the credential route
  map assigns to the application now use its token and are recorded under it,
  while writes, `TrackerViewer` and person look-ups stay on the personal key;
  without an application, or with `JIG_USER_LAYER=off`, every call stays on the
  personal key. The repository's own tracker settings still come from the
  default branch. **Consumer action:** none.
