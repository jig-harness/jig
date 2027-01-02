---
release:
  harness: patch
---

### Changed

- A hosted dispatcher prepares one attempt's workspace at a time. The checkout
  and the dependency install of a large repository wrote gigabytes in seconds,
  and two at once filled the disk's queue, so that the Hub on the same file
  system stalled for seconds on its own writes. An attempt claimed meanwhile now
  waits for its turn with its lease kept, and its agent may start some minutes
  later. Set `preparations` in the host's configuration to allow more at once.
  **Consumer action:** none.
