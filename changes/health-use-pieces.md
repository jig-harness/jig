---
release:
  hub: patch
breaks_older_readers: true
---

### Fixed

- An open Health page now shows slot-use figures from one moment. A launch or
  report that arrives while the figures are being read stays out of that read
  until the next refresh, so the host's busy count and the per-model figures no
  longer disagree, and a retry that starts meanwhile is not counted beside the
  attempt it replaces. One host's status reports are also read in bounded pieces
  instead of one piece that grows with its history. A Health page that goes away
  no longer keeps that shared read running: it stops once no page waits for it,
  so a page that closed or timed out cannot delay other viewer reads.
