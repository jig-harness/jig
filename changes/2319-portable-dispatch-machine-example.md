---
release:
  plugin: patch
---

### Changed

- Clarified the `runtime` row in [CONFIGURATION.md](../plugin/CONFIGURATION.md#the-machines-dispatch-file)
  so readers know to omit `runtime` to inherit the platform default (`process`
  on Linux and macOS, `orca` elsewhere) and how to set `runtime: process` (also
  supported on x64 Windows) or `runtime: orca` explicitly. **Consumer action:**
  none.
