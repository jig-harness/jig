---
release:
  harness: patch
---

### Added

- Governed Linear transport rate-limit handling honours `x-ratelimit-complexity-remaining`, `x-ratelimit-complexity-reset`, and `x-complexity` headers alongside request-window headers when holding a spent pass, and the dispatcher accepts read-only Linear pickup offers from the Hub.
