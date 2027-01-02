---
release:
  hub: patch
---

### Fixed

- The hub journal names the wait for a synchronous recovery copy apart from the recovery log's own: its write-lock wait (`storage.recovery-copy-lock-wait`), its flush at commit (`storage.recovery-copy-flush`) and its fold (`storage.recovery-copy-fold`). A stall then says which of the two disks was slow. The database's flush at commit is now `storage.local-flush`; `storage.local-commit` keeps the rest of the commit.
