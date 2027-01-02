---
release:
  harness: patch
---

### Fixed

- When the Hub stops answering an evidence read before a repair round or
  follow-up starts, the dispatcher retries for up to three minutes while the
  attempt's lease lasts.
  Other agents on the same machine keep running under their own leases.
