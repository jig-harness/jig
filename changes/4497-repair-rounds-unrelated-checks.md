### Fixed

- The Hub starts a `ci.repair` round only for failed checks the pull request can have broken. A check that also failed on the base branch's newest completed run, or that a round already declared outside the change on the same head, is set aside and the pull request waits with a named reason in Work.
- A repair round's agent is told to answer a failing check outside the pull request's change in its result's `unrelatedChecks`, not repair it.
