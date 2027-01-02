---
release:
  harness: patch
---

### Fixed

- The `priorities` skill's `weights` command now fails closed when the lane weights file (`$JIG_HOME/weights.local.yaml`) is a dangling symbolic link, or lies under a directory that is one, instead of treating it as missing and showing the built-in lane weights. Only a genuinely absent file means the defaults; a blank or comment-only file means the defaults with no sections, while an explicit `null`, `~` or another non-mapping value fails closed. **Consumer action:** none.
