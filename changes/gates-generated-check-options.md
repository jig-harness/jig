### Added

- The M2 generated-file inventory runner now accepts programmatic `filter`, `withSlot` and `maxConcurrency` options (and `main` takes a `cwd`), so a caller such as the repository gate planner can run only the checks a change owes while sharing a concurrency budget. Its command-line arguments and behaviour are unchanged: without a filter, every declared check still runs.
