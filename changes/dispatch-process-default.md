---
release: minor
---

### Changed

- **Breaking:** Dispatch defaults to the process runtime on Linux and macOS. **Consumer action:** required at machine. Before upgrading, let pending launches finish with `runtime: orca`, or clear only records that `jig dispatch` identifies as no longer live. To keep Orca workspaces and notices, set `runtime: orca`; for process-runtime notifications, configure `notify.channels`.
