---
release:
  plugin: patch
  harness: patch
---

### Fixed

- **A merged issue that owes no out-of-tree step no longer stays open when a configured `plan_epic.ops_check_command` reports no entries for it.** The post-merge close decides from the issue's own evidence first: the `manual-ops` label, an unticked `Operator Checklist` or `Manual Steps` box, or labels or a description the tracker did not show in full. In Jira, that includes a description with a malformed part or a part Jig does not know, such as an extension; its readable text is still shown where the document can be read. Only an issue that owes a step asks the check, and one that owes none closes without it. An issue that owes a step still waits in `ops_pending` unless the check answers complete with evidence, and a check that fails or gives no usable answer keeps it open. The hosted Hub's follow-up, its pre-handover check, and the `do-item tracker transition --post-merge` guard used by `do-item`, `followup` and `work-batch` apply the same rule. Before closing an issue that still owes a step, the Hub checks that the issue's description, labels and their readability match the evidence it had when it ran the command. Changed evidence sends the follow-up back for a fresh decision.
