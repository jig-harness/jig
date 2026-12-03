---
release: minor
---

### Changed

- A launch on an OpenCode provider account now deletes its own sessions
  from the account's OpenCode database when it ends, with OpenCode's own
  `opencode session delete`, run in the account's directories with no
  credential and under a deadline. Before, a session's rows stayed until
  the account was idle and swept. The idle sweep still removes whatever a
  crashed launch left.

### Fixed

- An OpenCode pass's Git now honours the host's default ignore and
  attributes files (`$XDG_CONFIG_HOME/git/ignore` and `git/attributes`):
  the wrapper copies those two files into the account's directory before
  each launch, and removes a copy the host no longer has, while the rest of
  the host's XDG configuration stays out of the pass.
