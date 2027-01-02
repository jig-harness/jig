---
release:
  harness: minor
---

### Added

- `jig --version` and `jig version` print the version and the source commit. A
  `jig` built from a checkout prints its commit and no version number. The
  dispatcher answers `--version` the same way.
- `jig hub version` says which version and commit a hub runs, to a caller the
  hub has signed in.

### Changed

- **Breaking:** `jig` reads the new form of the signed release list
  ([its form](../plugin/RECORDS.md#the-release-list)), which names every part of
  a release: the plugin, `jig` for each platform, the dispatcher, and the hub's
  parts when the release has them. A list that lacks one of them, or whose
  harness lacks an operation that the plugin needs, is refused. An installation
  from before the first release is told to install anew. **Consumer action:**
  required at machine. This is only for a machine whose `jig` was built and
  installed from a clone: remove the installation record that the message names
  (`~/.jig/harness/installation.json` unless Jig's folder is elsewhere) and run
  `jig install` again. The machine stays enrolled with its hub.
- `jig install --trust-key` takes the public key as one line of base64, as a
  release's own `release.pub` holds it, and no longer as PEM.

### Fixed

- A harness built later by the hub's installer can replace the one built before
  it. Each build from another commit, or with another Bun, now gets a higher
  release number, kept beside the signing key.
