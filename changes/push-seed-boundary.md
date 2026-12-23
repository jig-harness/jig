### Changed

- The Hub builds the Web Push baseline in batches so dashboard requests can
  keep running during startup and after a feed gap. A restart can resume from
  the saved baseline without suppressing newer notifications.
