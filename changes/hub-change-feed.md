---
release: minor
---

### Added

- The hub serves its change feed: an enrolled host calls `POST /v1/changes` to wait until a pull request or Linear issue in its scope moves, instead of polling the forge. Each target the hub keeps has a version that an applied delivery, the re-validation of active pull requests and the hourly sweep move, with the kinds that moved (`head`, `checks`, `reviews`, `comments`, `labels`, `state`). The answer names targets, versions and kinds, never facts, and carries a cursor good for 24 hours. A call with nothing to report is held for up to 55 seconds, and a host holds at most 32 at once. The watch credential a host receives at enrollment may call it, and nothing else, and one of those 32 places is kept for the host's own credential. `hello` advertises `changes-v1`. [Hub setup](../plugin/hub/README.md#what-runs).
  **Consumer action:** none.
