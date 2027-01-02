---
release:
  harness: patch
---

### Changed

- One machine can now build the `jig` program for Linux and macOS, on x64 and
  arm64. Two machines that build the same commit for the same day, after the
  same earlier release, get the same files. An installed `jig` works as before.
