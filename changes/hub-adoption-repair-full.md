---
release:
  hub: patch
---

### Fixed

- The Hub's log now names every listed-author pull request that waits because
  all three repair places are held, not only the first: each gets
  `hub.pull-not-taken-over` with `repair-full` and the holders. A repeated look
  with the same holders and waiting pulls logs nothing more, and a new waiting
  pull request or a changed holder set is logged again. One look logs at most
  100, and a repository that cannot be read no longer hides those found before
  it.
