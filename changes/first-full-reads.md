---
release:
  hub: patch
---

### Fixed

- A busy repository no longer delays the first full read of another one's pull
  request. Before the Hub reads a pull request again, it reads those of the same
  owner that it never read in full, the longest wait first. The request
  allowance stays the same.
