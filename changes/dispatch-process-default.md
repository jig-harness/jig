---
release: minor
---

### Changed

- **Breaking:** Dispatch defaults to the process runtime on Linux and macOS. **Consumer action:** required at machine. Set `runtime: orca` to keep Orca workspaces, or finish pending launches first, list tracker and forge credential variables in `process.env_keep` and configure `notify.channels`; see the `runtime` field in [CONFIGURATION.md](../plugin/CONFIGURATION.md).
