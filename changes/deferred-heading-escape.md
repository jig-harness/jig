---
release:
  harness: patch
---

### Fixed

- The `### Finding: …` heading that `file-deferred.ts` writes escapes a comment
  opener left in its text. An unclosed opener there made the reader miss the
  entry's identity line. **Consumer action:** none.
