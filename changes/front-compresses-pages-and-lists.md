---
release:
  hub: minor
---

### Changed

- The trusted front compresses the dashboard's page, script, style and font
  and the lists of work it passes on, with Brotli or gzip as the browser
  accepts. On a phone's connection (150 ms, 5 Mbit/s) a start of the
  dashboard with about 4,000 rows moves about a seventh of the bytes it did. Replies
  that carry a token, such as hello's, are passed as the Hub wrote them.
