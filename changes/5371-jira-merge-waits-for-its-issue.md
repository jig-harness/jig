### Fixed

- The Hub now looks up an unread Jira issue named in a listed author's merge
  (`takeOverAuthors`), as it already did for Linear. Until the issue is read,
  the merge waits instead of being followed up under the pull request itself,
  so a hold on the Jira issue counts. Both Linear and Jira are asked when both
  serve the repository, and a configured Jira project key stays a known prefix
  after a project rename so a merge naming the old key does not go on without
  its issue.
