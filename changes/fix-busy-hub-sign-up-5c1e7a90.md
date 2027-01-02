---
release:
  harness: patch
  hub: patch
---

### Fixed

- A computer that joins a busy Hub no longer gives up when one request passes its deadline. `join` starts over up to three times with new keys, and then says that nothing was enrolled and to join again.
- The Hub no longer redeems an approval after the deadline of the request has passed. The computer then redeems the unspent approval itself, without a second approval.
- When the Hub may have enrolled the computer but the credential never arrived, `join` ends with `join-uncertain` and names the host to revoke.
