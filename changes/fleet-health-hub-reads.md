---
release: patch
---

### Fixed

- The fleet-health sensor no longer spends most of a repository's hourly
  GitHub request allowance on one run. On a host enrolled with a hub, it reads
  each pull request's reviews and drive ledger from the hub's copy when that
  copy is whole and at least as new as the pull request, and asks GitHub only
  for what the hub does not hold; a hub it cannot reach is a caveat in the
  report, and every pull request is then read on GitHub as before. One
  permission check serves each comment author for the whole run, and a comment
  that is neither a drive ledger nor a takeover claim is never checked. A run
  now also refuses to start when the shared REST core budget is below 1,500
  requests, beside the existing GraphQL floor, and enforces the same floor
  while it reads: it re-reads the shared balance (`gh api rate_limit`, which
  the primary limits do not charge) at most once every 30 seconds and starts
  no further GitHub read once the remaining has fallen to the floor — the
  per-pull-request reviews, ledger and file listings with their fallbacks and
  pagination can spend more than the floor left above the minimum, whoever
  spent the requests in between. The pull requests it therefore did not read
  are named in the report's gaps, so their figures are lower bounds and never
  silently whole. Figures served from the hub's copies — reviewed heads,
  re-arms — are lower bounds too and the report says so beside them: a copy
  is confirmed past the pull request's last update, but a ledger edit in
  place after that confirmation, which need not move the pull request's
  `updatedAt`, is not seen in the copy. Merged pull requests' changed
  files are still read on GitHub, because the hub keeps no per-file line
  counts. The hub now keeps the commit each review was left on, and the run
  reads its budgets' deadline live, so no budget probe starts after the
  collector's deadline has fired.
  **Consumer action:** none.
