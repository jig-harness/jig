---
area: hub
kind: feature
issue: "#3992"
summary: Add the additive `work.rounds` viewer read and per-PR review rounds plot on Work detail
---

- Added `@jig/protocol/work-rounds` (`POST /feed/work/rounds`) outside the frozen Hub 1.0 contract, defining round boundaries by distinct trusted `headSha` snapshots and preserving `measured` (including measured `0`), `absent` (unread gap), `withheld`, and `withdrawn` states per round.
- Added `readWorkRounds` and `workRoundsHandler` (mounted on browser and CLI listeners under `work.read`), withholding affected cross-repo rounds at once when a viewer grant narrows.
- Added `WorkRoundsSection` to the Work detail view for pull requests with interactive round stepping, `aria-live` readout, explicit gap/withheld markings, and graceful fallback on older Hubs.
