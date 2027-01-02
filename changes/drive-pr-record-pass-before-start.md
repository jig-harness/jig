---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A `drive-pr` driver that is killed in the middle of a pass no longer lets
  the next start put a second agent beside the first while anything it can
  find of the pass still runs. Each pass is recorded
  against the drive's locks in the drive database before its agent starts; the
  next start refuses while that pass still runs and goes on by itself once it
  has ended. When the database cannot take that record, because it is
  read-only, full or stays busy, the drive now ends without starting the pass
  and says why. A started pass whose process group cannot be saved is stopped
  by its driver, and so is one whose lock another driver took while it started,
  also when the database takes no write any more. A refusal names the clone and token of
  the one lock row it is about. On Windows such a lock now stays until the host
  restarts. On macOS, when the driver was killed before it saved the process
  group, it stays until a person removes that row. Two helpers of a pass are
  still not found: on macOS one that moved to a session of its own, and on
  Linux one that dropped the pass's token when the driver was killed before it
  saved the process group. **Consumer action:** none.
