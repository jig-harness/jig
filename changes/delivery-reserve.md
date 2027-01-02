---
release:
  hub: patch
---

### Fixed

- With Linear webhooks configured, issue listings leave room for delivery
  reads and offer checks in the hosted Hub's hourly allowance.
- GitHub deliveries that change the pickup or hold label can still trigger a
  read after a repository spends its background allowance. Publication and
  repair reads keep their existing reserve.
- A request delayed past the hour boundary no longer sends on an expired
  hourly reservation.
