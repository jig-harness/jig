---
release:
  harness: patch
---

### Fixed

- Start managed Antigravity runs again: the native client asks
  `www.googleapis.com` whose account it is signed in with and ended because the
  isolation refused that address. The harness now passes on that one question
  and still refuses everything else there, uploads included, also when
  `JIG_ANTIGRAVITY_HOSTS` lists the host. When a run ends for want of a refused
  address, the reason names the address and says that the isolation refused it,
  not Google. A run that cannot reach its sign-in because the network is away
  is started again for up to three minutes, so that the issue keeps its
  attempt. **Consumer action:** none.
