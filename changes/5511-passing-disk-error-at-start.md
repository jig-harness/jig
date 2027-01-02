---
release:
  hub: patch
---

### Fixed

- **A passing disk error during a start is no longer called a damaged recovery
  log (jig#5511).** Only a Hub with `recoveryCopyPath` was affected, since the
  check of damaged copies (jig#5435). When one flush failed, the start could say
  `log-invalid` and point to `rebuild-log` or a new Hub, although nothing was
  damaged. It now says `log-unavailable`: check the disk and run this again. A
  damaged log or copy is refused as before. **Consumer action:** none.
