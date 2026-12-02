---
release: patch
---

### Fixed

- When a drive repeatedly stops while waiting for review or CI, the dispatcher's notice identifies what the drive was waiting for. A temporary unreadable head or an intervening recovery launch no longer drops the count for the same head.
- Unread launch records no longer count against a later pull request head, and cancelled-CI recovery stops report the read's actual attempt count, including a rate limit that was not retried.
