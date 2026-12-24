---
release: patch
---

### Fixed

- **A merged issue that owes no out-of-tree step no longer stays open when a configured `plan_epic.ops_check_command` reports no entries for it.** The post-merge close decides from the issue's own evidence first: the `manual-ops` label, an unticked `Operator Checklist` or `Manual Steps` box, or labels or a description the tracker did not show. Only an issue that owes a step asks the check, and one that owes none closes without it. An issue that owes a step still waits in `ops_pending` unless the check answers complete with evidence, and a check that fails or gives no usable answer keeps it open. The hosted Hub's follow-up, its pre-handover check, and the `do-item tracker transition --post-merge` guard used by `do-item`, `followup` and `work-batch` apply the same rule. An issue that comes to owe a step between the Hub's check and its close is asked about again instead of closing, and the Hub counts a GitHub label list or a Linear description it could not read as owing a step.
