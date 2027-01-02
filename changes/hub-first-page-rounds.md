---
release:
  hub: patch
---

### Changed

- The dashboard's first page asks the Hub's database less often on a Hub with
  many open pull requests: 408 times where it was 607, with 1,000 of them. It
  looks through the opened pull requests once, not once for every 25 rows.
  **Consumer action:** none.
