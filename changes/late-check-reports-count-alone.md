---
release:
  hub: patch
---

### Fixed

- Reading a commit or pull request again no longer makes the hub count every
  check of an earlier day again. After midnight UTC, one read of a commit with
  many checks could stop a busy hub for a minute. A repeated check or review
  thread now changes the stored totals only by what changed.
