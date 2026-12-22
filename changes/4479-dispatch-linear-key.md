### Added

- The Hub's administrator command `dispatch` also takes a Linear issue key, such
  as `ENG-42`, beside `<owner>/<repository>#<number>`. It makes the checks of a
  dispatch from Work, offers the issue once however often it is asked, and
  refuses with Work's codes, such as `not-found` for a team that maps to no
  repository of the Hub
  ([offer an issue to a host](../packages/hub/README.md#offer-an-issue-to-a-host)).
