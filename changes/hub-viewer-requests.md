---
release:
  hub: minor
---

### Added

- Hosted Hub work requests (retry, hold, release and stop) are recorded as decisions of the recovered coordinator. A hold or stop blocks new claims and invalidates pending offers, a release clears them, only a person releases a stop, and a retry spends one unit of the work's budget. A hold or stop does not interrupt work that is already running yet. Recovery replays each request once and the receipt and `request.show` answer the same afterwards.
