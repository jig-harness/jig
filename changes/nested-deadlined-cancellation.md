---
release:
  plugin: patch
  harness: patch
---

### Fixed

- Cancelling a deadlined command whose child itself runs deadlined commands
  now ends every nested process, even when a middle command is slow to relay
  the signal or ignores it. The POSIX cancellation paths capture and revalidate
  owned descendants before signalling and again on escalation — including
  groups started during the grace window and surviving groups whose leader
  already exited — rather than relying on a middle process to forward the
  signal within the same 250 ms grace. The Windows tree cancellation is checked
  against the same nested shape.
