---
release: minor
---

### Added

- Board-less GitHub Issues queues now read through the hub on enrolled dispatch hosts: the hub's repository read holds `assignedIssues`, `assignedLogins`, `issueStores`, and confirmed per-issue `dispatchRow` facts via GraphQL (`HubWorldAssignedIssues` and `HubWorldGitHubIssue`), and the dispatcher serves observe-phase queue listings, blocker and parent lookups, epic children, `changedSince`, and non-discovery `facetStores` from the hub's copy with direct fallback and `hubNotServed` reporting (`part: "tracker"`). Project-board GitHub Issues queues, Linear queues, Jira queues, and launch-time checks at use remain direct. **Consumer action:** none.
- GitHub issue facts normalize an empty body to `null` (`plugin/hub/core/world-facts.ts`), so a copy that stored `""` before the upgrade now stores `null`: a hub operator sees that value change. **Consumer action:** none.
- Closed and unassigned `issues` webhooks are now marked for re-read (`plugin/hub/core/apply-deliveries.ts`), so an issue a delivery closes or unassigns is read again instead of waiting for the repository's next assigned-issues refresh. **Consumer action:** none.

### Fixed

- Direct factory pickups now re-check live open blockers (`listRelations`) in `freshPickup` before launching, closing the gap where a `blockedBy` dependency added on GitHub after the observe phase does not emit a webhook. **Consumer action:** none.
