---
release: patch
---

### Fixed

- A claim marker listing now orders same-time markers by their time and then
  their attempt id, in the listed and missing-own-marker paths alike, so two
  attempts with markers of the same millisecond settle with one reclaiming or
  holding the item instead of both standing down unresolved.
