---
release: patch
---

### Fixed

- Count a dispatch dashboard failure even when the tick was already waiting for a tracker rate limit to reset, and record the wait on the tick's receipt so its failure ledger and its reader name the same cause.
- Keep hub fallback receipts and log reasons in a stable order across concurrent page reads, for open pulls and merges alike.
