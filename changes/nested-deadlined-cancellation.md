---
release: patch
---

### Fixed

- Cancelling a deadlined command whose child itself runs deadlined commands
  now ends every nested process, even when a middle command is slow to relay
  the signal or ignores it. The POSIX cancellation paths capture the process
  groups under each tracked command before sending the first signal, then
  signal and force-kill the whole tree rather than relying on a middle
  process to forward it within the same 250 ms grace. The Windows tree
  cancellation is checked against the same nested shape.
