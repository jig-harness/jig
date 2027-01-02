---
release:
  harness: patch
  hub: patch
---

### Fixed

- The Hub checks the repository's owner lease before granting an owner-duty
  claim, admitting a launch, or admitting each write. An expired or replaced
  lease cannot authorize any of these steps. An admitted effect's receipt
  expires by the owner lease's deadline, and a successor waits for unsettled
  admissions from the previous owner.
