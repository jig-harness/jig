---
release: patch
---

### Fixed

- On GitHub Issues, a review deferral filed into a batch with `--originating 123` (a bare issue number) no longer reports itself as lost after it was written. The batch's `related` link to the originating issue is now compared under the key the tracker reports for it (`#123`), so `123` and `#123` give the same confirmed result and the link is written once.
