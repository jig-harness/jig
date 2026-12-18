---
release: patch
---

### Added

- A repository can route a hard item to the complex tier without claiming a
  sensitivity: name in `routing.complex_flags` a flag whose only meaning is
  "route this as complex" and that stays out of any effort-raise rule, and
  applying it raises the tier and fires no review, gate or promotion block.
  The route record names the flag as the reason for the tier where it is the
  first matching entry in the list. `CONFIGURATION.md` describes the pattern
  under `routing.complex_flags`.
