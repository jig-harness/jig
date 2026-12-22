### Fixed

- Review setup and `jig gc` preserve a review session between commands.
  Commands that use the session renew its six-hour lease. After it expires,
  cleanup can collect the base worktree and session directory once it can
  confirm that no process holds them. This includes a session whose linked
  checkout is gone, and one whose setup was interrupted after Git registered
  the base worktree. Setup also removes Git registrations
  for missing review sessions and reports Git removal errors so cleanup can
  be retried.
