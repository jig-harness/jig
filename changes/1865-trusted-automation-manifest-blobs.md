---
release:
  harness: patch
---

### Fixed

- `drive-pr` now classifies trusted-automation `package.json` updates by
  comparing the full base and head manifests read from the forge instead of
  scanning diff hunks: a change outside the four root dependency sections, a
  nested object formatted like one, an added or removed dependency, or a
  non-string version no longer qualifies, while a dependency version bump
  far below its section opener still does. Numbers are compared by their
  exact value. The manifests are read only for a bot whose entry sets
  `update_types`; these cold-path reads share the automation read's
  deadline, are bounded in count and size, fail closed when unreadable or
  not strict JSON, and are reused with the kept read while the head and base
  commit are unchanged.
