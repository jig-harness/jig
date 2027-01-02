---
release:
  harness: patch
---

### Fixed

- A host asks again for an offer whose claim the Hub refused while it read the
  issue again, as it does after each start. Before, the host ignored that offer
  until it restarted.
