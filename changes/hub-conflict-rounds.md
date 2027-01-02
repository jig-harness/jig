---
release:
  harness: minor
  hub: minor
---

### Added

- A pull request that the installed dispatcher opened gets a round of its own
  when GitHub confirms a conflict with its base branch. The isolated agent
  finishes a merge that the harness started for it. The host's publisher makes
  the merge commit, checks it against Git's own merge of the same two commits
  and pushes it to the same branch. A branch that moved, or a base that the
  publisher sees moved right before the push, publishes nothing and leads to a
  fresh look. A pull request gets at most five of these rounds.
  `proposals` shows what the agent changed beside the conflicts, and Work shows
  "Resolving a conflict". The existing plugin remains the production dispatcher.
