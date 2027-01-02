---
release:
  harness: patch
---

### Fixed

- Review setup uses a checkout name of its own and tries again when Git reports a failed lock open and the checkout's registration has disappeared. Two reviews at the same moment no longer share one registration.
