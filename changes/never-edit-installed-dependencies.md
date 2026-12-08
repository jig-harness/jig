---
release: patch
---

### Changed

- `/jig:do-item` and `/jig:drive-pr` now tell a pass never to edit an
  installed dependency (a file under `node_modules` or in the package
  manager's cache), because an edit there can change that dependency in every
  other worktree on the machine. They name the declared routes instead: a
  version bump in the manifest and lockfile, or a patch committed to the
  repository (`bun patch <package>` and `bun patch --commit` with Bun), and
  say that a failing vendored-copy check is answered by reinstalling from a
  clean cache, not by refreshing the copy. **Consumer action:** none.
