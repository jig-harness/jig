### Fixed

- The Hub now looks up an unread Jira issue named in a listed author's merge
  (`takeOverAuthors`), as it already did for Linear. Until the issue is proven,
  the merge waits instead of being followed up under the pull request itself,
  so a hold on the Jira issue counts. Only Jira's answer for the exact key, or
  an earlier read of that key whose issue ID Jira confirms, proves the issue.
  The same number under a renamed project's new key does not. In a repository
  that a Jira project serves, any text that looks like a key now waits, except
  names of standards such as `UTF-8` and versions such as `zod-4.17`.
- Work shows the key a merge waits for, the last result and the next question.
  After seven days without proof, the merge gets a card in the Inbox for a
  person, which stays after a restart until somebody stops the pull request.
- Both Linear and Jira are asked when both serve the repository. When both have
  an unread issue with the same key, the Hub makes no automatic follow-up. When
  only Linear's copy is stored, the merge follows that one and Jira is not asked.
- Underscores still delimit issue keys in branch names and titles unless a
  configured tracker uses an underscore project key. Issues left in storage from
  a disabled Jira configuration are ignored when resolving merges.
- A Jira HTTP 401 on a single issue read is no longer mistaken for a missing
  issue when the project read after it would succeed. Only 403 and 404 fall
  through to the project check.
