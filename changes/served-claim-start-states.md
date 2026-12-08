---
release: patch
---

### Fixed

- Served queues honor the repository's claim start states before launching
  pickups, including for children that inherit an epic's assignment.
  Start-state refusals stay quiet on the line. The audit flags served queue
  states that the claim excludes.
