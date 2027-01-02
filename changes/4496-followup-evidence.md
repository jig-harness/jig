---
release:
  harness: patch
---

### Changed

- An agent's proposal that the harness refuses because the evidence changed
  while the agent worked names the fields that changed, such as
  `tracker.state`, and never what they hold.

### Fixed

- The follow-up of a merge is no longer thrown away when its issue gets a new
  comment or a label that is not a hold label of the repository, or when the
  pull request's mergeable state changes, while the agent works. A changed
  state, title, body, earlier comment or hold label of the issue still refuses
  it, and so does a changed base, head or merge commit. If a new comment pushes
  an earlier one out of the snapshot, the harness refuses the proposal because
  it cannot confirm that the earlier comment is unchanged.
