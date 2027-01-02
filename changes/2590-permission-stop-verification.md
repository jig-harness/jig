---
release:
  harness: patch
---

### Fixed

- A backlog verification pass that stops on a tool permission no longer
  spends the head's one verification: a re-armed drive verifies it again.
- The permission-stop reader decodes JSON escapes in OpenCode's events the
  way JSON does, and keeps bounded memory for deeply nested events.
- A manually armed drive's inline OpenCode settings put the denials of the
  input-asking tools ahead of an inline allow, so the allow cannot outrank
  them.
