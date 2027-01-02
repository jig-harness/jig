---
release:
  harness: minor
---

### Added

- Merging from the dashboard works when one host serves the repositories of
  several GitHub owners. The publisher's `merge.tokenFiles` names the merge
  App's token file for each owner, and each merge uses only the token of its
  repository's owner. One owner's `merge.tokenFile` keeps working. The
  dispatcher now refuses to start when a merge token file is also a publisher
  token file, and it logs `merge-ready` or `merge-off` for each owner
  ([setup](../packages/hub/README.md#send-dashboard-merges-from-this-host)).

### Fixed

- The merge App can merge into a branch that GitHub rulesets protect. The
  publisher asks GitHub whether the App can bypass them, and needs no access
  to Administration or issues for it.
