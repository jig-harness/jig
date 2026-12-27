### Fixed

- When GitHub reports a pull request as `CONFLICTING` against an older base commit, the Hub now offers a conflict repair round only to dispatchers that advertise `conflictPrecheck` (`host.feed`), and dispatchers run `git merge-tree` against the current base commit before launching an agent.
- If the reported conflict is already gone, no agent launches, nothing is pushed, no repair try is spent (`roundConflictGone` in `work.result`), and the Hub remembers the cleared `(headSha, comparedBaseSha)` pair across further base moves so open review threads and CI repairs proceed without re-checking the same stale comparison.
- When GitHub reports a conflict against the base tip, the pre-launch check finds none, and there is no other review or CI work to run, the pull request enters a `conflict-gone` standing wait that hands off to a person with that reason after one hour.
