### Added

- The Hub's administrator command `dispatch` also takes a Linear issue key, such
  as `ENG-42`, beside `<owner>/<repository>#<number>`. It makes the checks of a
  dispatch from Work, offers the issue once however often it is asked, and
  refuses with Work's codes. It returns `not-found` when the team maps to no
  repository of the Hub or the refreshed issue has a different key
  ([offer an issue to a host](../packages/hub/README.md#offer-an-issue-to-a-host)).
