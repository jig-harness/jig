### Fixed

- An agent that works on a Jira issue gets its newest 50 comments, however many
  the issue has. If Jira does not answer for a part of them, no agent starts on
  the rest: before, it could get old comments as if they were the newest.
