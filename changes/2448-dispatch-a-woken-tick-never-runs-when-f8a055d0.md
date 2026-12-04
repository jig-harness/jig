---
release: patch
---

### Fixed

- A dispatcher wake can load a file-backed systemd credential and run the installed wrapper for the requested repository. The dispatcher health check reports configurations that prevent waking.
