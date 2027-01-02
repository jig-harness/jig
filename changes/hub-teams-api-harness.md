---
release:
  harness: minor
---

### Added

- `jig hub teams list`, `history`, `create`, `replace` and `remove` let an
  administrator's agent manage teams from the command line, with `dryRun`
  support and revision checks
  ([steps](../docs/runbooks/teams-with-an-agent.md)).
  **Consumer action:** advised at machine. Before you give anybody
  `teams.configure`, update their dashboard and their `jig hub`: earlier ones
  refuse the answer of a hub that names it.
