---
release: patch
---

### Fixed

- A drive that stops during final CI records the failed step and its error in
  the driver log and stop record. Dispatch distinguishes read and tool failures
  from failed gates and keeps the bounded output log of unsuccessful runs until
  garbage collection.
