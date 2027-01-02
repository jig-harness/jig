---
release:
  harness: patch
---

### Fixed

- Dated Claude usage-limit reset clauses with an optional four-digit year
  (such as `resets Jan 3, 2027, 10am (Europe/Amsterdam)`, with or without a
  comma after the year) now resolve to that explicit year in the shared
  wall-clock parser, drive quota detection, and harness refusal parsing.
  Clauses with a past explicit year stay in the past instead of rolling into
  the next year, and callers treat past or out-of-range resets as unknown.
