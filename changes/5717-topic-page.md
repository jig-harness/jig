---
release:
  harness: minor
  hub: minor
---

### Added

- Each topic that an agent keeps now has a page in the dashboard, with its brief,
  its open and settled questions and its journal. **Topics** stands in the menu
  after Inbox, `g` then `t` opens it, and the search finds it. A question has an
  address of its own, as in `/D42`. A settled one shows the wording that was
  answered, the answer, who gave it, on which day and how. Whoever may read a topic
  and not lead it sees no journal.
- The owner of a topic can archive it, at the end of its page, and take it back.
  An archived topic stays readable, takes no question and no answer, and its open
  questions leave the Inbox until it is taken back. Its agent is told that it was archived, and `jig topic
  wait` ends with `archived` and exit code 24.
