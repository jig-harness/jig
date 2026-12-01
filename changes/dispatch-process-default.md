---
release: minor
---

### Changed

- **Breaking:** Dispatch defaults to the process runtime on Linux and macOS. **Consumer action:** required at machine. To keep dispatching into Orca workspaces and using Orca notices, set `runtime: orca` in the machine dispatch file before upgrading. To use the process runtime with the notify stage, configure a channel under `notify.channels`.
