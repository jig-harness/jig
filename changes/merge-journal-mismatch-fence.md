---
release: patch
---

### Fixed

- A delegated merge that recorded a mismatch is no longer retried: a later refusal on the same attempt is treated as a sent outcome, so that pull request's head stays fenced. A refusal on that attempt also keeps the host's pending unverified merge in place, so another pull request cannot merge on this host before the mismatch is answered. **Consumer action:** none.
