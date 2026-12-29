---
release: patch
---

### Fixed

- A `drive-pr` driver that is killed in the middle of a pass no longer lets
  the next start put a second agent beside the first. Each pass is recorded
  against the drive's locks before its agent starts; the next start refuses
  while that pass still runs and goes on by itself once it has ended. A pass
  that cannot be recorded does not start, and one whose process group cannot
  be saved is stopped by its driver. A refusal names the clone and token of
  the one lock row it is about. On Windows such a lock now stays until the host
  restarts. On macOS, when the driver was killed before it saved the process
  group, it stays until a person removes that row. **Consumer action:** none.
