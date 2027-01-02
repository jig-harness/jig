---
release:
  plugin: minor
---

### Removed

- **Breaking:** Read-only scouts and review lenses now run through native harness delegation; the obsolete isolated-worker delegation route and its helpers are gone. The `workers` section of the machine dispatch file and `accounts[].reserve_for_workers` are still validated and the audit still checks the worker roles' brief profiles; only `main`'s release starts workers. **Consumer action:** required at instructions, machine. Replace references to the retired `jig worker` command and its delegation helpers with native subagents for read-only passes; removing legacy worker settings is optional cleanup. **Detect:** `text:jig worker`.
