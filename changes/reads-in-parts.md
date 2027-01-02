---
release:
  hub: patch
---

### Fixed

- A pull request with many review threads or checks no longer stays unread
  because its pages take longer than one read. The next read goes on where the
  last one ended.
- The hourly scan of a large repository goes on where it was interrupted, also
  after a restart of the Hub, in place of starting over each time.
