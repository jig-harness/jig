---
release: minor
---

### Removed

- **Breaking:** `jig send`, `jig ask`, `jig worker` and `jig hub` are gone
  from the hosted-hub line, together with the `operator` skill and the
  plugin's own hub (`plugin/hub/`, `tools/hub/`), which the hosted hub in
  `packages/hub/` replaces. `jig` now refuses the four commands as unknown.
  The dispatcher no longer enrolls in a hub, probes one or reads its copies;
  drive passes read the forge directly. The dispatch dashboard and its browser
  controls for answering parked decisions are removed. Taking over a held run
  through `jig dispatch attach` is refused. Skills that offer an isolated `jig worker` fall back to
  a native subagent. The removed commands and their documentation live on
  `main`.
  Releases from `main` still provide the retired dashboard, commands and skill.
  **Consumer action:** advised at machine, instructions. Before upgrading,
  run `jig uninstall hub --machine --yes` as the hub's OS user on the old release.
  Follow the [ownership migration](../plugin/CONFIGURATION.md#moving-from-owner-leases-to-standalone-ownership).
  Use `jig dispatch line --json` and `jig dispatch log` for status and logs.
  Answer parked drive decisions on the pull request as directed by its ledger.
  **Detect:** `text:jig send`, `text:jig ask`, `text:jig worker`,
  `text:jig hub`, `text:/jig:operator`, `text:jig dispatch dashboard`.
