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
  requests, beside the existing GraphQL floor. Merged pull requests' changed
  files are still read on GitHub, because the hub keeps no per-file line
  counts. The hub now keeps the commit each review was left on.
  **Consumer action:** none.
