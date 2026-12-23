### Changed

- The Hub builds the Web Push baseline in batches so dashboard requests can
  keep running during startup and after a feed gap. A restart or a failed
  attempt can resume from the saved baseline without suppressing newer
  notifications. A later edit no longer notifies a device of a change that is
  older than its subscription.
