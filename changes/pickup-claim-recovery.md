---
release: patch
---

### Fixed

- A dispatched pickup records its claim attempt before writing to the issue tracker. If the tracker applies the claim but the command loses the response, the same launch can confirm the assignment and finish recording it. Dispatched prompts use the installed tracker command, and the line offers Release when an older pickup left a verified assignment without its claim record.
