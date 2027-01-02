---
release:
  harness: patch
  hub: patch
---

### Fixed

- The Hub starts a `ci.repair` round only for failed checks the pull request can have broken. It sets aside a check whose newest completed run on the base branch's tip, by the same app, also failed, and a check that a round already declared outside the change on the same head. A failed retry is judged again, also of a commit status, and the pull request waits with a named reason in Work.
- A repair round's agent is told to answer a failing check outside the pull request's change in its result's `unrelatedChecks`, not repair it. When that is every failed check, the round needs no patch and ends without a push.
