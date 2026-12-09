---
release: minor
---

### Changed

- On a host enrolled in a [hub](../plugin/hub/README.md), a drive pass
  that waits for its reviewer or for GitHub to show a push reads its pull
  request from the hub's copy. Each waiting status evaluation makes one hub
  `read` under the host's watch credential, where it made about four GitHub
  requests, and takes the pull request's header, its head's check runs and
  statuses, its reviews and its comments from the copy wherever the hub
  holds them whole and confirmed within 10 minutes. Everything else, every
  verdict that ends the wait, and every read before the drive acts (marking
  ready, pushing, resolving threads, reading its ledger) still come from
  GitHub. A copy that is stale, held at the hub's limits or absent, and a
  hub that does not answer, send the evaluation to GitHub as without a
  hub. `jig budget` counts each evaluation as
  `drive-status hub evaluation served`,
  `drive-status hub evaluation direct (<why>)` or
  `drive-status hub evaluation ends-wait` (a served one whose verdict was
  gathered again from the forge), and the families a served one read.
  **Consumer action:** advised at machine. Upgrade the hub before
  its hosts: an older hub refuses the watch credential's reads, and its
  hosts' drives then read GitHub as before.
- The hub lets the watch credential call `read` for pull requests within
  the host's scope, and for no other target. A host's drive passes read
  through to GitHub within 10 read-throughs a minute among them, beside the
  host's own 30, and the `hub_read_targets` metric labels each target by
  its caller (`host` or `pass`).
- The hub keeps more of each pull request: a check run's app, title, and
  start and end times; a review's commit, submission time and text; a
  commit status's description; and a mergeability's merge state and the
  base commit it was computed for. The hub's first read of each pull
  request after the upgrade rewrites those facts, which its drift count
  shows once.
