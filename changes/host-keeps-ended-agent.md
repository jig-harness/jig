---
release:
  harness: patch
---

### Fixed

- A host no longer stops an attempt whose agent has already ended while it
  tells the Hub of that end. When the Hub was away for a few minutes just as
  the agent ended, the host waited for its answer with the lease still
  counting as running, and once the lease ran out it ended the attempt and
  threw away the agent's result. The host now marks the agent as ended first,
  so its own lease timer and a Hub answer that the lease expired or that the
  work is quarantined no longer stop such an attempt. A host shutdown, a lost
  or stale lease, work stopped for any reason but a hold, and a renewal the
  Hub refuses outright still stop it.
