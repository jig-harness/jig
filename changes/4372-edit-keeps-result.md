---
release: patch
---

### Fixed

- A finished result is published although a person changed the issue's
  title, labels, priority, assignee or parent while the agent worked. Closing
  the issue, a hold label (`jig:hold`, `ci:hold`), a hold or stop of the work,
  and a lost read of the issue still stop the push and the draft pull request.
  Before the agent starts, every change still ends the claim, so the agent
  sees what the issue says. **Consumer action:** none.
