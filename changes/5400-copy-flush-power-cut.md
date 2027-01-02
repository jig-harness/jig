---
release:
  hub: patch
---

### Fixed

- **A write error in the recovery log's synchronous copy, followed by a power
  cut, no longer leaves a copy that every start refuses (jig#5400).** Only a Hub
  with `recoveryCopyPath` was affected. A start that brings the copy up to date
  now writes the end of the copy to the disk again first, as it does for the log.
- When the copy is damaged or empty and no damage was found in the log itself,
  the refusal names the copy and explains how to move it away and run
  `provision`. It used to name the log or suggest `rebuild-log`, which needs the
  copy.
  **Consumer action:** none.
