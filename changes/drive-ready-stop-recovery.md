---
release: patch
---

### Fixed

- A drive retries transient reads when checking a Ready mark its round already recorded and keeps the helper’s errors in the drive log.
- After review converges, a drive that stops on a Ready-mark error attempts a guarded release of its own CI hold on the reviewed head.
- The dispatcher can re-arm a drive that stops with a transient tool failure.
