---
release: patch
---

### Fixed

- The hub checks for fresh GitHub webhook failures on every redrive run. It
  asks newest first, skips deliveries older than the reconciliation sweep
  interval, and reports skipped and still-pending counts. Each scheduled run
  can send up to 80 redelivery requests.
