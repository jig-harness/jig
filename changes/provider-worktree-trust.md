---
release: patch
---

### Fixed

- `jig dispatch` launches on a `claude-code` provider account start again in
  fresh dispatch worktrees once the account's `.claude.json` exists. A linked
  worktree of the repository's primary checkout is trusted through the primary
  checkout's entry, so Jig no longer asks for a per-worktree entry it cannot
  add to an existing profile. A profile that does not trust the primary
  checkout, or a workspace that is not one of its linked worktrees and is not
  trusted, is still refused before the stage starts and left unchanged.
