---
release:
  plugin: patch
  harness: patch
---

### Changed

- The plugin cache drops its merge-conflict library and marketplace
  maintenance helpers. The harness bundles them with the commands that
  use them. The plugin gate checks the built file list for local skill
  scripts and host commands.
