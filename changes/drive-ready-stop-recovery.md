---
release: patch
---

### Fixed

- A drive retries transient reads when checking a Ready mark its round already recorded and keeps the helper’s errors in the drive log.
- After review converges, a drive that stops on a Ready-mark error attempts a guarded release of its own CI hold on the reviewed head.
- The dispatcher can re-arm a drive that stops on a tool failure the failing step itself recorded as retry-safe: the stop’s probe carries an explicit `retrySafe` field — set only by a step that knows its failure left nothing ambiguously half-done on the forge — the closing report carries it as the validated `retry_safe` signal beside a line-owned next step, and the dispatcher’s bounded re-arm requires it. A Ready-mark or CI-hold release failure, an uncaught driver error and a failed CI-repair pass record no signal and stay a person’s.
