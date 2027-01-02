---
release:
  harness: patch
---

### Fixed

- The drive's shared login lookup bounds each caller by its own deadline and
  signal again: a later caller no longer waits past its deadline on another
  caller's read, one caller's abort no longer fails the read for the others,
  and the underlying `gh` read stops once no active caller remains.
