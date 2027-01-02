---
release:
  harness: minor
---

### Added

- A hosted dispatcher can hold back how fast it writes while it prepares
  workspaces: `preparationMiBPerSecond` in the host's configuration names a rate
  for all of a host's checkouts and setup commands together. An install that
  copies every package writes gigabytes in seconds, and a Hub on the same disk
  then waits for its own small writes. Without the line a host prepares at full
  speed, as before. A host that cannot hold the rate says
  `preparation-pace-unavailable` once.
  **Consumer action:** advised at machine. On a machine that also runs the Hub,
  set `"preparationMiBPerSecond": 60` in the host's configuration and restart
  the dispatcher. Starts then take longer, and a very large setup can meet its
  time limit. Before you go back to an older release, take the line out: older
  releases refuse it.
