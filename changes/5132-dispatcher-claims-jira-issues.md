---
release:
  harness: minor
  hub: minor
---

### Added

- A dispatcher of the hosted Hub works on Jira Cloud issues. With `sources.jira`
  on the Hub and a `jira` section in the dispatcher's `publisher.json`, it assigns
  the issue to the Hub's account, moves it to the status you name and leaves a
  short comment, and starts an agent only once Jira's history proves that
  nobody else took the issue. With either setting missing, nothing is written to
  Jira, and GitHub and Linear work as before. No automation rule in Jira may act as
  the Hub's account. The issue is not closed after the merge yet.
  - If no agent starts, or the agent refuses, the dispatcher takes its changes back,
    also after a crash if it returns before its lease ends. What it cannot take back
    holds the issue for a person, with the reason. After a longer absence the
    changes stay in Jira. With Jig's comment on the issue, the next dispatcher holds
    it for a person at once. With only the assignment on it, each dispatcher refuses
    the issue until you take the assignee out.
  - Before you go back to an older version, let the open Jira work end and take the
    `jira` section out of `publisher.json`: an older dispatcher does not start with
    it.
