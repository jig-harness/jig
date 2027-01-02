---
release:
  harness: patch
  hub: patch
---

### Fixed

- When an agent refuses a Linear issue, the issue gets its earlier state and assignee back unless a person has changed them, and only while the attempt's lease is still live. The Hub shows why the work was refused and holds it until a person releases it, also when the host restarts in between. A refusal because the runner's budget is used up gives the issue back in the same way and returns that budget, but holds nothing.
