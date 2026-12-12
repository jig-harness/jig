---
release: minor
---

### Added

- Configuration may name the pull-request driving stage `drive`: in
  `repositories[].stages` and `accounts[].stages` (the machine file and
  `dispatch.local.yaml`) and as a `routing.stages` row, `drive` reads as
  `rearm`, the stage's name everywhere else (launch records, receipts,
  `jig send … rearm`). A list or mapping that names both `drive` and
  `rearm`, or `drive` twice, is refused, naming the field and, for an
  account, the account ([CONFIGURATION.md](../plugin/CONFIGURATION.md)).
