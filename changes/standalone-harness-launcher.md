---
release: minor
---

### Added

- The plugin carries the launcher of the
  [standalone harness](../GLOSSARY.md#standalone-harness), a `jig` program that
  will be installed once on a machine, apart from the plugin. The launcher
  (`runtime/standalone-harness.ts`) starts only the program that the harness's
  [installation record](../plugin/RECORDS.md#the-standalone-harness-installation)
  names, or one the caller names by absolute path, digest, signed release
  manifest and key. Before every start, and without the network, it checks who
  can change those files, their digests, the signature and the operations the
  release offers. When anything does not match it gives the program no work,
  says why and how to reinstall, and exits `4`. No release of the harness is
  published yet and no skill starts it, so Jig runs as before.
  **Consumer action:** none.
