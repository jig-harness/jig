---
release:
  hub: patch
---

### Fixed

- `bind-source check` reads recorded Hub stops, holds, pending offers, running attempts, and pull-request takeovers when a Hub store is provisioned, so its Linear match preview agrees with the running poller without writing to the Hub, registry, or Linear.
