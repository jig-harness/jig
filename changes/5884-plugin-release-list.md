---
release:
  plugin: minor
---

### Changed

- **Breaking:** The plugin's launcher reads the new form of the signed release
  list, which names every part of a release with its version and source commit,
  and no longer reads the earlier one. No release was ever published in the
  earlier form. **Consumer action:** required at machine. This is only for a
  machine whose `jig` harness was built and installed from a clone: remove the
  installation record that the message names (`~/.jig/harness/installation.json`
  unless Jig's folder is elsewhere) and install `jig` anew. A machine that had
  joined a hub stays enrolled.
- The plugin on `main` says version `0.0.0-dev`. `main` holds the source, which
  can have changes that no released version has. A skill started from it without
  the `jig` program stops and names the command that changes to the `stable`
  channel. What `main` means is in the
  [plugin guide](../plugin/README.md#update-pin-or-remove).
