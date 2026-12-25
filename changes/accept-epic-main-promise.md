---
release: minor
---

Epics close when their main promise works. What else is left is tracked outside the epic instead of holding it open.

### Changed

- `/jig:accept-epic` rejects an epic only when its [main promise](../GLOSSARY.md#main-promise), the outcome its goal states, does not work. A serious defect that leaves the main promise working is proposed as its own high-priority bug outside the epic, and smaller gaps, partly met criteria and missing proof as a few bundled follow-ups. The report still names everything unmet or unproven. An open ordinary child no longer forces `REJECT`.
- **Breaking:** `do-item epic-sweep --settle-followups` closes the epic. On one confirmation from a person it moves the open children and operator steps out, linked back to the epic, reads the epic again and closes it, with no second `/jig:accept-epic`. A status-page entry still present is named in the closing comment and no longer blocks. A confirmation line printed by an earlier version is refused: run the command again for a new one. **Consumer action:** required at instructions. Remove the second acceptance review after `--settle-followups` from runbooks, and stop using that mode where the epic should stay open. **Detect:** `text:settle-followups`.
