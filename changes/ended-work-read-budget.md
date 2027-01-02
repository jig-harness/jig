---
release:
  hub: patch
---

### Changed

- The Work list filtered by a machine's day (`endedOn`) reads no more rows and returns no more bytes than the unfiltered list at a busy hub's size. The day's items are read as one row and the default ordering looks up the latest attempt only for matching items, and the answer is the same. **Consumer action:** none.
