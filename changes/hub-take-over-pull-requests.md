---
release:
  harness: minor
  hub: minor
---

### Added

- `take-over <config> <owner>/<repository>#<number>` hands the Hub an open pull
  request that none of its attempts opened, such as one of an earlier dispatcher,
  a person or a dependency bot. The Hub then gives it the same repair rounds and
  one follow-up after the merge, on the author's branch and under the same holds,
  limits and approvals. The issue behind it is not started again. `--issue` names
  that issue when the pull request does not. The Hub refuses a fork, and a pull
  request that an earlier dispatcher still drives. Take the repository out of
  that dispatcher first. Upgrade the hosts too: an older host gets no such work.
  You can go back to the release before. It leaves these pull requests alone, and
  may start their issues again.
