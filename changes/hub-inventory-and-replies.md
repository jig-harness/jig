---
release:
  harness: patch
  hub: patch
---

### Fixed

- The Hub accounts for deletion markers and work invalidations when choosing
  how many missing items to remove in one recovery-log write.
- Hosts reject a signed success reply if the Hub returned an HTTP status other
  than 200. Signed refusals still reach the caller.
