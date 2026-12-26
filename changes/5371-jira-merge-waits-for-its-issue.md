### Fixed

- The Hub now looks up an unread Jira issue named in a listed author's merge
  (`takeOverAuthors`), as it already did for Linear. Until the issue is read,
  the merge waits instead of being followed up under the pull request itself,
  so a hold on the Jira issue counts. Both Linear and Jira are asked when both
  serve the repository, renamed Jira projects resolve both merges naming the current project key
  (including issues created after the rename) and merges naming the earlier key
  (via Jira alias or fallback to the live project key, tracking the resolved
  alias so the merge adopts the issue rather than stalling as unread), and underscores still delimit issue keys in branch names and
  titles unless a configured tracker uses an underscore project key. Archived
  or held issues left in storage from a disabled Jira configuration are ignored
  when resolving merges, so they never take a merge away from a configured
  Linear issue.
- Remaining dual-tracker key collision case: when Linear and Jira both serve
  the same repository with the same key (for example `OPS-42`), if Linear's
  copy is already stored and Jira's copy is unread, the merge follows up
  Linear's stored issue with zero Jira reads (even if Jira's copy is held); if
  both copies are unread, the Hub asks both trackers, sees two issues with that
  key, and makes no automatic follow-up.
- A Jira HTTP 401 on a single issue read is no longer mistaken for a missing
  issue when a subsequent project read succeeds; only 403 and 404 fall through
  to the project check.
