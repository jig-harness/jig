---
release: patch
---

### Fixed

- Count a dispatch dashboard failure even when the tick was already waiting for a tracker rate limit to reset.
- Keep hub fallback receipts and log reasons in a stable order across concurrent page reads.
