---
release: patch
---

### Fixed

- The lane weights file (`$JIG_HOME/weights.local.yaml`) now fails closed when it is a dangling symbolic link, or lies under a directory that is one, instead of treating it as missing and falling back to the built-in lane weights. Only a genuinely absent file means the defaults; a blank or comment-only file means the defaults with no sections, while an explicit `null`, `~` or another non-mapping value fails closed. **Consumer action:** none.
