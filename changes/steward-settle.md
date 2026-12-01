---
release: minor
---

### Added

- Allow an owner host to opt in to steward settlement with `steward.remit: [settle]`. Jig can link a stalled pickup to a verified open pull request or release a stale claim after checking current tracker, forge, and workspace evidence. Each applied change leaves a tracker comment with the checks and reversal.
