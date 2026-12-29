### Fixed

- When a listener fails to close during shutdown, the installed Hub now
  writes `listener-close-failed` to standard error, exits 1, and does not log
  `hub.stopped`; before, it reported a clean stop. Normal shutdowns are
  unchanged: this happens only when a port could not be closed.
