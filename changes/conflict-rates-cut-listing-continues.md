---
release: patch
---

### Fixed

- `resolve-conflicts`' `history.ts --rates` now reaches usable rates for a
  repository with more than 1,000 merged pull requests updated in the window:
  a listing cut at its bound keeps what it read and where it stopped in
  `--cohort-cache`, and the next run continues from there. A listing that
  ends exactly at the bound is no longer reported as cut. A page answered
  with GraphQL errors now reports the forge's own error text, a rebase commit
  whose first paragraph spans several lines is matched to its pull request,
  and a temporary file left by an interrupted rates write is removed by the
  next one.
