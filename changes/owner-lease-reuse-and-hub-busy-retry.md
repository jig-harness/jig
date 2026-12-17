---
release: patch
---

### Fixed

- The dispatcher now reuses a signed repository owner lease from `hello` or `/v1/renew` for up to 15 seconds while its drain margin holds (and coalesces concurrent renewals) instead of firing a fresh `POST /v1/renew` on every owner-gated check, and the hub's host-protocol writes now retry brief SQLite write-lock contention asynchronously instead of failing immediately with `503 unavailable`. Single-repository ticks no longer burst redundant renewals into a busy failure that starves station answer settlement. **Consumer action:** none.
