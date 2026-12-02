---
release: minor
---

### Changed

- **Breaking:** Dispatch defaults to the process runtime on Linux and macOS. **Consumer action:** required at machine. Before upgrading, let pending launches finish with `runtime: orca`, or clear only records that `jig dispatch` identifies as no longer live. To keep Orca workspaces and notices, set `runtime: orca`; for process-runtime notifications, configure `notify.channels`. The process runtime passes a dispatched session only a base set of environment variables, so a host that relied on the environment for tracker or forge authentication (`GH_TOKEN`, `LINEAR_API_KEY`, Jira tokens) must list each such name in `process.env_keep` before switching, or keep `runtime: orca`.
