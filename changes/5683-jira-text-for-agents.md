---
release:
  harness: patch
---

### Fixed

- An agent that works on a Jira issue sees everything that the description and the
  comments hold: the address of a smart link and of a linked word, the name in a
  mention, dates, statuses, tasks, tables and lists, and a mark for each
  attachment. A part that Jig does not know leaves a mark with its kind. Before,
  all of these were missing without a sign.
