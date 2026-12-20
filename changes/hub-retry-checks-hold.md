### Fixed

- Concurrent hosted Hub reads no longer send a retry or charge the hourly
  outbound budget after another read has already opened the source's circuit
  breaker hold.
