---
release:
  hub: patch
---

### Fixed

- The Inbox card no longer says the sent text is unknown when Jig never let
  the machine begin the write.
- If leftover recovery-log files stop a command, Jig tells the operator to
  retry that command after moving the leftovers away.
