---
release: minor
---

### Added

- An enrolled host's dispatcher tick reads its open pull requests through
  the hub: their drive ledgers, and what the pickup arms, adoption and work
  links read of them, taken apart by the same readers as a direct read, so
  it plans what a direct tick plans. Each pull request is asked within its
  freshness bound: 10 minutes for one whose drive may run or be armed, 75
  for the rest. Where the hub does not hold all of it current (a pull
  request held in part, closed in the hub's copy, or whose mergeability was
  read for an earlier head), the tick reads that part on the forge, as
  without a hub, and logs why when the hub's answer did not read; a pull
  request whose comments the hub does not hold, or holds one by a person
  whose association in the hub's copy is not trusted (the hub's App may see
  a private member as a contributor), has them listed on the forge alone.
  Merges and their follow-up markers are still read on the forge.
- Where the hub serves a repository, the tick reads its
  `.config/jig.yaml` in the checkout's own clone instead of through the
  forge's API: only when the clone's remote has one URL, not rewritten,
  naming the repository on github.com, and the repository's own `HEAD`
  still names the default branch, then fetched into a private ref within 10
  seconds. Otherwise it reads the file on the forge and logs why.
- The hub keeps more of each pull request: its link and update time, a
  mergeability GitHub is still computing and the head it was computed for,
  each check run's link and suite, each status's and comment's link, the
  issues it closes, and its review threads for one with no drive too, read
  when the copy holds none yet or a REST resource moved (1 GraphQL point a
  read). A pull request opened, closed or reopened marks its repository to
  be read again.
