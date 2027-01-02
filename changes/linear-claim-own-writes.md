---
release:
  harness: patch
  hub: patch
---

### Fixed

- A Linear issue starts again when its webhooks reach the Hub during the claim. The Hub took the claim's own change of state for a change by somebody else until it had read the issue, and refused the assignment or the launch. The host now waits for that read. A person who takes, closes, holds or moves the issue meanwhile still stops the claim. A GitHub issue with a comment that arrives just before the launch gains the same wait.
- A Linear claim that ends before an agent starts puts the issue back in its earlier state, unless somebody changed it since, and costs no attempt. After three such ends in a row the issue waits for a person.
