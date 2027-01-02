---
release:
  hub: patch
---

### Fixed

- A person's hold (viewer or administrator) on a merged pull request whose follow-up has not begun or has a finished result waiting to publish now appears as one Inbox card with its `Release` action and accurate confirmation wording; lifting the hold by `holdId` or letting it expire removes the card and lets the follow-up proceed.
