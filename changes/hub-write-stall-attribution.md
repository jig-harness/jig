---
release:
  hub: patch
---

### Fixed

- The hub journal names slow local commits and recovery-log appends separately. Within them, the recovery log's write-lock wait (`storage.recovery-lock-wait`), its flush at commit (`storage.recovery-flush`), its fold (`storage.recovery-fold`) and the run file's flush (`storage.run-file-flush`) each have their own name. Health names the operation when one accounts for the stall and shows the full pause.
