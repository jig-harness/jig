---
release:
  harness: patch
---

### Fixed

- A running host dispatcher no longer exits when a signed Hub request hits a
  transient `signature-expired` refusal after a slow step or brief clock skew.
  The Hub client re-signs once with a fresh clock and nonce per request, and
  the dispatcher's feed and lease loops tolerate a bounded number of
  consecutive `signature-expired` refusals before ending. A clock set back
  between the two signatures does not lengthen the lease; the Hub's signature
  timing window check stays unchanged.
