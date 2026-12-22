---
release: patch
---

### Fixed

- OpenCode pass usage collection now preserves the reported cost of readable
  steps when another step has incomplete token or cost data, or when an event
  line is unreadable or overlong, instead of discarding the whole pass's usage.
  The pass's total cost remains unknown and is not estimated from token prices,
  so settlement keeps the pass's reservation beside the reported step spend.
  **Consumer action:** none.
