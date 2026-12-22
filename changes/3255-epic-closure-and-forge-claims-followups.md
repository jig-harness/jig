---
release: patch
---

### Fixed

- Forge-claim arbitration no longer weighs authority-unverified GitHub App bot
  comments against trusted writers, and measures claim lapse windows from the
  forge's comment creation timestamps instead of the author-controlled `at`
  field in the comment body.
- Epic acceptance verdict reading no longer treats an unedited explanatory
  comment or fenced example carrying a standalone marker line as a displaced
  verdict, and rejects malformed `jig-epic-acceptance` marker openings that do
  not end in a newline instead of falling back to legacy acceptance.
- Fleet health's accepted-epic read verifies each candidate epic's full comment
  history up to the window end so edited metadata-only comments and edited
  pre-window verdicts are not missed by substring or creation-window filters.
- Jira comment reads preserve an `updated` timestamp earlier than `created` so
  downstream verdict readers reject inverted edit times, and GitHub, Jira and
  Linear comment readers reject present non-string edit timestamps instead of
  treating those comments as unedited.
