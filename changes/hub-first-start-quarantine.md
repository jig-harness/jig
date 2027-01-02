---
release:
  hub: patch
---

### Fixed

- A new hosted Hub now admits no work for six minutes from its first start, as the design requires. A restart keeps the same end time, and admissions then open without a restart. `GET /ready` says that the Hub is quarantined and until when. Before, a freshly provisioned Hub admitted work at once. A host cannot join until the six minutes are over.
