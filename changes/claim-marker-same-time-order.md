---
release:
  harness: patch
---

### Fixed

- Two claims whose markers carry the same time, and which each briefly miss
  their own marker in the tracker's listing, no longer wait on each other
  until both stand down unresolved: once the listing shows both markers, the
  one listed later stands down unresolved half a recovery deadline after its
  marker's post answered, measured by its own host's clock, so a host clock set
  apart from the tracker's does not delay it. The one listed first keeps
  reading through the whole recovery deadline, which covers a marker post's
  tracker write bound plus that half deadline, so it is still reading to keep
  the item when the later one yields, even when the tracker answered that
  marker's post late. A claim still waits for a claim listed
  after its own that may already have recorded holding the item, and a claim
  whose own marker stays missing still stands down unresolved, for a person to
  check.
