### Fixed

- The Hub preserves its SQLite recovery log when an uncaught exception,
  unhandled rejection, or explicit process exit interrupts it. Fatal shutdown
  logs the cause category and ends with `SIGKILL` before SQLite can checkpoint
  the log. `SIGTERM` still closes the Hub in order. For a systemd-managed Hub,
  use `Restart=on-failure` with `RestartSec=5s` and set
  `StartLimitIntervalSec=0` so repeated crashes do not exhaust a start limit.
