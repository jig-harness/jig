---
release: patch
---

### Fixed

- In a repository a hub manages, `do-item tracker create` (and with it `/jig:file-issue`) still refuses to write, and now prints the way to file there instead: the read-only checks that still run (`file-issue validate-labels --check-tracker` with the issue's type, priority and size, `do-item tracker search` for a duplicate, `do-item tracker facet-stores` for where each facet is kept), filing in the tracker yourself, and `file-issue check-fields check --issue <key>` to name any facet the issue still lacks ([file-issue](../plugin/skills/file-issue/SKILL.md)).
