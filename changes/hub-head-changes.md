---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- The Hub's Work list and dashboard open faster on a Hub with many open pull
  requests: the Hub keeps when each one's head changed and no longer looks
  through all its stored reads. A first page of 1,000 pull requests takes 197
  queries where it took 408. The first start after the upgrade brings the
  database to schema 13, which no release before this one can open. To go back,
  stop the Hub and run `provision <configuration> --schema 12` first.
  Way back after serving: yes.
  **Consumer action:** none.
