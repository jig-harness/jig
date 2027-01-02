---
release:
  hub: minor
---

### Added

- The Hub's dashboard, Relay, follows work from the offer to the draft pull
  request without a reload: offered, running, waiting for your approval with
  the command to run, and the pull request with a link. Items link to GitHub.
- Work, Merge and the search filter, sort and page through everything you can
  see. A row that no host has started on says so.
- Stop or hold a running attempt from its row. The row says that a stop was
  requested until the host confirms it or its lease ends.
- After a lost connection, a Hub restart or a sleeping laptop, Relay reconnects
  by itself. Until it has, it dims what it last knew and says how old that is.

### Fixed

- Relay's Account page lists your Hub tokens behind the trusted front. It kept
  signing in again instead.
