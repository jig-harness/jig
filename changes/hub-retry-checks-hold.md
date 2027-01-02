---
release:
  hub: patch
---

### Fixed

- Hosted Hub source reads recheck the circuit breaker before reserving budget
  or sending a retry, so concurrent reads waiting to retry stop and refund any
  unused reservation once another read has opened the source's hold.
