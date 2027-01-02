---
release:
  hub: patch
---

### Fixed

- A conflict repair round that a host refuses before its launch because the base branch moved no longer counts as a failed try or an idle strike and is offered again against the new base, while staying bounded by the unstarted-round streak (`FREE_UNSTARTED_ROUNDS`) and round limit (`MAX_ROUNDS`) if the base keeps moving; rounds that actually launched or published continue to count from the Hub's own effect record.
- A pending base-branch move recorded by a Hub merge now holds back new repair rounds on that base branch until repository invalidation runs, closing the short gap for first and later rounds alike.
