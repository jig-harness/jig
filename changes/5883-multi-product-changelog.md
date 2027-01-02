---
release:
  plugin: minor
  harness: minor
---

### Added

- The `changelog` skill supports releasing several products independently from one repository through `changelog.products` in `.config/jig.yaml`, each with its own changelog, tag prefix, version source, `first_version`, `held` state, `release_paths`, `exclude_paths`, `placeholders` and `consumer_actions_record`.
- Change notes in multi-product repositories accept `release: { <product>: patch|minor|major }` and an optional `breaks_older_readers: true` field; `release.ts --json` reports per-product `consumerAction` and `breaksOlderReaders` flags.
- Single-product repositories configured with `changelog.file` keep identical command output byte for byte.
