---
release: minor
---

`jig dispatch` now leaves the slots an account reserves for `jig worker` free, and counts the worker leases already active before it admits a launch.

### Added

- `accounts[].reserve_for_workers`, and `accounts.<name>.reserve_for_workers` in `dispatch.local.yaml`, keeps that many slots free from dispatch admission. Active worker leases under the host's `workers/leases/` count against `max_per_account` even when no reservation is set, are read again before each launch decision, and the ones beyond an account's reserve count against the load factor's accounts gauge. See [CONFIGURATION.md](../plugin/CONFIGURATION.md).

### Fixed

- A parallel `jig worker` burst no longer starves behind a dispatcher that filled every slot on a shared account: dispatch stops at `max_per_account - reserve_for_workers` and never launches past the account's total while worker leases are active.
- `jig worker` counts the live drive processes on the host that no launch record accounts for, as dispatch does, so the two cannot together pass `max_per_account`.
