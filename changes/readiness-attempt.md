---
release: patch
---

### Fixed

- When a pull request’s full readiness reads keep failing while its lightweight mergeability poll confirms there is no conflict, Merge keeps checking until about ten minutes have passed, then explains why it cannot confirm readiness, names the last request actually sent when known, and offers Ask again. A refusal before sending does not count as a request sent, and a successful full read restores normal merge readiness.
