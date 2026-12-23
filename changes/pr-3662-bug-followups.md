---
release: patch
---

### Fixed

- Cancelling a credential command whose output holds more distinct values than
  one command may teach the process now reports that refusal, instead of
  replacing it with the cancellation.
- Cancelling a run that has a cancellation signal but no deadline now ends the
  descendants of the command on POSIX too: the command gets its own process
  group, so the cancellation reaches its whole tree.
