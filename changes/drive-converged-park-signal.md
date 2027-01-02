---
release:
  harness: patch
---

### Fixed

- A signal during the converged drive's CI park releases the state lock so the
  driver can record its stop in the pull request ledger.
