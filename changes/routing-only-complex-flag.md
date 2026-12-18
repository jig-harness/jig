---
release: patch
---

### Added

- A repository can route a hard item to the complex tier without claiming a
  sensitivity: name a flag whose only meaning is "route this as complex" in
  `routing.complex_flags`, and applying it raises the tier and fires no
  review, gate or promotion block. The route record names the flag as the
  reason for the tier. `CONFIGURATION.md` describes the pattern under
  `routing.complex_flags`.
