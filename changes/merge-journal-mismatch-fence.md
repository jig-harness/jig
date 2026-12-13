---
release: patch
---

### Fixed

- Delegated merge retry fencing now treats a recorded `mismatch` event as terminal in `previouslyAttempted`, matching the other sent outcomes so a late refusal on the same attempt key cannot authorize a retry. **Consumer action:** none.
