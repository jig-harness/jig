---
release: minor
---

### Added

- `jig dispatch` takes a per-stage slot cap on an account
  (`accounts[].stage_caps` in `dispatch.yaml` or `dispatch.local.yaml`, for
  example `{rearm: 8}` under `max_per_account: 14`). Once a stage holds its
  cap, its launches wait while the account's other stages keep taking the
  remaining slots, so long drives no longer crowd out follow-ups and pickups.
  A cap of `0` holds the stage out of the account. A takeover that shares its
  replaced record's slot is never refused by a cap. Waits name the capped
  stage and its `held/cap`; the receipt and `jig dispatch line --json`
  (`stageCaps`) show each capped stage's occupancy. See
  [CONFIGURATION.md](../plugin/CONFIGURATION.md).
