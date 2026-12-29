### Added

- The hosted Hub's dispatcher has the check that will decide from a Jira
  issue's history whether its own claim holds
  (`packages/dispatcher/src/publisher/jira-claim-history.ts`). Nothing uses it
  yet, so nothing changes for a Hub: it still only reads Jira, and the
  dispatcher cannot claim a Jira issue.
