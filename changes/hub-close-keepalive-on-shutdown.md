### Fixed

- The Hub closes keep-alive connections promptly on `SIGTERM` instead of waiting
  for the listener drain deadline, and bounds listener draining by the shutdown
  budget that remains, so an orderly stop finishes within `shutdownMs` even
  under load.
