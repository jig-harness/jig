---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The standalone harness ships with precompiled bytecode, and its launcher
  closes the handshake input as soon as it sends the request. This reduces
  startup failures on busy machines.
