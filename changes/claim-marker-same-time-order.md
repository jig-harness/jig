---
release: patch
---

### Fixed

- Two claims whose markers carry the same time, and which each briefly miss
  their own marker in the tracker's listing, no longer wait on each other
  until both stand down unresolved: once the listing shows both markers, the
  one listed later stands down unresolved after half a recovery deadline
  measured from the shared marker time. The one listed first keeps the item. A claim still waits for a claim listed
  after its own that may already have recorded holding the item, and a claim
  whose own marker stays missing still stands down unresolved, for a person to
  check.
