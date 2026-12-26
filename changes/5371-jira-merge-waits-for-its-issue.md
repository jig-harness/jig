### Fixed

- The Hub now looks up an unread Jira issue named in a listed author's merge
  (`takeOverAuthors`), as it already did for Linear. Until the issue is read,
  the merge waits instead of being followed up under the pull request itself,
  so a hold on the Jira issue counts. Both Linear and Jira are asked when both
  serve the repository, a configured Jira project key stays a known prefix
  after a project rename so a merge naming the old key does not go on without
  its issue, and underscores still delimit issue keys in branch names and
  titles unless a configured or stored tracker uses an underscore project key.
- A Jira HTTP 401 on a single issue read is no longer mistaken for a missing
  issue when a subsequent project read succeeds; only 403 and 404 fall through
  to the project check.
