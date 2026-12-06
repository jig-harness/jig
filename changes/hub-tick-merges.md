---
release: minor
---

### Changed

- **This changes behaviour for every dispatcher, with a hub or without:**
  a tick now looks back only 7 days for pull requests merged that want a
  follow-up, from the follow-up stage's start (`followup_since`) where that
  is later. Before, it read every merge since the stage's start, however
  long ago. A merge the host has already seen and still owes a follow-up
  for (wanted and not started yet, held by capacity, an account or a
  condition, running, failed, waiting, parked or held by a person) stays
  planned, on the board and behind its claim past the 7 days: each tick
  keeps the merges it planned other than done in an owed list in the
  dispatch state, and the next tick lists those beside the window's merges
  and reads their markers on the forge. A merge leaves that
  list once a tick plans it done and the host owes no answer on its marker
  (the answer the host writes there from its own record of the run), or
  once a tick sees it outside the repository's label scope under
  `only_labeled`; a tick that does not see it leaves it there. Only a merge no tick of the host
  saw within 7 days of merging gets no follow-up, such as one merged while
  the host was down longer than that. The first tick after the upgrade
  still looks back to the stage's start, as does the first of each other
  checkout of the repository whose stage started earlier, so no follow-up
  owed today is lost. The 7 days are the hub's closed-work retention, one constant.
  A host that reads merges only to adopt release handoffs (the follow-up
  stage off) still reads back to the stage's start.

### Added

- An enrolled host's dispatcher tick reads the merges of its follow-up
  window and their follow-up markers through the hub. The hub keeps, beside
  its listing of recent merges, the earliest merge time the listing covers
  (`mergesSince`) and each merge's time (`recentMergeTimes`), so a host
  never asks for a merge that left its window, which the hub may already
  have removed. The merges are asked in the same round as the open pull
  requests, in parallel and under the same deadline, in pages of 10, from the copy alone, so the hub
  never reads a merge through (no merge spends the host's read-throughs); the tick uses a merge only when its
  copy was confirmed within the 75-minute bound, and serves it as the
  forge's merged listing gives it, without its update time, so no
  marker reading the host kept is paired with the hub's copy; a comment by
  a person whose association in the hub's copy is not trusted sends that
  merge's comments to the forge. Merges from before the window that the
  host still owes are listed on the forge. A listing the hub does not hold,
  a merge it holds in part, outside its bound or whose read it held at its
  limits, or a merges read that fails or runs out of time sends the merges
  alone to the forge; it leaves the open pull requests' copies, their later
  reads and the tick receipt's hub status alone. The hub's listing is as current as its last read of the repository, so a
  merge whose event was lost is planned once a later read names it. A tick
  through the hub plans from the same facts a direct one reads, the hub's copy of a
  merge's markers being at most 75 minutes behind the forge when a delivery
  was lost; the marker read before each launch is the forge's, so no
  follow-up starts twice.
- The hub's hourly sweep re-reads every pull request it holds that is open
  or merged (a merge is held only within the closed-work retention; a pull
  request closed without a merge is not read again), so a merge's copy
  stays inside its bound: about 6 conditional requests a merge an hour, answered `304 Not Modified` while nothing moved, and no
  GraphQL point unless a resource moved, the copy holds no thread inventory
  yet, or it holds the last read as incomplete.
