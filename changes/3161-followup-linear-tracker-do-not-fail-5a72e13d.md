---
release: patch
---

### Fixed

- When a merged pull request mentions an archived Linear issue without closing it, `/jig:followup` now records why it skipped the reference comment and continues. Previously, Linear rejected the comment and every retry failed.
