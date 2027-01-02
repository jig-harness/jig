---
release:
  hub: patch
---

### Fixed

- A hosted Hub no longer offers an issue, or grants it a retry, while a pull
  request that GitHub says closes it is open, a draft, or was not read since it
  changed; the dispatch is refused with `pull-open`. A host cannot claim an
  offer made before such a pull request opened. Before, an issue that
  somebody else's open pull request would close could be picked up a second
  time. A merged pull request, or one read as closed, leaves the issue free.
