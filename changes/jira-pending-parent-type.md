---
release: patch
---

### Fixed

- On Jira, `validate-labels.ts --check-tracker` checked a child drafted before its parent was filed as if the parent would be a standard issue, even where the parent would be filed as a higher-level issue type such as an Epic (`issue_tracker.jira.issue_type`). The check then read a different create screen from the one the filing used. A draft now names the parent's type, `"parentPending": {"type": "<the parent's type>"}` (with the parent's own `"parent"` when it has one), and is checked under the issue type that parent will get; `"parentPending": true` is still accepted where it is enough, and otherwise the check asks for its type and own parent. A child whose issue type would not be below its parent's, such as an Epic under an Epic, is refused before anything is written, whether the parent is filed or not; a configured `issue_tracker.jira.subtask_type` must name a sub-task type, and a parent type whose hierarchy level the create metadata does not give is reported as unresolved.
- The dashboard reader now retries a failed read of its own process start time once on its next read. A transient process-table failure at startup no longer leaves an access record that `jig dispatch dashboard --access` refuses as unverified.
