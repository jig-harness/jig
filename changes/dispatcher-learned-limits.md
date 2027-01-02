---
release:
  harness: patch
  hub: patch
---

### Fixed

- When a runner reaches its account limit and returns no result, the Hub can
  offer the pickup to another runner without spending an attempt. The
  dispatcher remembers the limit across restarts and skips the account
  until the provider's reset time or a renewed sign-in.
