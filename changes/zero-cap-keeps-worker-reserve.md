---
release:
  harness: patch
---

### Fixed

- A machine file account held with `max_per_account: 0` now accepts a positive `reserve_for_workers`, rather than refusing the file for a reservation above the cap. A reservation above a positive `max_per_account` is still refused. **Consumer action:** none.
