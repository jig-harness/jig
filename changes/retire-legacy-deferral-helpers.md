---
release:
  harness: patch
---

### Changed

- The review skill files deferred findings as tracker issues only through the configured tracker interface; the legacy Linear-specific deferral helpers and their Linear client were removed. During a drive, it still records the finding in the pull request's Deferred section if tracker filing fails.
