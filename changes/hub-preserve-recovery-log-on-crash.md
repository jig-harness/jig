### Fixed

- The Hub preserves its SQLite recovery log when an uncaught exception,
  unhandled rejection, or explicit process exit interrupts it. Fatal shutdown
  logs the cause category and ends the process before SQLite can checkpoint
  the log. SIGTERM still closes the Hub in order.
