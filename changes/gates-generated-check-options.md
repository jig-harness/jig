### Added

- The M2 generated-file inventory runner now accepts programmatic `withSlot` and `maxConcurrency` options (and `main` takes a `cwd`), so callers such as the repository gate runner can share a concurrency budget across generated-file checks. Its command-line arguments and behaviour are unchanged.
