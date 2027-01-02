---
release:
  hub: patch
---

### Fixed

- Work and the pull request's pages now say what has held a repair round back
  for an hour or more: the reason, since when, and who can end it and how. That
  includes a round that is due and that no machine takes, a hold or a stop, and
  hold labels that Jig cannot read. Before, some of these said nothing, and none
  of them said since when.
- After "One more round", Work, the Inbox and the pull request's pages say what
  the round waits for, that it has started or that it has ended. A reload, a
  second person and a restart of the Hub show the same.
