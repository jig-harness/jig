---
release:
  harness: patch
---

### Fixed

- A failed credential command whose error output negates a rate-limit signal
  immediately before it—including across intervening adverbs, auxiliaries, or
  causal links such as `not currently rate limited`, `not actively rate limited`,
  and `no longer rate limited`—is now reported as `credential-command` instead
  of `credential-rate-limited`. Negation is evaluated per matched signal, so an
  independent rate-limit diagnostic on the same line (such as `not currently
  rate limited by the vault; HTTP status 429`) still classifies as
  `credential-rate-limited`.
