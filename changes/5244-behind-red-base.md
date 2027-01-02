---
release:
  hub: patch
---

### Fixed

- The Inbox no longer lists pull requests that only wait behind the card of a check that is red on the base branch under "Needs your answer", and no longer counts them as waiting for a decision. It names them below the cards. A pull request that also waits for a person's decision or for requested changes stays under "Needs your answer", and so does one that Jig has no fresh facts about.
