---
release:
  harness: patch
  hub: patch
---

### Fixed

- A conflict-resolution repair round publishes its merge after its pull
  request's base branch advances while still containing the merged base
  commit. The publisher rechecks the pull request's head and the current
  policy before pushing, and another conflict round starts only when the forge
  still reports a conflict.
- A Hub repair round reads the pull request's labels and the current base
  branch's hold labels again before it pushes or replies, and publishes
  nothing while the pull request carries a hold label, when the base
  branch's policy file cannot be read, or when its hold-label settings are
  invalid.
