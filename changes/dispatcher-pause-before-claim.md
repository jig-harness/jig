---
release:
  harness: patch
---

### Fixed

- When a host dispatcher passes the earlier checks and sees a pause at the
  final check before claiming, it sends no decline and can retry the same
  offer after `resume` if it is still open. Earlier refusals still send the
  usual decline, including when a runner or sign-in is unavailable or the
  harness check fails. If another batch arrives during the checks, the host
  can reread the offer while paused and decline it as `draining`. The Hub can
  make a new offer after `resume`.
