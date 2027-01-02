---
release:
  hub: patch
---

### Fixed

- A credential that reports private source observations to the Hub can no
  longer grow its unfinished approval histories without bound. The Hub limits
  the rate and bytes it takes from each credential, and bounds and releases
  the pages of histories that never complete. Ordinary observations are not
  yet removed.
- A new commit on a pull request no longer stops a repository's reporting when
  its paged approval history is unchanged.
