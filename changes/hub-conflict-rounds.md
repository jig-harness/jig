### Added

- A pull request that the installed dispatcher opened gets a round of its own
  when GitHub confirms a conflict with its base branch. The isolated agent
  finishes a merge that the harness started for it. The host's publisher makes
  the merge commit, checks it against Git's own merge of the same two commits
  and pushes it to the same branch. A branch or base that moved before the push
  publishes nothing and leads to a fresh look. A pull request gets at most five of these rounds.
  `proposals` shows what the agent changed beside the conflicts, and Work shows
  "Resolving a conflict". The existing plugin remains the production dispatcher.
