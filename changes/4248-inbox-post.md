---
release:
  hub: minor
---

### Added

- The hosted Hub takes messages and questions for the Inbox: `inbox.post` (`POST /feed/inbox`) lets a person, or a command line with a viewer token, whose grant covers a repository with `work.operate` post one, with the due date, what an answer frees, whether a phone is enough or a computer is needed, and where to answer, each shown as not stated when left out. `inbox.list` (`POST /feed/inbox/list`) returns them as one list, the first due first, and the dashboard's Inbox shows that list. A message never answers a parked decision or changes what may run; the answer is given where the message says ([Hub README](../packages/hub/README.md#post-a-message-or-a-question-to-the-inbox)).
