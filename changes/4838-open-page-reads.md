---
release:
  hub: patch
---

### Fixed

- A dashboard left open no longer multiplies what the hub reads. While a page
  waited for changes, every decision of the hub made it read the whole
  dashboard again, up to twice a second: each pull request's opening was
  looked for once per repository, and each item's last change was found by
  reading all of its stored reads again, as the Work list did for every open
  item on every request. The effects are now read once for all repositories,
  an item's last change is kept until a new read of it arrives, and a waiting
  page reads at most once a second, answering the changes of that second
  together. What a viewer may see is unchanged.
- Opening the Health page no longer reads every stored observation to find the
  window's merges, which stalled the hub for about two seconds on the first
  open after a start. It now seeks them by key in each partition.
