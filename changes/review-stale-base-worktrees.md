### Fixed

- Review setup and `jig gc` preserve a review session between commands.
  Commands that use the session renew its six-hour lease, and admit
  themselves under the same fence a collection holds while it proves the
  session dead and removes it, so a command that starts does not race a
  collection that has already decided. After the lease expires, cleanup can
  collect the base worktree and session directory once it can confirm that no
  process holds them. This includes a session whose linked checkout is gone,
  and one whose setup was interrupted after Git registered the base worktree;
  only the setup's own `initializing` lock from an interrupted add is
  overridden. A `git worktree lock` a person set on a review base worktree is
  kept: automatic collection leaves the session in place, and the explicit
  `review cleanup` command reports the lock instead of removing the
  worktree, without needing the automatic collection's lease and holder
  proof. Setup also removes Git registrations for missing review sessions
  and reports Git removal errors so cleanup can be retried.
