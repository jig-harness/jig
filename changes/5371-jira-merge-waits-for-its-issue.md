---
release:
  hub: patch
---

### Fixed

- A listed author's merge (`takeOverAuthors`) that names an unread Jira issue
  now waits for it and looks it up in Jira, following the smaller rule: only
  prefixes already known for a served project (configured key, project's present
  key, or any key prefix stored by a prior trusted read) count as Jira keys.
  Ordinary text (`UTF-8`, branch names, unserved project keys, and never-read
  former keys) does not delay merges or hold back a proven key beside it.
- Known Jira keys link only by Jira's answer for the exact key or by a single
  stored issue ID confirmed by a fresh read; disagreements, issues that moved to
  a project of another repository, and deleted or unreadable issues stay waiting
  instead of guessing under a new key.
- Work shows the awaited key, last Jira result, and next retry, and after seven
  days a durable Inbox card hands the merge to a person until stopped. Active
  wait records are cleared once a merge is adopted or settles to several issues.
- A Jira HTTP 401 on a single issue read is no longer mistaken for an absent
  issue via a follow-up project read.
