---
release: patch
---

### Fixed

- Review setup and `jig gc` preserve a review session between commands.
  Commands that use the session renew its six-hour lease, and admit
  themselves under the same fence a collection holds while it proves the
  session dead and removes it, so a command that starts does not race a
  collection that has already decided. After the lease expires, cleanup can
  collect the base worktree and session directory once it can confirm that no
  process holds them, even if the linked checkout is gone. Setup can also
  clear an interrupted `git worktree add` when its ownership record exists,
  the session file has yet to be written, and Git reports the `initializing`
  lock. Automatic collection keeps a base worktree a person locked. The
  explicit `review cleanup` command reports such a lock or asks the caller
  to retry while a review command is active. It ends an idle session on
  request. Setup also removes Git registrations for missing
  review sessions and reports Git removal errors so cleanup can be retried.
- On Linux, the check for processes working in a worktree no longer calls the
  worktree busy because of a process that has ended but that its parent has
  yet to collect.
