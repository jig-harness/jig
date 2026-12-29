### Fixed

- When closing one of the installed Hub's listeners reports an error during
  shutdown, the Hub now writes `listener-close-failed` to standard error and
  exits 1, without logging `hub.stopped`. Before, some of these errors were
  ignored and the stop looked clean.
