---
release:
  hub: patch
---

### Fixed

- The Hub offers an issue again to a host whose harness reported a tool mismatch, such as a start handshake that did not answer in time, without waiting for that host to restart: a first such decline gives way once the host reports a later status with a free slot, or after five minutes at the latest, and a repeated one after five minutes. Other declines keep their rules.
