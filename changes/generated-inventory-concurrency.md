### Fixed

- The generated-file inventory runner requires a finite `maxConcurrency` of
  at least 1 and rounds fractions down. It reports a refused concurrency slot
  as a check that could not start, reports the completed checks, and runs the
  later ones. Serial checks report process-tree cleanup failures on stderr.
- On Windows, generated-file checks wait for the process-tree cleanup result
  and retain the helper's diagnostics. A check that times out reuses the
  cleanup already started at its deadline.
