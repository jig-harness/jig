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
  now also refuses to start when the shared REST core budget is at or below
  1,500 requests, beside the existing GraphQL floor: the floor is a reserve
  for every other agent on the token, and a run that may not spend even one
  request of it has nothing to start for. While it reads, the floor is
  enforced per request, not per probe: the run re-reads the shared balance
  (`gh api rate_limit`, which the primary limits do not charge) at most once
  every 30 seconds, and charges every GitHub request the run causes against
  the last probed balance before the request is sent — each page of the
  pull-request, review and file listings, each pull-request body read, the
  drive-ledger read's identity request and each of its comment pages, and
  each permission lookup a ledger or claim author needs — so a request that
  would take the balance below the floor is never sent even when a whole
  paginated listing or several concurrent reads sit between two probes. A
  charge stays counted after its request until a probe that started after
  the read ended answers: a probe answer proves only what reached it, so a
  request still on its way to GitHub when the balance was sampled keeps its
  headroom reserved instead of returning it for the next request to spend
  twice. The paginated reads page by hand for this, one charged request at a
  time; a read the floor stops names its pull request in the report's gaps,
  and a listing the floor stopped is reported as a prefix, so the run's
  figures are lower bounds and never silently whole. Figures served from the
  hub's copies — reviewed heads, re-arms — are lower bounds too and the
  report says so beside them: a copy is confirmed past the pull request's
  last update, but a ledger edit in place after that confirmation, which
  need not move the pull request's `updatedAt`, is not seen in the copy.
  Merged pull requests' changed files are still read on GitHub, because the
  hub keeps no per-file line counts. The hub now keeps the commit each
  review was left on, and the run reads its budgets' deadline live, so no
  budget probe starts after the collector's deadline has fired.
  **Consumer action:** none.
