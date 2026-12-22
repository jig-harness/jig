---
release: patch
---

### Fixed

- **Post-merge follow-ups now clear leftover GitHub workflow state labels from closed issues.** When GitHub closes an issue at merge via a closing keyword, or when the hosted publisher closes an issue during follow-up, leftover workflow state labels such as `state:in-progress` are now removed without reopening the issue. The `/jig:followup` skill and item planner also instruct running the `done` transition on items already closed as done so the GitHub adapter clears any remaining state labels while keeping the issue closed; an item closed as canceled or duplicate keeps its disposition. **Consumer action:** none.
