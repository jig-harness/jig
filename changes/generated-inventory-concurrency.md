### Fixed

- The generated-file inventory runner refuses a `maxConcurrency` value that is
  not a positive finite number, reports a check whose concurrency slot is
  refused as could not start while still reporting the completed checks and
  running the later ones, and keeps the process-tree cleanup diagnostic on its
  serial path.
