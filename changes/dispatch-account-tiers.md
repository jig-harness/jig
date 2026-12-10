---
release: minor
---

### Added

- `accounts[].tiers` in `dispatch.yaml` (and `dispatch.local.yaml` overrides)
  lets a dispatch host narrow which pickup complexity tiers (`simple`,
  `standard`, `complex`) an account serves, beside `accounts[].stages`.
  Pickup admission derives each candidate's complexity tier using `do-item`'s
  routing rules (with `work_batch` pickups treated as `standard` unless a
  member elevates to `complex`) before reserving a slot, passes over accounts
  whose `tiers` list excludes that tier with an explicit refusal reason
  (`serves simple, standard, not complex`), and exposes configured `tiers` in
  tick receipts, `jig dispatch line --json`, and the dashboard account view.
  **Consumer action:** none.
