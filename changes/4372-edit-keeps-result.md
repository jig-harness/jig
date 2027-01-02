---
release:
  hub: patch
---

### Fixed

- A finished result is published although a person changed the issue's
  title, labels, priority, assignee or parent while the agent worked. The push
  and the draft pull request still stop when the issue is closed, loses its
  pickup label or gets a hold label of its repository, when the work is held or
  stopped, when a person takes a Linear issue back from the assignee that the
  claim gave it, and when the Hub could not read the issue. Before the agent
  starts, every change still ends the claim, so the agent sees what the issue
  says. **Consumer action:** none.
