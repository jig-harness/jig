---
release:
  harness: patch
  hub: patch
---

### Fixed

- The hosted Hub and dispatcher enforce the repository base branch's
  model-provider allow list for pickups, pull request rounds and follow-ups.
  Work shows when the policy cannot be read or no permitted runner serves
  the work. The list keeps the provider names it already takes and tells
  `opencode-go` from OpenCode's other routes. The configuration reference
  states what a missing list means for the local dispatcher and for a hosted
  Hub.
