### Fixed

- When the installed Hub is stopped and nothing else goes wrong, an error from
  closing one of its reserved listening sockets is now reported: the Hub writes
  `listener-close-failed` to standard error and exits 1, without logging
  `hub.stopped`. Before, errors from closing these reserved sockets were
  ignored and the stop looked clean. If another error came first, standard
  error names that one.
