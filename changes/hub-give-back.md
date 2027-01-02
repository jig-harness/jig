---
release:
  hub: minor
---

### Added

- `give-back <config> <owner>/<repository>` hands a repository from the Hub to
  another dispatcher. The Hub stops offering its items at once, waits for the
  running attempt (or ends it, with `--stop`), then releases the binding and
  prints the pull requests and issues left open on GitHub. Start the other
  dispatcher only after that. `take-back <config> <owner>/<repository>
  --other-stopped` takes the repository again once you have stopped the other
  dispatcher
  ([guide](../packages/hub/README.md#give-a-repository-back)). Both are for an
  owner without a registry.
