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
  **Consumer action:** advised at machine, instructions. Keep machines that
  rely on these commands, a plugin hub or the operator skill on `main`'s
  release. On a machine that ran `jig install hub`, remove the hub's job
  with `jig uninstall hub` before upgrading: this release no longer knows
  the component, so its job would keep failing and `jig uninstall` could not
  remove it. A machine file's `hub:` and `workers:` keys still read and are
  ignored. **Detect:** `text:jig send`, `text:jig ask`, `text:jig worker`,
  `text:jig hub`, `text:/jig:operator`.
