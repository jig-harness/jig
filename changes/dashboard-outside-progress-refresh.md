---
release:
  hub: patch
---

### Fixed

- Work's Queue view refreshes the "In progress outside Jig (N)" count on the live heartbeat while the compact feed is open, so a tracker claim that starts or ends updates the count without a reload.
