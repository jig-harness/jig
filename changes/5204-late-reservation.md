---
release:
  harness: patch
---

### Fixed

- A write of a repair round, a follow-up or a pickup goes on when the Hub
  stored its reservation and then answered too late. The dispatcher asks again
  with the same key and gets the same reservation. Before, it met its own
  reservation, sent nothing more and left the rest to a person.
