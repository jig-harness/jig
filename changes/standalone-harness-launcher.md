---
release: minor
---

### Added

- The plugin carries the launcher of the
  [standalone harness](../GLOSSARY.md#standalone-harness), a `jig` program that
  will be installed once on a machine, apart from the plugin. The launcher
  ([source](../plugin/runtime/standalone-harness.ts)) starts only the program that the harness's
  [installation record](../plugin/RECORDS.md#the-standalone-harness-installation)
  names. A caller that names the program by absolute path, digest, signed
  release manifest and key pins which installed set it expects, and the record
  must name that same set. Before every start, and without the network, it
  checks who can change those files themselves and the folders above them,
  their digests, the signature and the operations the release offers, and
  checks the program's digest and folders again right before it starts. When
  anything does not match it gives the program no work, says why and how to
  reinstall, and exits `4`. Windows starts are refused until the launcher can
  verify access-control lists. A downloaded release is installed through the
  launcher too (`--release <folder> --trust-key <key file>`): it checks the
  signed manifest and the folder's program before that program's own installer
  runs. For a work order, the harness checks
  the prepared worktree against the order's repository on an installed
  forge, its exact commit objects and a clean index and working tree before
  the agent starts, reads files through a directory-relative walk on
  Linux, runs managed Claude Code orders on Linux alone, in an isolation it
  checks before each start, refuses managed Codex orders and advertises no
  owner duty without a typed output contract; Windows and other
  platforms without that walk refuse managed reads. No release of the harness
  is published yet and no skill starts it, so Jig runs as before.
  **Consumer action:** none.
