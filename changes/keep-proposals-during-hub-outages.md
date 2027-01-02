---
release:
  harness: patch
---

### Fixed

- The dispatcher saves a finished proposal before reporting the agent's exit
  to the Hub. Its log records when it loses contact with the Hub and when
  contact resumes.
