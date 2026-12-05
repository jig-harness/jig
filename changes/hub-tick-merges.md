---
release: minor
---

### Added

- An enrolled host's dispatcher tick reads its merged pull requests and
  their follow-up markers through the hub, where its follow-up window starts
  no earlier than what the hub's merge listing covers (the start of the
  hub's 7-day closed-work retention, which the hub now keeps beside the
  listing as `mergesSince`). Each merge is asked within the 75-minute
  bound and served as the forge's merged listing gives it, without its
  update time, so no marker reading the host kept is paired with the hub's
  copy; its comments are served as an open pull request's are, a comment by
  a person whose association in the hub's copy is not trusted sending that
  merge's comments to the forge. A window that starts earlier (a host's
  window starts at its first tick and stays there), a listing the hub does
  not hold, a merge it holds in part, or a hub that stops answering sends
  the merges alone to the forge, as without a hub, and the tick plans the
  same follow-ups either way.
- The hub's hourly sweep re-reads every pull request it holds, closed ones
  too (each held only within the closed-work retention), so a merge's copy
  stays inside its bound: about 6 conditional requests a closed pull
  request an hour, answered `304 Not Modified` while nothing moved, and no
  GraphQL point unless a resource moved.
