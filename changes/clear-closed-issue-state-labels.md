---
release: patch
---

### Fixed

- **Post-merge follow-ups now clear leftover GitHub workflow state labels from closed issues.** When GitHub closes an issue at merge via a closing keyword, or when the hosted publisher closes an issue during follow-up, leftover workflow state labels such as `state:in-progress` are now removed without reopening the issue, with the removal set bound to the `state-transition` effect target and validated against the Hub's managed-branch policy (keeping hold labels and the Hub's configured GitHub pickup label, which a follow-up offer now names to a host that says it reads it, out). The `/jig:followup` skill and item planner instruct running the `done` transition on GitHub Issues in label mode already closed as done so the adapter clears remaining state labels while keeping the issue closed; closed GitHub Projects, Linear, and Jira items, as well as items closed as canceled or duplicate, are left untouched. **Consumer action:** none.
