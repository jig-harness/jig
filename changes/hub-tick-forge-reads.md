---
release: minor
---

### Added

- An enrolled host's dispatcher tick reads its forge part through the hub:
  the open pull requests with their drive ledgers, the merges with their
  follow-up markers, and what the pickup arms, adoption and work links read
  of them, taken apart by the same readers as a direct read, so it plans
  what a direct tick plans. Each pull request is asked within its freshness
  bound: 10 minutes for one whose drive may run or be armed, 75 for the
  rest. Where the hub does not hold all of it (a pull request held in part,
  a follow-up window older than the hub's recent merges), the tick reads
  that part on the forge, as without a hub; a pull request whose comments
  the hub does not hold has them listed on the forge alone.
- Where the hub serves a repository, the tick reads its
  `.config/jig.yaml` in the checkout's own clone after fetching the default
  branch from the remote, instead of through the forge's API; a clone whose
  remote names another repository, or whose fetch fails, reads it on the
  forge.
- The hub keeps more of each pull request: its link and update time, a
  mergeability GitHub is still computing, each check run's link and suite,
  each status's and comment's link, the issues it closes, and its review
  threads for one with no drive too, read when the copy holds none yet or a
  REST resource moved (1 GraphQL point a read). A pull request opened,
  closed or reopened marks its repository to be read again.
