---
release: minor
---

The dispatcher's line now carries the evidence the dashboard's next views show, so none of them will ask the forge or the tracker for a row, and the hub and the local dashboard send a viewer nothing outside that viewer's grant. The line stays at version 1: each new record is optional, and an older line still reads.

### Added

- The line records each piece of work in motion (`work`): its item's priority, its change areas and their risk, its diff size, its rounds, and when it was active, waiting or stalled. A fact nobody observed is `null` with the reason beside it (an [evidence gap](../GLOSSARY.md)), never zero. **Consumer action:** none.
- A drive writes what its round gate observed to its [drive ledger](../plugin/RECORDS.md) as `roundRecords`, once a round: new review comments, unresolved threads, whether a check was failing and whether the pull request conflicted with its base. No gate, brake or re-arm reads it. **Consumer action:** none.
- Each Ready card carries what ranks it (`evidence`): priority, the pickups its merge releases, high-risk and total changed lines, its areas, the base it was compared with, how long it has been ready, and the other ready pull requests that change the same files. `unblocks` keeps its meaning. The board still reads the forge in one query per 20 pull requests. **Consumer action:** none.
- Each decision on the line carries a durable record of its question (`questionRecord`, and `questions` once settled): one identifier across ticks, the version of its options, the station that receives the answer, and what was sent apart from what the station did with it. The dashboard's act route and its log name the question they answer, as the server's own line gives it. **Consumer action:** none.
- The dashboard answers [`GET /health`](../plugin/CONFIGURATION.md) for yesterday, 7 or 14 days: distinct merges, the median time from pickup to merge, agent hours, new stalls and the slots in use. A host with no current report is named and left out of the slots. **Consumer action:** none.

### Changed

- **Breaking:** A hub viewer whose `feed.grants` entry lists repositories reads only the public facts of those repositories. Accounts, slots, workspaces, paths, receipts, releases, the scoreboard, needs about the host itself, the reasons a run wrote and the hub's own health go to a viewer granted `all`. **Consumer action:** required at machine. In the hub's settings file, grant `all` to each viewer who runs the hosts, then restart the hub.

### Fixed

- A local dashboard viewer without fleet visibility no longer reads the scoreboard by release or a host's Jig release in the line, its hosts and the log rows: the dashboard refuses the scoreboard and withholds those release identifiers, as it withholds capacity. **Consumer action:** none.
