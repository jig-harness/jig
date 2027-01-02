---
release:
  harness: patch
---

### Fixed

- A failed run's kept text no longer loses everything that merely names a
  variable of the runner's sign-in, the place of one of the host's private
  files, or the host of a proxy's address: only the secret values are taken out.
  More written forms of a value are recognized, and a part of a proxy's address
  that could be a key is masked. A harness that the host had checked but that
  no longer fit at the launch is now recorded with that cause, instead of "The
  harness ended without an answer". **Consumer action:** none.
