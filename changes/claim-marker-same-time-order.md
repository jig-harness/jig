---
release: patch
---

### Fixed

- Two claims whose markers carry the same time, and which each briefly miss
  their own marker in the tracker's listing, no longer both stand down
  unresolved: once a claim's own marker lists again, the listing's order
  decides, so one keeps the item and the other stands down. A claim whose own
  marker stays missing still stands down unresolved, for a person to check.
