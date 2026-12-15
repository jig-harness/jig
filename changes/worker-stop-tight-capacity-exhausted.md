---
release: patch
---

### Fixed

- Worker delegation no longer leaves callers retrying a refused `jig worker` brief in a tight loop: `worker-delegation.ts` prints `retry: false` and a `reason` that forbids retrying and asks for the native fallback, and the scout and review worker procedures now require falling back natively immediately after a `capacity-exhausted` or other refusal. **Consumer action:** none.
