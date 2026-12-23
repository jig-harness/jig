---
release: patch
---

### Fixed

- A failed credential command whose error output negates a rate limit with an
  adverb in between, such as `not currently rate limited`, is now reported as
  `credential-command` instead of `credential-rate-limited`.
