---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The standalone launcher forwards stop signals to the harness during its
  startup handshake and command execution. A stop during the handshake
  ends the launch before the requested command starts.
