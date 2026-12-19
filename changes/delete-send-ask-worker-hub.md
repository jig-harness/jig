---
release: minor
---

### Removed

- **Breaking:** `jig send`, `jig ask`, `jig worker` and `jig hub` are gone
  from the hosted-hub line, together with the `operator` skill and the
  plugin's own hub (`plugin/hub/`, `tools/hub/`), which the hosted hub in
  `packages/hub/` replaces. `jig` now refuses the four commands as unknown.
  The dispatcher no longer enrolls in a hub, probes one or reads its copies;
  drive passes read the forge directly. The dispatch dashboard's act route
  refuses every command, and taking over a held run through `jig dispatch
  attach` is refused. Skills that offer an isolated `jig worker` fall back to
  a native subagent. The removed commands and their documentation live on
  `main`.
  **Consumer action:** advised at machine, instructions. Before upgrading,
  remove any installed hub job with `jig uninstall hub --machine --yes`
  using the old release as the hub's OS user. Follow the
  [standalone ownership migration](../plugin/CONFIGURATION.md#moving-from-owner-leases-to-standalone-ownership).
  Machines that rely on the removed commands or skill can stay on a release
  from `main`. **Detect:** `text:jig send`, `text:jig ask`, `text:jig worker`,
  `text:jig hub`, `text:/jig:operator`.
