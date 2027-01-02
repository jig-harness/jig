---
release:
  harness: patch
---

### Security

- Jig verifies that an associated GitHub issue comment author can write to
  the issue's repository before accepting the comment as an attachment.
  Jig can still read back attachments posted by its own credential.
