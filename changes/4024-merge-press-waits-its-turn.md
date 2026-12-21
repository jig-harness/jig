### Changed

- Pressing Merge on several ready pull requests into one base branch merges
  them one after another. Each press stays valid until its turn and is judged
  again on the new base: the same head, green checks, current review and no
  hold. Before, every press after the first ended with "The base changed".

### Added

- When a pressed merge can't go, the Merge page says why and what to do (a
  branch rule on GitHub, an open review thread, a merge method the repository
  doesn't allow, and more) instead of only "In line". Update the dashboard
  first, then the Hub, then the dispatchers: an older dashboard can't read the
  new reason, and with an older Hub or dispatcher the page says In line as
  before
  ([setup](../packages/hub/README.md#send-dashboard-merges-from-this-host)).
