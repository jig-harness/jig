---
release: patch
---

### Fixed

- A due steward pass now asks for an account before it reads its digest. When
  every account slot is busy, the host's load holds launches or the tick admits
  none, the dispatcher records why the pass waits and reads no digest, so it no
  longer spends minutes of forge reads under the tick's lock on a pass it then
  discards. **Consumer action:** none.
