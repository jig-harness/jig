---
release:
  hub: patch
---

### Fixed

- Keep private poller pages pending after `invalid-request` and pace retries.
  After correcting invalid source data, repair mode can reread the saved
  range without blocking the ordinary sync on an earlier repair.
