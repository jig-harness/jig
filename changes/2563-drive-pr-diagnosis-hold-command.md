---
release:
  harness: patch
---

### Fixed

- `drive-pr` no longer marks a failed CI-diagnosis outcome write as retry-safe
  while the started diagnosis reservation remains in drive state, preventing an
  automatic re-drive from overwriting an unrecorded diagnosis as interrupted,
  and its Ready-mark error hold notice and kept-hold ledger summary now print an
  installation-independent guarded release instruction (`jig skill drive-pr
  ci-hold release`, with the plugin's standalone-launcher replacement for
  installations without `jig` on `PATH`) without host-local paths instead of a
  bare `ci-hold.ts` script name.
