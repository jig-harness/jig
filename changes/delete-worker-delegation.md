---
release: minor
---

### Removed

- **Breaking:** Read-only scouts and review lenses now run through native harness delegation; the obsolete isolated-worker delegation route and its helpers are gone. The `workers` section of the machine dispatch file still parses and is validated, and `accounts[].reserve_for_workers` beside the worker leases an earlier release left still reduces the slots dispatch can use. **Consumer action:** required at instructions, machine. Replace references to the retired `jig worker` command and its delegation helpers with native subagents for read-only passes; removing legacy worker settings is optional cleanup. **Detect:** `text:jig worker`.
