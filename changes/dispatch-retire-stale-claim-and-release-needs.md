---
release: patch
---

### Fixed

- `jig dispatch` no longer recommends **Release the claim** for a claimed item
  whose work already sits in a pull request. A merged pull request that links
  the item keeps it quiet past its first day once its follow-up finished (a
  follow-up that left the item open on purpose, as for a pull request that
  delivered part of it), for as long as the follow-up stage's 7-day look-back
  lists the merge. A stalled or ended pickup whose own pull request is open
  counts that pull request as carrying the item even where no link names it,
  so its decision recommends a person's check instead of a fresh pickup.
- A release need no longer stays open after its release is settled.
  `jig dispatch release-owed` records a bare version (`1.2.3`) under the
  repository's `changelog.tag_prefix` (`v1.2.3`); a release already recorded
  by its bare version is matched against the prefixed tag on the forge and
  leaves the line once that tag exists; and a release whose tracker item is
  closed (done or not planned) is retired for good, read in the same
  five-minute check as its tag, one batched tracker read for up to twenty releases
  a repository, bounded by a deadline; a failed read of the items is reported as the tracker's.
