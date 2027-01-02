---
release:
  hub: patch
---

### Fixed

- When the installed Hub is stopped and nothing else goes wrong, an error from
  closing one of its reserved listening sockets is now reported: the Hub writes
  `listener-close-failed` to standard error and exits 1, without logging
  `hub.stopped`. Before, an error that such a close handed back was ignored and
  the stop looked clean. If another error came first, the diagnostic on
  standard error is that error's, which is `internal-defect` for one the Hub
  doesn't expect.
