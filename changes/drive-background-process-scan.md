---
release: patch
---

### Fixed

- On Linux, a process that started before a review pass no longer stops
  the drive when its environment is unreadable. The driver retries reads
  for possible descendants and reports the program name and read error
  when it still cannot verify that the pass's background tasks are gone.
