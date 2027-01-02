---
release:
  plugin: minor
---

### Changed

- **Breaking:** the plugin's launcher reads the new form of the installation
  record, and no longer the earlier one. **Consumer action:** required at
  machine. This is only for a machine whose `jig` was built and installed from a
  clone: remove `~/.jig/harness/installation.json` and install `jig` anew. A
  machine that had joined a hub stays enrolled.
- A skill whose plugin does not fit the installed `jig` stops and names the one
  command to run.

### Added

- The launcher repairs an upgrade of `jig` that was cut off before it starts
  anything.
