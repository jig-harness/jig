---
release: minor
---

Dispatcher shared-account quota reserves, Codex usage reporting, and urgent alerting for accounts shared with outside consumers.

### Added

- Shared-account quota reserves in `dispatch.yaml` and `dispatch.local.yaml`:
  accounts can declare `outside_consumers` and a per-window `reserve` (free
  percentage kept for outside consumers, such as `reserve: { weekly: 20 }`).
  Admission reads Codex rollout `rate_limits` dynamically from each account's
  configured `config_dir`, stops admitting new launches at or above
  `100% - reserve`, resumes once the window resets, and holds shared Codex
  accounts closed as unread when their usage telemetry cannot be read, may be
  incomplete, or lacks a reserved window.
  **Consumer action:** advised at machine. On dispatcher hosts where a
  subscription login is shared with an outside consumer, declare
  `outside_consumers` and `reserve` on that account in `dispatch.local.yaml`
  and verify with `jig dispatch line --json`.
- Urgent, notified `shared-account-quota` host need: sent once per account
  and window reset, at once even on a channel's first tick, when a declared
  reserve is crossed, when a shared account hits a usage limit, or when an outside consumer reports a quota failure, and
  cleared automatically once the window or wall resets. **Consumer action:**
  none.
- Outside-consumer quota-failure reporting channel via
  `jig send account@host#<name> quota-failure --consumer <name> [--window <window>] [--reset-at <iso>] [--reason <text>]`
  (or JSON files under `~/.local/state/jig/dispatch/outside-quota/<account>/`),
  walling the account until the reported reset or `wall_backoff` and raising
  the urgent `shared-account-quota` need even with no dispatcher pass on the
  account. **Consumer action:** none.
- Codex usage windows (`short`, `weekly`) and declared account reserves now
  appear on `jig dispatch line --json` and on the dispatch dashboard account
  view. **Consumer action:** none.
